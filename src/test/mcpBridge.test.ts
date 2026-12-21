/**
 * Integration tests for agent-started MCP: the stdio bridge (McpBridge),
 * the rendezvous files (mcpDiscovery), the window-side AgentStartHandler and
 * a real EspDecoderMcpHttpServer on 127.0.0.1. Plus an end-to-end test that
 * spawns the built dist/mcpBridge.js through the SDK's stdio client.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const h = vi.hoisted(() => ({
  policy: 'ask' as string,
  answer: undefined as string | undefined,
}));

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = () => ({ dispose: () => {} });
    fire() {}
    dispose() {}
  },
  Uri: { file: (p: string) => ({ fsPath: p, scheme: 'file' }) },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, def: unknown) => (key === 'mcp.agentStart' ? h.policy : def),
      update: vi.fn(async (key: string, value: string) => {
        if (key === 'mcp.agentStart') h.policy = value;
      }),
    }),
  },
  window: {
    showInformationMessage: vi.fn(async () => h.answer),
  },
  commands: { executeCommand: vi.fn(async () => undefined) },
}));

import * as vscode from 'vscode';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  McpBridge,
  RECLAIM_GRACE_MS,
  tcpReachable,
  URI_FALLBACK_DELAY_MS,
  type BridgeEnv,
  type BridgeOptions,
} from '../mcpBridge.js';
import { parseBridgeArgs } from '../mcpBridgeMain.js';
import { AgentStartHandler, bridgeRegisterCommand, installBridge } from '../mcpAgentStart.js';
import {
  findServerDiscovery,
  listStartRequests,
  removeServerDiscovery,
  updateStartRequest,
  writeServerDiscovery,
  writeStartRequest,
} from '../mcpDiscovery.js';
import { EspDecoderMcpHttpServer, McpServerDeps } from '../mcpServer.js';
import type { SerialPortManager } from '../serialPortManager.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeDeps(selectedPath = '/dev/cu.test'): McpServerDeps {
  return {
    serial: {
      selectedPath,
      baudRate: 115200,
      isConnected: true,
      isReconnecting: false,
      uploadInProgress: false,
      listPorts: vi.fn(async () => [{ path: '/dev/cu.test' }]),
    } as unknown as SerialPortManager,
    data: {
      getSerialLines: () => ({ lines: ['hello'], nextCursor: 1, dropped: false }),
      getCrashEvents: () => [],
      getSessionConfig: () => ({}),
    },
    getWorkspaceFolder: () => undefined,
    log: { appendLine: () => {} } as unknown as vscode.OutputChannel,
    runUpload: vi.fn(),
  };
}

const log = { appendLine: vi.fn() } as unknown as vscode.OutputChannel;

let tmp: string;
let home: string;
let ws: string;
const servers: EspDecoderMcpHttpServer[] = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-mcp-bridge-'));
  home = path.join(tmp, 'home');
  ws = path.join(tmp, 'project');
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  h.policy = 'ask';
  h.answer = 'Allow';
  vi.mocked(vscode.window.showInformationMessage)
    .mockReset()
    .mockImplementation((async () => h.answer) as never);
  vi.mocked(vscode.commands.executeCommand).mockClear();
});

afterEach(() => {
  servers.splice(0).forEach((s) => s.dispose());
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A simulated VS Code window: AgentStartHandler + real HTTP server + discovery. */
function makeWindow(folders: string[]) {
  let server: EspDecoderMcpHttpServer | undefined;
  const window = {
    startError: undefined as string | undefined,
    get server() {
      return server;
    },
    async startServer() {
      server = new EspDecoderMcpHttpServer(makeDeps());
      servers.push(server);
      await server.start(0);
      const port = Number(new URL(server.url!).port);
      for (const workspace of folders) {
        writeServerDiscovery({ workspace, port, pid: process.pid, url: server.url! }, home);
      }
    },
    stopServer() {
      for (const workspace of folders) {
        removeServerDiscovery(workspace, process.pid, home);
      }
      server?.dispose();
      server = undefined;
    },
    handler: undefined as unknown as AgentStartHandler,
  };
  window.handler = new AgentStartHandler({
    log,
    home,
    getWorkspaceFolders: () => folders,
    startForAgent: async () => {
      if (window.startError) {
        return window.startError;
      }
      await window.startServer();
      return undefined;
    },
  });
  return window;
}

