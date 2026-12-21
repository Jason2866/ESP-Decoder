/**
 * Unit tests for the MCP server layer:
 * - serial-line cursor semantics on EspDecoderWebviewPanel (getSerialLines)
 * - MCP tool handlers via InMemoryTransport (full protocol, no HTTP)
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock vscode before importing extension modules
vi.mock('vscode', () => {
  class EventEmitter<T> {
    private _listeners: ((e: T) => void)[] = [];

    get event() {
      return (listener: (e: T) => void) => {
        this._listeners.push(listener);
        return {
          dispose: () => {
            this._listeners = this._listeners.filter((l) => l !== listener);
          },
        };
      };
    }

    fire(e: T) {
      this._listeners.forEach((l) => l(e));
    }

    dispose() {
      this._listeners = [];
    }
  }

  return {
    EventEmitter,
    Uri: {
      file: (p: string) => ({ fsPath: p }),
      parse: (p: string) => ({ fsPath: p }),
    },
    workspace: {
      workspaceFolders: [],
      getConfiguration: () => ({
        get: (key: string, def: unknown) =>
          key === 'serialMonitor.maxLines' ? mockMaxLines : def,
      }),
      openTextDocument: vi.fn(),
      findFiles: vi.fn(),
    },
    window: {
      createOutputChannel: () => ({
        appendLine: () => {},
        dispose: () => {},
      }),
      showErrorMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      showWarningMessage: vi.fn(),
    },
    Disposable: class {
      dispose() {}
    },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
  };
});

let mockMaxLines = 5000;

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { EspDecoderWebviewPanel } from '../webviewPanel.js';
import { SerialPortManager } from '../serialPortManager.js';
import { buildMcpServer, McpServerDeps, MonitorDataSource } from '../mcpServer.js';
import * as crashDecoder from '../crashDecoder.js';
import * as pioIntegration from '../pioIntegration.js';
import * as espIdfIntegration from '../espIdfIntegration.js';
import * as improvWiFi from '../improvWiFi.js';
import type { CrashEvent } from '../crashDecoder.js';
import type { LastUpload, UploadResult } from '../mcpUpload.js';

const vscode = await import('vscode');

// ---------------------------------------------------------------------------
// Cursor semantics on EspDecoderWebviewPanel
// ---------------------------------------------------------------------------

function makePanel(): EspDecoderWebviewPanel {
  const emitter = () => () => ({ dispose: () => {} });
  const fakeSerial = {
    onData: emitter(),
    onError: emitter(),
    onConnectionChange: emitter(),
    onDisconnect: emitter(),
  } as unknown as SerialPortManager;
  return new EspDecoderWebviewPanel(vscode.Uri.file('/test'), fakeSerial);
}

function feedLines(panel: EspDecoderWebviewPanel, lines: string[]): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (panel as any).handleSerialData(Buffer.from(lines.join('\n') + '\n'));
}

describe('EspDecoderWebviewPanel.getSerialLines cursor semantics', () => {
  beforeEach(() => {
    mockMaxLines = 5000;
  });

  it('returns lines after a cursor and a monotonically increasing nextCursor', () => {
    const panel = makePanel();
    feedLines(panel, ['a', 'b', 'c']);

    const first = panel.getSerialLines(0, 2);
    expect(first.lines).toEqual(['a', 'b']);
    expect(first.nextCursor).toBe(2);
    expect(first.dropped).toBe(false);

    const second = panel.getSerialLines(first.nextCursor, 10);
    expect(second.lines).toEqual(['c']);
    expect(second.nextCursor).toBe(3);

    // Nothing new — empty result, cursor unchanged
    const third = panel.getSerialLines(second.nextCursor, 10);
    expect(third.lines).toEqual([]);
    expect(third.nextCursor).toBe(3);
  });

  it('flags dropped lines after the buffer is trimmed past the cursor', () => {
    mockMaxLines = 5;
    const panel = makePanel();
    feedLines(panel, ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8']);

    // Buffer holds last 5 lines (l4..l8); cursor 0 points before the buffer
    const result = panel.getSerialLines(0, 100);
    expect(result.dropped).toBe(true);
    expect(result.lines).toEqual(['l4', 'l5', 'l6', 'l7', 'l8']);
    expect(result.nextCursor).toBe(8);

    // A cursor inside the retained window is not dropped
    const tail = panel.getSerialLines(6, 100);
    expect(tail.dropped).toBe(false);
    expect(tail.lines).toEqual(['l7', 'l8']);
  });

  it('keeps cursors monotonic across a clear', async () => {
    const panel = makePanel();
    feedLines(panel, ['a', 'b']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (panel as any).handleMessage({ type: 'clear' });

    feedLines(panel, ['c']);
    const result = panel.getSerialLines(0, 10);
    expect(result.dropped).toBe(true); // a/b were discarded
    expect(result.lines).toEqual(['c']);
    expect(result.nextCursor).toBe(3);

    const next = panel.getSerialLines(result.nextCursor, 10);
    expect(next.lines).toEqual([]);
    expect(next.nextCursor).toBe(3);
  });

  it('clamps an out-of-range cursor to the buffer end', () => {
    const panel = makePanel();
    feedLines(panel, ['a']);
    const result = panel.getSerialLines(Number.MAX_SAFE_INTEGER, 10);
    expect(result.lines).toEqual([]);
    expect(result.nextCursor).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// MCP tool handlers (InMemoryTransport, full protocol)
// ---------------------------------------------------------------------------

interface FakeSerialState {
  ports: { path: string; manufacturer?: string }[];
  selectedPath?: string;
  baudRate: number;
  isConnected: boolean;
  connectResult: boolean;
  uploadInProgress?: boolean;
}

function makeFakeSerial(state: FakeSerialState) {
  return {
    get selectedPath() {
      return state.selectedPath;
    },
    get baudRate() {
      return state.baudRate;
    },
    get isConnected() {
      return state.isConnected;
    },
    get uploadInProgress() {
      return state.uploadInProgress ?? false;
    },
    isReconnecting: false,
    listPorts: vi.fn(async () => state.ports),
    setPort: vi.fn((p: string) => {
      state.selectedPath = p;
      return true;
    }),
    setBaudRate: vi.fn((rate: number) => {
      if (!Number.isInteger(rate) || rate <= 0) {
        return false;
      }
      state.baudRate = rate;
      return true;
    }),
    connect: vi.fn(async () => {
      state.isConnected = state.connectResult;
      return state.connectResult;
    }),
    disconnect: vi.fn(async () => {
      state.isConnected = false;
    }),
    sendData: vi.fn(async () => {}),
    hardReset: vi.fn(async () => {}),
  } as unknown as SerialPortManager;
}

function makeDataSource(
  lines: string[] = [],
  crashes: CrashEvent[] = [],
  elfPath?: string
): MonitorDataSource {
  return {
    getSerialLines: (afterCursor: number, maxLines: number) => {
      const start = Math.min(Math.max(afterCursor, 0), lines.length);
      const slice = lines.slice(start, start + maxLines);
      return {
        lines: slice,
        nextCursor: start + slice.length,
        dropped: false,
      };
    },
    getCrashEvents: () => crashes,
    getSessionConfig: () => ({ elfPath }),
  };
}

async function connectClient(deps: McpServerDeps): Promise<Client> {
  const server = buildMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
}

function makeDeps(overrides: Partial<McpServerDeps> = {}): McpServerDeps {
  return {
    serial: makeFakeSerial({
      ports: [{ path: '/dev/cu.usbserial-1' }],
      baudRate: 115200,
      isConnected: false,
      connectResult: true,
    }),
    data: makeDataSource(),
    getWorkspaceFolder: () => undefined,
    log: { appendLine: () => {} } as unknown as import('vscode').OutputChannel,
    runUpload: vi.fn(async () => ({
      success: true,
      exitCode: 0,
      durationMs: 1,
      outputTail: '',
    })) as McpServerDeps['runUpload'],
    ...overrides,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const content = (result.content as any[])[0];
  if (result.isError) {
    throw new Error(content.text);
  }
  return JSON.parse(content.text);
}

describe('MCP tools', () => {
  it('lists all 12 tools', async () => {
    const client = await connectClient(makeDeps());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'connect',
      'decode_crash',
      'disconnect',
      'get_status',
      'hard_reset',
      'list_crashes',
      'list_environments',
      'list_ports',
      'provision_wifi',
      'read_serial',
      'send_serial',
      'upload_firmware',
    ]);
  });

  it('list_ports returns the serial manager port list', async () => {
    const client = await connectClient(makeDeps());
    const result = await callTool(client, 'list_ports');
    expect(result.ports).toEqual([{ path: '/dev/cu.usbserial-1' }]);
  });

  it('connect with explicit port and baud rate', async () => {
    const deps = makeDeps();
    const client = await connectClient(deps);
    const result = await callTool(client, 'connect', {
      port: '/dev/cu.usbserial-1',
      baudRate: 921600,
    });
    expect(result).toEqual({
      connected: true,
      port: '/dev/cu.usbserial-1',
      baudRate: 921600,
    });
    expect(deps.serial.connect).toHaveBeenCalled();
  });

  it('rejects connect while an upload owns the serial port', async () => {
    const serial = makeFakeSerial({
      ports: [{ path: '/dev/cu.usbserial-1' }],
      baudRate: 115200,
      isConnected: false,
      connectResult: true,
      uploadInProgress: true,
    });
    const client = await connectClient(makeDeps({ serial }));

    await expect(callTool(client, 'connect', { port: '/dev/cu.usbserial-1' })).rejects.toThrow(/upload owns/i);
    expect(serial.connect).not.toHaveBeenCalled();
  });

  it.each([
    ['connect', { port: '/dev/cu.usbserial-1' }, 'connect'],
    ['disconnect', {}, 'disconnect'],
    ['send_serial', { data: 'x' }, 'sendData'],
    ['hard_reset', {}, 'hardReset'],
  ] as const)('rejects %s while an upload owns the serial port', async (tool, args, method) => {
    const serial = makeFakeSerial({
      ports: [{ path: '/dev/cu.usbserial-1' }],
      baudRate: 115200,
      isConnected: true,
      connectResult: true,
      uploadInProgress: true,
    });
    const client = await connectClient(makeDeps({ serial }));

    await expect(callTool(client, tool, args)).rejects.toThrow(/upload owns the serial port/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((serial as any)[method]).not.toHaveBeenCalled();
  });

  it('rejects provision_wifi and upload_firmware while an upload owns the serial port', async () => {
    const serial = makeFakeSerial({
      ports: [],
      baudRate: 115200,
      isConnected: true,
      connectResult: true,
      uploadInProgress: true,
    });
    const improvSpy = vi.spyOn(improvWiFi, 'withImprovSession');
    const runUpload = vi.fn();
    const client = await connectClient(makeDeps({ serial, runUpload }));
    try {
      await expect(callTool(client, 'provision_wifi', { ssid: 'x' })).rejects.toThrow(/upload owns/);
      await expect(callTool(client, 'upload_firmware')).rejects.toThrow(/upload owns/);
      expect(improvSpy).not.toHaveBeenCalled();
      expect(runUpload).not.toHaveBeenCalled();
    } finally {
      improvSpy.mockRestore();
    }
  });

  it('keeps read-only tools available during an upload and reports it in get_status', async () => {
    const serial = makeFakeSerial({
      ports: [{ path: '/dev/cu.usbserial-1' }],
      baudRate: 115200,
      isConnected: false,
      connectResult: true,
      uploadInProgress: true,
    });
    const client = await connectClient(makeDeps({ serial, data: makeDataSource(['a']) }));
    expect(await callTool(client, 'get_status')).toMatchObject({ uploadInProgress: true });
    expect((await callTool(client, 'read_serial')).lines).toEqual(['a']);
    expect((await callTool(client, 'list_ports')).ports).toHaveLength(1);
    expect((await callTool(client, 'list_crashes')).crashes).toEqual([]);
  });

  it('connect auto-selects the single available port', async () => {
    const client = await connectClient(makeDeps());
    const result = await callTool(client, 'connect');
    expect(result.port).toBe('/dev/cu.usbserial-1');
  });

  it('connect with multiple ports and no selection lists candidates', async () => {
    const deps = makeDeps({
      serial: makeFakeSerial({
        ports: [{ path: '/dev/cu.a' }, { path: '/dev/cu.b' }],
        baudRate: 115200,
        isConnected: false,
        connectResult: true,
      }),
    });
    const client = await connectClient(deps);
    await expect(callTool(client, 'connect')).rejects.toThrow(/\/dev\/cu\.a.*\/dev\/cu\.b/);
  });

  it('connect reports failure when the port cannot be opened', async () => {
    const deps = makeDeps({
      serial: makeFakeSerial({
        ports: [{ path: '/dev/cu.a' }],
        baudRate: 115200,
        isConnected: false,
        connectResult: false,
      }),
    });
    const client = await connectClient(deps);
    await expect(callTool(client, 'connect', { port: '/dev/cu.a' })).rejects.toThrow(
      /Failed to connect/
    );
  });

  it('read_serial pages through the buffer and strips ANSI codes', async () => {
    const deps = makeDeps({
      data: makeDataSource(['\x1b[32mI (1) boot:\x1b[0m hello', 'plain line']),
    });
    const client = await connectClient(deps);

    const first = await callTool(client, 'read_serial', { max_lines: 1 });
    expect(first.lines).toEqual(['I (1) boot: hello']);
    expect(first.next_cursor).toBe(1);

    const second = await callTool(client, 'read_serial', { after_cursor: first.next_cursor });
    expect(second.lines).toEqual(['plain line']);
    expect(second.next_cursor).toBe(2);
  });

  it('get_status reports connection, config, and latest cursor', async () => {
    const deps = makeDeps({
      data: makeDataSource(['x', 'y'], [], '/fw/firmware.elf'),
    });
    const client = await connectClient(deps);
    const status = await callTool(client, 'get_status');
    expect(status).toMatchObject({
      connected: false,
      baudRate: 115200,
      elfPath: '/fw/firmware.elf',
      crashCount: 0,
      latestCursor: 2,
    });
  });

  it('list_crashes summarises events; decode_crash returns the cached decode', async () => {
    const crash: CrashEvent = {
      id: 'crash-1',
      kind: 'xtensa',
      lines: ['Guru Meditation Error: Core 0 panic'],
      rawText: 'Guru Meditation Error: Core 0 panic',
      timestamp: 123,
      decodedContext: {
        captureText: 'Guru Meditation Error: Core 0 panic',
        captureKind: 'xtensa',
        elfPath: '/fw/firmware.elf',
      },
      decoded: {
        faultInfo: { coreId: 0, faultMessage: 'LoadProhibited' },
        stacktrace: [
          { address: '0x400d1234', function: 'app_main', file: 'main.c', line: '42' },
        ],
        rawOutput: '',
      },
    };
    const client = await connectClient(makeDeps({ data: makeDataSource([], [crash], '/fw/firmware.elf') }));

    const { crashes } = await callTool(client, 'list_crashes');
    expect(crashes).toEqual([
      {
        id: 'crash-1',
        kind: 'xtensa',
        timestamp: 123,
        decoded: true,
        summary: 'LoadProhibited',
      },
    ]);

    const decoded = await callTool(client, 'decode_crash', { crash_id: 'crash-1' });
    expect(decoded.frames).toEqual([
      { address: '0x400d1234', function: 'app_main', file: 'main.c', line: '42' },
    ]);
  });

  it('list_crashes ignores a cached decode from another ELF', async () => {
    const crash: CrashEvent = {
      id: 'crash-stale-list-cache',
      kind: 'xtensa',
      lines: ['raw panic summary'],
      rawText: 'raw panic summary',
      timestamp: 123,
      decodedContext: {
        captureText: 'raw panic summary',
        captureKind: 'xtensa',
        elfPath: '/fw/elf-a.elf',
      },
      decoded: {
        faultInfo: { faultMessage: 'stale decoded summary' },
        stacktrace: [],
        rawOutput: '',
      },
    };
    const client = await connectClient(makeDeps({
      data: makeDataSource([], [crash], '/fw/elf-b.elf'),
    }));

    const { crashes } = await callTool(client, 'list_crashes');
    expect(crashes[0]).toMatchObject({ decoded: false, summary: 'raw panic summary' });
  });

  it('decode_crash errors on unknown id and on missing ELF', async () => {
    const undecoded: CrashEvent = {
      id: 'crash-2',
      kind: 'riscv',
      lines: ['panic'],
      rawText: 'panic',
      timestamp: 1,
    };
    const client = await connectClient(makeDeps({ data: makeDataSource([], [undecoded]) }));

    await expect(callTool(client, 'decode_crash', { crash_id: 'nope' })).rejects.toThrow(
      /list_crashes/
    );
    await expect(callTool(client, 'decode_crash', { crash_id: 'crash-2' })).rejects.toThrow(
      /No ELF file configured/
    );
  });

  it('does not reuse a cached decode produced for a different ELF', async () => {
    const crash: CrashEvent = {
      id: 'crash-stale-cache',
      kind: 'xtensa',
      lines: ['panic'],
      rawText: 'panic',
      timestamp: 1,
      decodedContext: { captureText: 'panic', captureKind: 'xtensa', elfPath: '/fw/elf-a.elf' },
      decoded: { stacktrace: [{ address: '0x40000001', function: 'elf_a' }], rawOutput: '' },
    };
    const decodedForB = { stacktrace: [{ address: '0x40000002', function: 'elf_b' }], rawOutput: '' };
    const decodeSpy = vi.spyOn(crashDecoder, 'decodeCrash').mockResolvedValue(decodedForB);
    const client = await connectClient(makeDeps({
      data: makeDataSource([], [crash], '/fw/elf-b.elf'),
    }));

    try {
      const decoded = await callTool(client, 'decode_crash', { crash_id: crash.id });
      expect(decodeSpy).toHaveBeenCalledOnce();
      expect(decodeSpy.mock.calls[0][1]).toBe('/fw/elf-b.elf');
      expect(decoded.frames).toEqual(decodedForB.stacktrace);
    } finally {
      decodeSpy.mockRestore();
    }
  });

  it('retries a matching cached decode marked toolsMissing', async () => {
    const crash: CrashEvent = {
      id: 'crash-tools-missing-cache',
      kind: 'xtensa',
      lines: ['panic'],
      rawText: 'panic',
      timestamp: 1,
      decodedContext: { captureText: 'panic', captureKind: 'xtensa', elfPath: '/fw/firmware.elf' },
      decoded: { stacktrace: [], rawOutput: 'raw panic', toolsMissing: true },
    };
    const decoded = { stacktrace: [{ address: '0x40000001', function: 'resolved' }], rawOutput: '' };
    const decodeSpy = vi.spyOn(crashDecoder, 'decodeCrash').mockResolvedValue(decoded);
    const client = await connectClient(makeDeps({
      data: makeDataSource([], [crash], '/fw/firmware.elf'),
    }));

    try {
      const result = await callTool(client, 'decode_crash', { crash_id: crash.id });
      expect(decodeSpy).toHaveBeenCalledOnce();
      expect(result.frames).toEqual(decoded.stacktrace);
    } finally {
      decodeSpy.mockRestore();
    }
  });

  it('retries a matching cached raw fallback marked decodeFailed', async () => {
    const crash: CrashEvent = {
      id: 'crash-failed-cache',
      kind: 'xtensa',
      lines: ['panic'],
      rawText: 'panic',
      timestamp: 1,
      decodedContext: { captureText: 'panic', captureKind: 'xtensa', elfPath: '/fw/firmware.elf' },
      decoded: { stacktrace: [], rawOutput: 'raw panic', decodeFailed: true },
    };
    const decoded = { stacktrace: [{ address: '0x40000001', function: 'resolved' }], rawOutput: '' };
    const decodeSpy = vi.spyOn(crashDecoder, 'decodeCrash').mockResolvedValue(decoded);
    const client = await connectClient(makeDeps({
      data: makeDataSource([], [crash], '/fw/firmware.elf'),
    }));

    try {
      const result = await callTool(client, 'decode_crash', { crash_id: crash.id });
      expect(decodeSpy).toHaveBeenCalledOnce();
      expect(result.frames).toEqual(decoded.stacktrace);
    } finally {
      decodeSpy.mockRestore();
    }
  });

  it('reports the context-change error when both failed decode attempts become stale', async () => {
    const crash: CrashEvent = {
      id: 'crash-stale-failures',
      kind: 'xtensa',
      lines: ['panic'],
      rawText: 'panic',
      timestamp: 1,
    };
    let elfPath = '/fw/elf-a.elf';
    const data: MonitorDataSource = {
      ...makeDataSource([], [crash], elfPath),
      getSessionConfig: () => ({ elfPath }),
    };
    const decodeSpy = vi.spyOn(crashDecoder, 'decodeCrash').mockImplementation(async () => {
      elfPath = elfPath === '/fw/elf-a.elf' ? '/fw/elf-b.elf' : '/fw/elf-c.elf';
      throw new Error('original decode failure');
    });
    const client = await connectClient(makeDeps({ data }));

    try {
      await expect(callTool(client, 'decode_crash', { crash_id: crash.id })).rejects.toThrow(
        /configuration changed during decode/,
      );
      expect(decodeSpy).toHaveBeenCalledTimes(2);
    } finally {
      decodeSpy.mockRestore();
    }
  });

  it('rechecks crash existence after a decode attempt', async () => {
    const crash: CrashEvent = {
      id: 'crash-removed-during-decode',
      kind: 'xtensa',
      lines: ['panic'],
      rawText: 'panic',
      timestamp: 1,
    };
    let present = true;
    const data: MonitorDataSource = {
      ...makeDataSource([], [crash], '/fw/firmware.elf'),
      getCrashEvents: () => present ? [crash] : [],
    };
    const decodeSpy = vi.spyOn(crashDecoder, 'decodeCrash').mockImplementation(async () => {
      present = false;
      return { stacktrace: [], rawOutput: '' };
    });
    const client = await connectClient(makeDeps({ data }));

    try {
      await expect(callTool(client, 'decode_crash', { crash_id: crash.id })).rejects.toThrow(
        `No crash with id '${crash.id}'`,
      );
    } finally {
      decodeSpy.mockRestore();
    }
  });

  it('upload_firmware forwards the environment and returns the result', async () => {
    const uploadResult: UploadResult = {
      success: true,
      exitCode: 0,
      durationMs: 5000,
      outputTail: 'SUCCESS',
    };
    const runUpload = vi.fn(async () => uploadResult);
    const client = await connectClient(makeDeps({ runUpload }));

    const result = await callTool(client, 'upload_firmware', { environment: 'esp32dev' });
    expect(result).toEqual(uploadResult);
    expect(runUpload).toHaveBeenCalledWith('esp32dev', undefined, undefined);
  });

  it('upload_firmware forwards a requested baud rate', async () => {
    const runUpload = vi.fn(async () => ({ success: true, exitCode: 0, durationMs: 1, outputTail: '' }));
    const client = await connectClient(makeDeps({ runUpload }));

    await callTool(client, 'upload_firmware', { environment: 'esp32dev', baudRate: 2000000 });
    expect(runUpload).toHaveBeenCalledWith('esp32dev', undefined, { baudRate: 2000000 });
    await expect(callTool(client, 'upload_firmware', { baudRate: 0 })).rejects.toThrow();
    expect(runUpload).toHaveBeenCalledOnce();
  });

  it('upload_firmware answers "running" when the upload outlasts the wait, and get_status reports it later', async () => {
    let finish!: (r: UploadResult) => void;
    const runUpload = vi.fn(() => new Promise<UploadResult>((resolve) => { finish = resolve; }));
    let last: LastUpload | undefined;
    const client = await connectClient(
      makeDeps({ runUpload, uploadResponseWaitMs: 20, getLastUpload: () => last })
    );

    const answer = await callTool(client, 'upload_firmware', { environment: 'esp32dev' });
    expect(answer).toMatchObject({ status: 'running' });
    expect(answer.message).toMatch(/get_status/);

    const result: UploadResult = { success: true, exitCode: 0, durationMs: 60_000, outputTail: 'SUCCESS' };
    last = { label: 'pio upload (esp32dev)', finishedAt: '2026-12-21T13:00:00.000Z', result };
    finish(result);
    const status = await callTool(client, 'get_status');
    expect(status.lastUpload).toEqual(last);
  });

  it('upload_firmware does not leave a late failure unhandled', async () => {
    let fail!: (e: Error) => void;
    const runUpload = vi.fn(() => new Promise<UploadResult>((_resolve, reject) => { fail = reject; }));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const client = await connectClient(makeDeps({ runUpload, uploadResponseWaitMs: 10 }));
      expect(await callTool(client, 'upload_firmware')).toMatchObject({ status: 'running' });
      fail(new Error('port vanished'));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('upload_firmware still reports a quick failure as an error', async () => {
    const runUpload = vi.fn(async () => { throw new Error('Unknown PlatformIO environment'); });
    const client = await connectClient(makeDeps({ runUpload }));
    await expect(callTool(client, 'upload_firmware', { environment: 'x' })).rejects.toThrow(/Unknown PlatformIO/);
  });

  it('upload_firmware forwards a prebuilt firmware path', async () => {
    const uploadResult: UploadResult = {
      success: true,
      exitCode: 0,
      durationMs: 5000,
      outputTail: 'SUCCESS',
    };
    const runUpload = vi.fn(async () => uploadResult);
    const client = await connectClient(makeDeps({ runUpload }));

    const result = await callTool(client, 'upload_firmware', {
      firmwarePath: 'build_output/firmware/test.factory.bin',
    });
    expect(result).toEqual(uploadResult);
    expect(runUpload).toHaveBeenCalledWith(undefined, 'build_output/firmware/test.factory.bin', undefined);
  });

  it('every tool carries a description and the expected safety annotations', async () => {
    const client = await connectClient(makeDeps());
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy();
    }
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ['list_ports', 'get_status', 'read_serial', 'list_crashes', 'list_environments']) {
      expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    }
    for (const name of ['hard_reset', 'provision_wifi', 'upload_firmware']) {
      expect(byName.get(name)?.annotations?.destructiveHint, name).toBe(true);
    }
  });

  it('connect rejects an invalid port path', async () => {
    const serial = makeFakeSerial({ ports: [], baudRate: 115200, isConnected: false, connectResult: true });
    vi.mocked(serial.setPort).mockReturnValue(false);
    const client = await connectClient(makeDeps({ serial }));
    await expect(callTool(client, 'connect', { port: 'bogus' })).rejects.toThrow(/Invalid port path/);
    expect(serial.connect).not.toHaveBeenCalled();
  });

  it('connect reports a missing board when no ports exist', async () => {
    const serial = makeFakeSerial({ ports: [], baudRate: 115200, isConnected: false, connectResult: true });
    const client = await connectClient(makeDeps({ serial }));
    await expect(callTool(client, 'connect')).rejects.toThrow(/No serial ports found/);
  });

  it('connect keeps an already selected port instead of re-listing', async () => {
    const serial = makeFakeSerial({
      ports: [{ path: '/dev/cu.a' }, { path: '/dev/cu.b' }],
      selectedPath: '/dev/cu.b',
      baudRate: 115200,
      isConnected: false,
      connectResult: true,
    });
    const client = await connectClient(makeDeps({ serial }));
    const result = await callTool(client, 'connect');
    expect(result.port).toBe('/dev/cu.b');
    expect(serial.listPorts).not.toHaveBeenCalled();
  });

  it.each([0, -9600, 1.5])('connect rejects baud rate %s via schema validation', async (baudRate) => {
    const deps = makeDeps();
    const client = await connectClient(deps);
    await expect(callTool(client, 'connect', { baudRate })).rejects.toThrow();
    expect(deps.serial.connect).not.toHaveBeenCalled();
  });

  it('disconnect closes the port', async () => {
    const deps = makeDeps();
    const client = await connectClient(deps);
    expect(await callTool(client, 'disconnect')).toEqual({ connected: false });
    expect(deps.serial.disconnect).toHaveBeenCalledOnce();
  });

  it('send_serial appends a newline by default and can send raw text', async () => {
    const deps = makeDeps();
    const client = await connectClient(deps);
    expect(await callTool(client, 'send_serial', { data: 'help' })).toEqual({ sent: true });
    await callTool(client, 'send_serial', { data: 'AT', append_newline: false });
    expect(vi.mocked(deps.serial.sendData).mock.calls).toEqual([['help\n'], ['AT']]);
  });

  it('send_serial surfaces serial errors as tool errors', async () => {
    const deps = makeDeps();
    vi.mocked(deps.serial.sendData).mockRejectedValue(new Error('Serial port not connected'));
    const client = await connectClient(deps);
    await expect(callTool(client, 'send_serial', { data: 'x' })).rejects.toThrow(/not connected/);
  });

  it('send_serial requires data', async () => {
    const deps = makeDeps();
    const client = await connectClient(deps);
    await expect(callTool(client, 'send_serial', {})).rejects.toThrow();
    expect(deps.serial.sendData).not.toHaveBeenCalled();
  });

  it('hard_reset toggles the board reset', async () => {
    const deps = makeDeps();
    const client = await connectClient(deps);
    expect(await callTool(client, 'hard_reset')).toEqual({ reset: true });
    expect(deps.serial.hardReset).toHaveBeenCalledOnce();
  });

  it('read_serial applies defaults and validates bounds', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
    const client = await connectClient(makeDeps({ data: makeDataSource(lines) }));

    const page = await callTool(client, 'read_serial');
    expect(page.lines).toHaveLength(200);
    expect(page.next_cursor).toBe(200);
    expect(page.dropped).toBe(false);

    await expect(callTool(client, 'read_serial', { max_lines: 1001 })).rejects.toThrow();
    await expect(callTool(client, 'read_serial', { max_lines: 0 })).rejects.toThrow();
    await expect(callTool(client, 'read_serial', { after_cursor: -1 })).rejects.toThrow();
  });

  it('read_serial strips OSC sequences as well as CSI', async () => {
    const client = await connectClient(makeDeps({
      data: makeDataSource(['\x1b]0;title\x07text\x1b[?25l done']),
    }));
    const { lines } = await callTool(client, 'read_serial');
    expect(lines).toEqual(['text done']);
  });

  it('provision_wifi runs an Improv session and returns the device URL', async () => {
    const provision = vi.fn(async () => ({ nextUrl: 'http://192.168.1.50' }));
    const spy = vi.spyOn(improvWiFi, 'withImprovSession').mockImplementation(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (_transport, _timeout, fn) => fn({ provision } as any)
    );
    const deps = makeDeps();
    const client = await connectClient(deps);
    try {
      const result = await callTool(client, 'provision_wifi', { ssid: 'HomeNet' });
      expect(result).toEqual({ provisioned: true, nextUrl: 'http://192.168.1.50' });
      expect(provision).toHaveBeenCalledWith('HomeNet', '');
      expect(spy.mock.calls[0][0]).toBe(deps.serial);
      expect(spy.mock.calls[0][1]).toBe(30000);
    } finally {
      spy.mockRestore();
    }
  });

  it('provision_wifi surfaces Improv failures', async () => {
    const spy = vi.spyOn(improvWiFi, 'withImprovSession').mockRejectedValue(
      new Error('Serial port not connected')
    );
    const client = await connectClient(makeDeps());
    try {
      await expect(
        callTool(client, 'provision_wifi', { ssid: 'x', password: 'y' })
      ).rejects.toThrow(/not connected/);
    } finally {
      spy.mockRestore();
    }
  });

  it('list_environments groups PlatformIO ELF variants per environment and lists IDF builds', async () => {
    const pioSpy = vi.spyOn(pioIntegration, 'findPioEnvironments').mockResolvedValue([
      { environmentName: 'esp32dev', name: 'esp32dev', elfPath: '/a/firmware.elf', targetArch: 'xtensa' },
      { environmentName: 'esp32dev', name: 'esp32dev (debug)', elfPath: '/a/debug.elf', targetArch: 'xtensa' },
      { environmentName: 'c3', name: 'c3', elfPath: '/c3/firmware.elf', targetArch: 'riscv32' },
    ]);
    const idfSpy = vi.spyOn(espIdfIntegration, 'findEspIdfBuilds').mockResolvedValue([
      { name: 'app', elfPath: '/ws/build/app.elf', targetArch: 'riscv32' },
    ]);
    const client = await connectClient(makeDeps({ getWorkspaceFolder: () => '/ws' }));
    try {
      const result = await callTool(client, 'list_environments');
      expect(result.pio).toEqual([
        { name: 'esp32dev', elfPaths: ['/a/firmware.elf', '/a/debug.elf'], targetArch: 'xtensa' },
        { name: 'c3', elfPaths: ['/c3/firmware.elf'], targetArch: 'riscv32' },
      ]);
      expect(result.idf).toEqual([{ name: 'app', elfPath: '/ws/build/app.elf', targetArch: 'riscv32' }]);
      expect(pioSpy).toHaveBeenCalledWith('/ws');
      expect(idfSpy).toHaveBeenCalledWith('/ws');
    } finally {
      pioSpy.mockRestore();
      idfSpy.mockRestore();
    }
  });

  it('upload_firmware returns upload errors as tool errors', async () => {
    const runUpload = vi.fn(async () => {
      throw new Error('An upload is already in progress');
    });
    const client = await connectClient(makeDeps({ runUpload }));
    await expect(callTool(client, 'upload_firmware')).rejects.toThrow(/already in progress/);
  });

  it('list_environments errors without a workspace folder', async () => {
    const client = await connectClient(makeDeps());
    await expect(callTool(client, 'list_environments')).rejects.toThrow(/workspace/i);
  });
});
