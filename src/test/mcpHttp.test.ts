/**
 * End-to-end tests for EspDecoderMcpHttpServer: real HTTP on 127.0.0.1,
 * driven by the MCP SDK's Streamable HTTP client and by raw requests for
 * the protocol / security edge cases (wrong path, method, Host, content type).
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'node:http';

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = () => ({ dispose: () => {} });
    fire() {}
    dispose() {}
  },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, def: unknown) => def }),
  },
  window: {
    createOutputChannel: () => ({ appendLine: () => {}, dispose: () => {} }),
  },
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EspDecoderMcpHttpServer, McpServerDeps } from '../mcpServer.js';
import type { SerialPortManager } from '../serialPortManager.js';

function makeDeps(): McpServerDeps {
  const serial = {
    selectedPath: '/dev/cu.test',
    baudRate: 115200,
    isConnected: true,
    isReconnecting: false,
    uploadInProgress: false,
    listPorts: vi.fn(async () => [{ path: '/dev/cu.test' }]),
  } as unknown as SerialPortManager;
  return {
    serial,
    data: {
      getSerialLines: (after: number, max: number) => {
        const lines = ['boot', 'hello'];
        const start = Math.min(after, lines.length);
        const slice = lines.slice(start, start + max);
        return { lines: slice, nextCursor: start + slice.length, dropped: false };
      },
      getCrashEvents: () => [],
      getSessionConfig: () => ({ elfPath: '/fw/firmware.elf' }),
    },
    getWorkspaceFolder: () => undefined,
    log: { appendLine: vi.fn() } as unknown as import('vscode').OutputChannel,
    runUpload: vi.fn(),
  };
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; path?: string } = {}
): Promise<RawResponse> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: options.path ?? target.pathname,
        method: options.method ?? 'POST',
        headers: options.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'raw', version: '0' },
  },
});

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

describe('EspDecoderMcpHttpServer', () => {
  const servers: EspDecoderMcpHttpServer[] = [];
  const clients: Client[] = [];

  async function startServer(deps = makeDeps()): Promise<EspDecoderMcpHttpServer> {
    const server = new EspDecoderMcpHttpServer(deps);
    servers.push(server);
    await server.start(0);
    return server;
  }

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    servers.splice(0).forEach((s) => s.dispose());
  });

  it('exposes the bound URL only while running', async () => {
    const server = new EspDecoderMcpHttpServer(makeDeps());
    expect(server.url).toBeUndefined();
    await server.start(0);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(server.url).not.toContain(':0/');
    server.dispose();
    expect(server.url).toBeUndefined();
  });

  it('start() is idempotent', async () => {
    const server = await startServer();
    const url = server.url;
    await server.start(0);
    expect(server.url).toBe(url);
  });

  it('rejects start() when the port is already in use', async () => {
    const first = await startServer();
    const port = Number(new URL(first.url!).port);
    const second = new EspDecoderMcpHttpServer(makeDeps());
    await expect(second.start(port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(second.url).toBeUndefined();
  });

  it('serves the MCP protocol to the SDK Streamable HTTP client', async () => {
    const server = await startServer();
    const client = new Client({ name: 'http-test', version: '0.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url!)));

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('read_serial');

    const status = await client.callTool({ name: 'get_status', arguments: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = JSON.parse((status.content as any[])[0].text);
    expect(parsed).toMatchObject({
      connected: true,
      port: '/dev/cu.test',
      elfPath: '/fw/firmware.elf',
      latestCursor: 2,
    });

    // Stateless: every POST builds a fresh server, calls keep working.
    const read = await client.callTool({ name: 'read_serial', arguments: { after_cursor: 1 } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(JSON.parse((read.content as any[])[0].text).lines).toEqual(['hello']);
  });

  it('returns tool errors as isError results over HTTP', async () => {
    const server = await startServer();
    const client = new Client({ name: 'http-test', version: '0.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url!)));

    const result = await client.callTool({ name: 'decode_crash', arguments: { crash_id: 'nope' } });
    expect(result.isError).toBe(true);
  });

  it('answers a raw initialize POST with JSON (no SSE) and no session id', async () => {
    const server = await startServer();
    const res = await rawRequest(server.url!, { headers: JSON_HEADERS, body: INITIALIZE_BODY });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['mcp-session-id']).toBeUndefined();
    const body = JSON.parse(res.body);
    expect(body.result.serverInfo.name).toBe('esp-decoder');
  });

  it('returns 404 for paths other than /mcp', async () => {
    const server = await startServer();
    const res = await rawRequest(server.url!, {
      path: '/other',
      headers: JSON_HEADERS,
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(404);
  });

  it('accepts a query string on /mcp', async () => {
    const server = await startServer();
    const res = await rawRequest(server.url!, {
      path: '/mcp?x=1',
      headers: JSON_HEADERS,
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(200);
  });

  it.each(['GET', 'DELETE', 'PUT'])('returns 405 with Allow: POST for %s', async (method) => {
    const server = await startServer();
    const res = await rawRequest(server.url!, { method });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('POST');
    expect(JSON.parse(res.body).error.code).toBe(-32000);
  });

  it('rejects a foreign Host header (DNS rebinding protection)', async () => {
    const server = await startServer();
    const res = await rawRequest(server.url!, {
      headers: { ...JSON_HEADERS, Host: 'evil.example.com' },
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(403);
  });

  it('accepts localhost:<port> as Host', async () => {
    const server = await startServer();
    const port = new URL(server.url!).port;
    const res = await rawRequest(server.url!, {
      headers: { ...JSON_HEADERS, Host: `localhost:${port}` },
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(200);
  });

  it('rejects a CORS-simple text/plain POST (no cross-site request forgery)', async () => {
    const server = await startServer();
    const res = await rawRequest(server.url!, {
      headers: { 'Content-Type': 'text/plain', Accept: 'application/json, text/event-stream' },
      body: INITIALIZE_BODY,
    });
    expect(res.status).toBe(415);
  });

  it('rejects malformed JSON with a JSON-RPC parse error', async () => {
    const server = await startServer();
    const res = await rawRequest(server.url!, { headers: JSON_HEADERS, body: '{not json' });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe(-32700);
  });
});