/** Bridge with a virtual clock; every sleep also lets the windows poll. */
function makeBridge(options: Partial<BridgeOptions>, windows: ReturnType<typeof makeWindow>[] = []) {
  // Virtual clock starting at wall time: windows check request freshness with Date.now().
  let now = Date.now();
  const output: Record<string, unknown>[] = [];
  const env: BridgeEnv = {
    fetch: globalThis.fetch,
    openUri: vi.fn(async () => {}),
    sleep: async (ms) => {
      now += ms;
      // Windows poll independently of the bridge (as with the real interval
      // timer): wait for the scan, but never longer than a short tick, so a
      // pending user prompt cannot block the bridge's loop.
      const scans = Promise.all(windows.map((w) => w.handler.scan()));
      await Promise.race([scans, new Promise((r) => setTimeout(r, 20))]);
    },
    now: () => now,
    isReachable: (url) => tcpReachable(url),
    pid: process.pid,
    log: () => {},
  };
  const bridge = new McpBridge(
    { cwd: ws, scheme: 'vscode', startTimeoutMs: 30_000, autoStart: true, home, ...options },
    env,
    (m) => output.push(m as Record<string, unknown>)
  );
  return { bridge, env, output, advance: (ms: number) => (now += ms) };
}

const initialize = (id = 1) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
const call = (id: number, method: string, params: unknown = {}) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params });

// ---------------------------------------------------------------------------
// Proxying
// ---------------------------------------------------------------------------

describe('McpBridge — proxying to a running server', () => {
  it('forwards requests and returns responses; notifications produce no output', async () => {
    const win = makeWindow([ws]);
    await win.startServer();
    const { bridge, output, env } = makeBridge({ cwd: path.join(ws, 'sub') });

    await bridge.handleLine(initialize());
    expect(output[0]).toMatchObject({ id: 1, result: { serverInfo: { name: 'esp-decoder' } } });

    await bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(output).toHaveLength(1);

    await bridge.handleLine(call(2, 'tools/list'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((output[1] as any).result.tools.map((t: { name: string }) => t.name)).toContain('get_status');

    await bridge.handleLine(call(3, 'tools/call', { name: 'read_serial', arguments: {} }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(JSON.parse((output[2] as any).result.content[0].text).lines).toEqual(['hello']);
    expect(env.openUri).not.toHaveBeenCalled();
  });

  it('uses an explicit --port without discovery', async () => {
    const server = new EspDecoderMcpHttpServer(makeDeps());
    servers.push(server);
    await server.start(0);
    const { bridge, output } = makeBridge({ port: Number(new URL(server.url!).port), autoStart: false });
    await bridge.handleLine(initialize());
    expect(output[0]).toMatchObject({ id: 1, result: expect.anything() });
  });

  it('answers with an error (no retry) when the response body cannot be read', async () => {
    const server = new EspDecoderMcpHttpServer(makeDeps());
    servers.push(server);
    await server.start(0);
    const { bridge, output, env } = makeBridge({ port: Number(new URL(server.url!).port), autoStart: false });
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => {
        throw new Error('socket hang up');
      },
    }) as unknown as Response);
    env.fetch = fetchSpy as unknown as typeof fetch;

    await bridge.handleLine(call(4, 'tools/call', { name: 'hard_reset', arguments: {} }));
    expect(output[0]).toMatchObject({ id: 4, error: { message: expect.stringMatching(/socket hang up/) } });
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('answers malformed input with a parse error', async () => {
    const { bridge, output } = makeBridge({});
    await bridge.handleLine('{nope');
    expect(output[0]).toMatchObject({ id: null, error: { code: -32700 } });
    await bridge.handleLine('   ');
    expect(output).toHaveLength(1);
  });

  it('reports a missing server without auto-start', async () => {
    const { bridge, output } = makeBridge({ autoStart: false });
    await bridge.handleLine(initialize(7));
    expect(output[0]).toMatchObject({ id: 7, error: { message: expect.stringMatching(/not running/) } });
  });

  it('re-reads the advertisement for every request instead of trusting a cached URL', async () => {
    // Project A's server moves; its old URL now belongs to another project.
    const serverA = new EspDecoderMcpHttpServer(makeDeps('/dev/cu.project-a'));
    const serverOther = new EspDecoderMcpHttpServer(makeDeps('/dev/cu.other-project'));
    servers.push(serverA, serverOther);
    await serverOther.start(0);
    await serverA.start(0);
    const advertise = (url: string) =>
      writeServerDiscovery({ workspace: ws, port: Number(new URL(url).port), pid: process.pid, url }, home);

    advertise(serverOther.url!); // A was here first …
    const { bridge, output } = makeBridge({ autoStart: false });
    await bridge.handleLine(initialize());
    advertise(serverA.url!); // … then moved; the old port is still served, by someone else

    await bridge.handleLine(call(2, 'tools/call', { name: 'get_status', arguments: {} }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(JSON.parse((output[1] as any).result.content[0].text).port).toBe('/dev/cu.project-a');
  });

  it('follows the server to a new port after a restart', async () => {
    const win = makeWindow([ws]);
    await win.startServer();
    const { bridge, output } = makeBridge({}, [win]);
    await bridge.handleLine(initialize());
    const firstUrl = win.server!.url;

    win.stopServer();
    await win.startServer();
    expect(win.server!.url).not.toBe(firstUrl);

    await bridge.handleLine(call(2, 'tools/list'));
    expect(output[1]).toMatchObject({ id: 2, result: expect.anything() });
  });
});

// ---------------------------------------------------------------------------
// Agent-initiated start
// ---------------------------------------------------------------------------

describe('McpBridge + AgentStartHandler — starting the server on demand', () => {
  it('asks the user, starts the server in the matching window and proceeds', async () => {
    const other = makeWindow([path.join(tmp, 'unrelated')]);
    const win = makeWindow([ws]);
    const { bridge, output, env } = makeBridge({ cwd: path.join(ws, 'sub') }, [other, win]);

    await bridge.handleLine(initialize());

    expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce();
    expect(win.server).toBeDefined();
    expect(other.server).toBeUndefined();
    expect(output[0]).toMatchObject({ id: 1, result: { serverInfo: { name: 'esp-decoder' } } });
    expect(env.openUri).not.toHaveBeenCalled();
    // The request file is cleaned up.
    expect(listStartRequests(home)).toEqual([]);
  });

  it('starts without asking when agentStart is "always"', async () => {
    h.policy = 'always';
    const win = makeWindow([ws]);
    const { bridge, output } = makeBridge({}, [win]);
    await bridge.handleLine(initialize());
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    expect(output[0]).toMatchObject({ result: expect.anything() });
  });

  it('"Always Allow" stores the workspace policy', async () => {
    h.answer = 'Always Allow';
    const win = makeWindow([ws]);
    const { bridge } = makeBridge({}, [win]);
    await bridge.handleLine(initialize());
    expect(h.policy).toBe('always');
    expect(win.server).toBeDefined();
  });

  it.each([
    ['the user denies', () => { h.answer = 'Deny'; }, /declined/],
    ['the prompt is dismissed', () => { h.answer = undefined; }, /declined/],
    ['agentStart is "never"', () => { h.policy = 'never'; }, /declined/],
  ])('fails fast when %s', async (_label, setup, message) => {
    setup();
    const win = makeWindow([ws]);
    const { bridge, output, env } = makeBridge({}, [win]);
    await bridge.handleLine(initialize(5));
    expect(output[0]).toMatchObject({ id: 5, error: { message: expect.stringMatching(message) } });
    expect(win.server).toBeUndefined();
    expect(env.openUri).not.toHaveBeenCalled();
  });

  it('reports a server start failure (e.g. port in use)', async () => {
    const win = makeWindow([ws]);
    win.startError = 'port 37373 is already in use';
    const { bridge, output } = makeBridge({}, [win]);
    await bridge.handleLine(initialize());
    expect(output[0]).toMatchObject({ error: { message: expect.stringMatching(/failed to start: port 37373/) } });
  });

  it('opens the vscode:// URI when no window claims the request, then times out', async () => {
    const { bridge, output, env } = makeBridge({ cwd: ws, scheme: 'cursor', startTimeoutMs: 10_000 });
    await bridge.handleLine(initialize(9));
    expect(env.openUri).toHaveBeenCalledOnce();
    expect(env.openUri).toHaveBeenCalledWith(
      `cursor://jason2866.esp-decoder/startMcp?workspace=${encodeURIComponent(ws)}&pid=${process.pid}`
    );
    expect(output[0]).toMatchObject({ id: 9, error: { message: expect.stringMatching(/did not start within 10 s/) } });
  });

  it('does not open the URI while a window is prompting', async () => {
    let resolvePrompt!: (v: string) => void;
    vi.mocked(vscode.window.showInformationMessage).mockImplementationOnce(
      () => new Promise((r) => { resolvePrompt = r as (v: string) => void; }) as never
    );
    const win = makeWindow([ws]);
    const { bridge, output, env } = makeBridge({ startTimeoutMs: 60_000 }, [win]);
    // Answer only after the URI fallback delay has passed.
    const origSleep = env.sleep;
    let slept = 0;
    let answered = false;
    env.sleep = async (ms) => {
      slept += ms;
      if (slept > URI_FALLBACK_DELAY_MS * 2 && !answered) {
        answered = true;
        resolvePrompt('Allow');
        // Virtual time runs much faster than the real server binds.
        await vi.waitFor(() => expect(findServerDiscovery(ws, home)).toBeDefined());
      }
      await origSleep(ms);
    };
    await bridge.handleLine(initialize());
    expect(env.openUri).not.toHaveBeenCalled();
    expect(output[0]).toMatchObject({ result: expect.anything() });
  });

  it('opens the URI when the claiming window\'s extension host has died', async () => {
    const { bridge, output, env } = makeBridge({ startTimeoutMs: 10_000 });
    const origSleep = env.sleep;
    env.sleep = async (ms) => {
      // A window claimed the request, then its extension host exited.
      for (const r of listStartRequests(home)) {
        updateStartRequest(r, { status: 'prompting', claimedBy: 2 ** 30 }, home);
      }
      await origSleep(ms);
    };
    await bridge.handleLine(initialize());
    expect(env.openUri).toHaveBeenCalledOnce();
    expect(output[0]).toMatchObject({ error: expect.anything() });
  });

  /** Claim the request by a live host until `liveUntil` ms, then by a dead one. */
  function claimThenDie(env: BridgeEnv, liveUntil: number): void {
    const origSleep = env.sleep;
    let slept = 0;
    env.sleep = async (ms) => {
      slept += ms;
      const claimedBy = slept <= liveUntil ? process.ppid : 2 ** 30;
      for (const r of listStartRequests(home)) {
        updateStartRequest(r, { status: 'prompting', claimedBy }, home);
      }
      await origSleep(ms);
    };
  }

  it('does not open the URI while the claiming window reloads', async () => {
    // Claimed live past the URI delay, then the host exits for less than the grace period.
    const timeout = URI_FALLBACK_DELAY_MS * 2 + RECLAIM_GRACE_MS - 1000;
    const { bridge, output, env } = makeBridge({ startTimeoutMs: timeout });
    claimThenDie(env, URI_FALLBACK_DELAY_MS * 2);
    await bridge.handleLine(initialize());
    expect(env.openUri).not.toHaveBeenCalled();
    expect(output[0]).toMatchObject({ error: { message: expect.stringMatching(/did not start/) } });
  });

  it('opens the URI once a lost claim is not reclaimed within the grace period', async () => {
    const { bridge, env } = makeBridge({ startTimeoutMs: URI_FALLBACK_DELAY_MS * 2 + RECLAIM_GRACE_MS * 2 });
    claimThenDie(env, URI_FALLBACK_DELAY_MS * 2);
    await bridge.handleLine(initialize());
    expect(env.openUri).toHaveBeenCalledOnce();
  });

  it('a window reclaims a request whose claiming extension host has died', async () => {
    writeStartRequest(
      { workspace: ws, requestedAt: Date.now(), pid: process.pid, status: 'prompting', claimedBy: 2 ** 30 },
      home
    );
    const win = makeWindow([ws]);
    await win.handler.scan();
    expect(win.server).toBeDefined();
  });

  it('a window leaves a request claimed by a live extension host alone', async () => {
    writeStartRequest(
      { workspace: ws, requestedAt: Date.now(), pid: process.pid, status: 'prompting', claimedBy: process.ppid },
      home
    );
    const win = makeWindow([ws]);
    await win.handler.scan();
    expect(win.server).toBeUndefined();
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('records the claiming extension host', async () => {
    let seen: unknown;
    vi.mocked(vscode.window.showInformationMessage).mockImplementationOnce((async () => {
      seen = listStartRequests(home)[0];
      return 'Allow';
    }) as never);
    writeStartRequest({ workspace: ws, requestedAt: Date.now(), pid: process.pid }, home);
    const win = makeWindow([ws]);
    await win.handler.scan();
    expect(seen).toMatchObject({ status: 'prompting', claimedBy: process.pid });
  });

  it('shares one start across concurrent requests', async () => {
    const win = makeWindow([ws]);
    const { bridge, output } = makeBridge({}, [win]);
    await Promise.all([bridge.handleLine(initialize(1)), bridge.handleLine(call(2, 'tools/list'))]);
    expect(vscode.window.showInformationMessage).toHaveBeenCalledOnce();
    expect(output.map((o) => o.id).sort()).toEqual([1, 2]);
  });
});

// ---------------------------------------------------------------------------
// startMcp URI handler
// ---------------------------------------------------------------------------

describe('AgentStartHandler.handleUri', () => {
  const uri = (workspace: string, p = '/startMcp') =>
    ({ path: p, query: `workspace=${encodeURIComponent(workspace)}` }) as vscode.Uri;

  it('ignores a URI without a matching pending request', async () => {
    const win = makeWindow([ws]);
    await win.handler.handleUri(uri(ws));
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    expect(win.server).toBeUndefined();
  });

  it('ignores other paths', async () => {
    writeStartRequest({ workspace: ws, requestedAt: Date.now(), pid: process.pid }, home);
    const win = makeWindow([ws]);
    await win.handler.handleUri(uri(ws, '/other'));
    expect(win.server).toBeUndefined();
  });

  it('starts the server when the project is open in this window', async () => {
    writeStartRequest({ workspace: ws, requestedAt: Date.now(), pid: process.pid }, home);
    const win = makeWindow([ws]);
    await win.handler.handleUri(uri(ws));
    expect(win.server).toBeDefined();
  });

  it('offers to open the project folder in a new window otherwise', async () => {
    writeStartRequest({ workspace: ws, requestedAt: Date.now(), pid: process.pid }, home);
    h.answer = 'Open Folder';
    const win = makeWindow([path.join(tmp, 'elsewhere')]);
    await win.handler.handleUri(uri(ws));
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'vscode.openFolder',
      expect.objectContaining({ fsPath: ws }),
      { forceNewWindow: true }
    );
    expect(win.server).toBeUndefined();
    // Still pending for the new window to claim.
    expect(listStartRequests(home)[0]?.status).toBeUndefined();
  });

  it('marks the request denied when opening the folder is cancelled', async () => {
    writeStartRequest({ workspace: ws, requestedAt: Date.now(), pid: process.pid }, home);
    h.answer = 'Cancel';
    const win = makeWindow([path.join(tmp, 'elsewhere')]);
    await win.handler.handleUri(uri(ws));
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
    expect(listStartRequests(home)[0]?.status).toBe('denied');
  });

  it('acts only on the request of the bridge named by pid', async () => {
    const now = Date.now();
    writeStartRequest({ workspace: ws, requestedAt: now, pid: process.pid }, home);
    writeStartRequest({ workspace: ws, requestedAt: now, pid: process.ppid }, home);
    h.answer = 'Cancel';
    const win = makeWindow([path.join(tmp, 'elsewhere')]);
    await win.handler.handleUri({
      path: '/startMcp',
      query: `workspace=${encodeURIComponent(ws)}&pid=${process.ppid}`,
    } as vscode.Uri);
    const byPid = new Map(listStartRequests(home).map((r) => [r.pid, r.status]));
    expect(byPid.get(process.ppid)).toBe('denied');
    expect(byPid.get(process.pid)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Helpers: CLI args, install, register command
// ---------------------------------------------------------------------------

describe('bridge helpers', () => {
  it('parses CLI options and environment defaults', () => {
    expect(parseBridgeArgs([], {}, '/p')).toEqual({
      cwd: '/p', scheme: 'vscode', startTimeoutMs: 120_000, autoStart: true,
    });
    expect(
      parseBridgeArgs(['--cwd', '/x', '--port', '4000', '--scheme', 'cursor', '--timeout', '5', '--no-auto-start'], {}, '/p')
    ).toEqual({ cwd: path.resolve('/x'), port: 4000, scheme: 'cursor', startTimeoutMs: 5000, autoStart: false });
    expect(parseBridgeArgs(['--timeout', '600'], {}, '/p').startTimeoutMs).toBe(600_000);
    // A relative --cwd resolves against the launch directory.
    expect(parseBridgeArgs(['--cwd', 'fw'], {}, path.resolve('/p')).cwd).toBe(path.resolve('/p', 'fw'));
    expect(parseBridgeArgs([], { ESP_DECODER_MCP_PORT: '4001', ESP_DECODER_MCP_SCHEME: 'vscode-insiders' }, '/p'))
      .toMatchObject({ port: 4001, scheme: 'vscode-insiders' });
  });

  it.each([
    [['--port', 'abc']],
    [['--port', '70000']],
    [['--scheme', 'bad scheme']],
    [['--timeout', '0']],
    [['--timeout', '7200']],
    [['--port']],
    [['--unknown']],
  ])('rejects invalid arguments %j', (argv) => {
    expect(() => parseBridgeArgs(argv, {}, '/p')).toThrow();
  });

  it('builds a shell-safe registration command', () => {
    expect(bridgeRegisterCommand('/Users/me/.esp-decoder/mcp-bridge.js', 'vscode', 'darwin')).toBe(
      'claude mcp add esp-decoder -- node /Users/me/.esp-decoder/mcp-bridge.js'
    );
    expect(bridgeRegisterCommand("/home/o'neil x/b.js", 'vscode-insiders', 'linux')).toBe(
      `claude mcp add esp-decoder -- node '/home/o'\\''neil x/b.js' --scheme vscode-insiders`
    );
    expect(bridgeRegisterCommand('C:\\Users\\A B\\.esp-decoder\\mcp-bridge.js', 'vscode', 'win32')).toBe(
      'claude mcp add esp-decoder -- node "C:\\Users\\A B\\.esp-decoder\\mcp-bridge.js"'
    );
    expect(bridgeRegisterCommand('C:\\Users\\A&B\\b.js', 'vscode', 'win32')).toBe(
      'claude mcp add esp-decoder -- node "C:\\Users\\A&B\\b.js"'
    );
    expect(bridgeRegisterCommand('C:\\Users\\AB\\b.js', 'vscode', 'win32')).toBe(
      'claude mcp add esp-decoder -- node C:\\Users\\AB\\b.js'
    );
  });

  it('installs the bridge to a stable path and updates it only when changed', () => {
    const ext = path.join(tmp, 'ext');
    fs.mkdirSync(path.join(ext, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(ext, 'dist', 'mcpBridge.js'), 'v1');

    const target = installBridge(ext, home)!;
    expect(target).toBe(path.join(home, 'mcp-bridge.js'));
    expect(fs.readFileSync(target, 'utf8')).toBe('v1');
    const mtime = fs.statSync(target).mtimeMs;

    expect(installBridge(ext, home)).toBe(target);
    expect(fs.statSync(target).mtimeMs).toBe(mtime);

    fs.writeFileSync(path.join(ext, 'dist', 'mcpBridge.js'), 'v2');
    installBridge(ext, home);
    expect(fs.readFileSync(target, 'utf8')).toBe('v2');

    expect(installBridge(path.join(tmp, 'missing'), home)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// End-to-end: spawn the built bridge with the SDK stdio client
// ---------------------------------------------------------------------------

const builtBridge = path.resolve(__dirname, '../../dist/mcpBridge.js');

describe.skipIf(!fs.existsSync(builtBridge))('dist/mcpBridge.js (stdio, end-to-end)', () => {
  it('serves MCP over stdio through the discovered server', async () => {
    const win = makeWindow([ws]);
    await win.startServer();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [builtBridge, '--no-auto-start'],
      cwd: path.join(ws, 'sub'),
      env: { ...process.env, ESP_DECODER_HOME: home } as Record<string, string>,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'e2e', version: '0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('upload_firmware');
      const result = await client.callTool({ name: 'get_status', arguments: {} });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(JSON.parse((result.content as any[])[0].text)).toMatchObject({ port: '/dev/cu.test' });
    } finally {
      await client.close();
    }
  });
});
