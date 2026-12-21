/**
 * stdio ⇄ HTTP bridge for the ESP Decoder MCP server.
 *
 * An AI agent spawns this as a stdio MCP server. Every JSON-RPC message from
 * stdin is POSTed to the streamable-HTTP endpoint inside VS Code and the
 * reply is written to stdout. If no server is running for the agent's
 * project, the bridge asks VS Code to start one:
 *   1. it writes a start request file that every ESP Decoder window watches;
 *   2. if no window claims it, it opens vscode://jason2866.esp-decoder/startMcp
 *      (VS Code not running, or the project not open in any window).
 *
 * Must not import vscode — bundled standalone to dist/mcpBridge.js.
 */

import * as net from 'net';
import * as readline from 'readline';
import {
  findServerDiscovery,
  isClaimedByLiveHost,
  readStartRequest,
  removeStartRequest,
  startMcpUri,
  urlPort,
  writeStartRequest,
} from './mcpDiscovery';

export interface BridgeOptions {
  /** Agent working directory — the project whose VS Code window to use. */
  cwd: string;
  /** Explicit server port: skips discovery (no workspace matching). */
  port?: number;
  /** URI scheme of the editor to wake: vscode, vscode-insiders, cursor, … */
  scheme: string;
  /** How long to wait for the server to come up (includes the user's confirmation). */
  startTimeoutMs: number;
  /** Request a server start when none is running. */
  autoStart: boolean;
  /** Override for the ~/.esp-decoder directory (tests). */
  home?: string;
}

export interface BridgeEnv {
  fetch: typeof fetch;
  openUri(uri: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  isReachable(url: string): Promise<boolean>;
  pid: number;
  log(message: string): void;
}

/** Give watching windows this long to claim a request before opening the URI. */
export const URI_FALLBACK_DELAY_MS = 4000;
/**
 * After a live claim disappears (the claiming window reloads, so its extension
 * host exits and a new one starts), wait this long for the window to reclaim
 * the request before opening the URI.
 */
export const RECLAIM_GRACE_MS = 15_000;
const POLL_INTERVAL_MS = 500;

type JsonRpcId = string | number | null;
interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  result?: { protocolVersion?: string } & Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

class ConnectionRefusedError extends Error {}

function isConnectionRefused(err: unknown): boolean {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.code === 'ECONNREFUSED') {
      return true;
    }
    if (typeof e !== 'object') {
      break;
    }
  }
  return false;
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcMessage {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Parse a JSON or SSE response body into JSON-RPC messages. */
function parseBody(body: string, contentType: string): JsonRpcMessage[] {
  const out: JsonRpcMessage[] = [];
  const push = (text: string) => {
    if (!text.trim()) {
      return;
    }
    const parsed = JSON.parse(text) as JsonRpcMessage | JsonRpcMessage[];
    out.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  };
  if (contentType.includes('text/event-stream')) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      push(data);
    }
  } else {
    push(body);
  }
  return out;
}

export class McpBridge {
  private url: string | undefined;
  private ensuring: Promise<string> | undefined;
  private protocolVersion: string | undefined;

  constructor(
    private readonly options: BridgeOptions,
    private readonly env: BridgeEnv,
    private readonly write: (message: JsonRpcMessage) => void
  ) {}

  /**
   * Endpoint for the next request. With discovery, re-read the advertisement
   * every time: a cached URL could meanwhile belong to another project's
   * server (port changed, then reused by a different window).
   */
  private async currentUrl(): Promise<string> {
    if (this.options.port === undefined) {
      const discovered = this.resolveUrl();
      if (discovered) {
        return discovered;
      }
      return this.ensureServer();
    }
    this.url ??= await this.ensureServer();
    return this.url;
  }

  private resolveUrl(): string | undefined {
    if (this.options.port !== undefined) {
      return `http://127.0.0.1:${this.options.port}/mcp`;
    }
    return findServerDiscovery(this.options.cwd, this.options.home)?.url;
  }

  /** Return the URL of a reachable server, starting one through VS Code if needed. */
  ensureServer(): Promise<string> {
    this.ensuring ??= this.doEnsureServer().finally(() => {
      this.ensuring = undefined;
    });
    return this.ensuring;
  }

  private async doEnsureServer(): Promise<string> {
    const existing = this.resolveUrl();
    if (existing && (await this.env.isReachable(existing))) {
      return existing;
    }
    if (!this.options.autoStart) {
      throw new Error(
        'ESP Decoder MCP server is not running — enable "esp-decoder.mcp.enabled" in VS Code'
      );
    }

    const { cwd, home, scheme, startTimeoutMs } = this.options;
    const start = this.env.now();
    const owner = { workspace: cwd, requestedAt: start, pid: this.env.pid };
    // Valid for the whole wait (plus slack), so a late confirmation still counts.
    writeStartRequest({ ...owner, expiresAt: start + startTimeoutMs + 10_000 }, home);
    this.env.log(`No ESP Decoder MCP server for ${cwd} — asking VS Code to start one`);
    let uriOpened = false;
    let lastLiveClaimAt: number | undefined;
    try {
      while (this.env.now() - start < startTimeoutMs) {
        await this.env.sleep(POLL_INTERVAL_MS);
        const url = this.resolveUrl();
        if (url && (await this.env.isReachable(url))) {
          this.env.log(`ESP Decoder MCP server is up at ${url}`);
          return url;
        }
        const request = readStartRequest(owner, home, this.env.now());
        if (request?.status === 'denied') {
          throw new Error('Starting the ESP Decoder MCP server was declined in VS Code');
        }
        if (request?.status === 'failed') {
          throw new Error(`ESP Decoder MCP server failed to start: ${request.error ?? 'unknown error'}`);
        }
        // A claim of a window whose extension host died no longer counts.
        const now = this.env.now();
        const claimed = request !== undefined && isClaimedByLiveHost(request);
        if (claimed) {
          lastLiveClaimAt = now;
        }
        // A window that held the claim is probably reloading: give it time to reclaim.
        const reclaimPending = lastLiveClaimAt !== undefined && now - lastLiveClaimAt < RECLAIM_GRACE_MS;
        if (!uriOpened && !claimed && !reclaimPending && now - start >= URI_FALLBACK_DELAY_MS) {
          uriOpened = true;
          const uri = startMcpUri(scheme, cwd, owner.pid);
          this.env.log(`No VS Code window claimed the request — opening ${uri}`);
          await this.env.openUri(uri).catch((err) => {
            this.env.log(`Failed to open ${uri}: ${err instanceof Error ? err.message : err}`);
          });
        }
      }
      throw new Error(
        `ESP Decoder MCP server did not start within ${Math.round(startTimeoutMs / 1000)} s — ` +
          'open this project in VS Code with the ESP Decoder extension and confirm the start prompt'
      );
    } finally {
      removeStartRequest(owner, home);
    }
  }

  private async post(url: string, body: string): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.protocolVersion) {
      headers['mcp-protocol-version'] = this.protocolVersion;
    }
    try {
      return await this.env.fetch(url, { method: 'POST', headers, body });
    } catch (err) {
      if (isConnectionRefused(err)) {
        throw new ConnectionRefusedError(String(err));
      }
      throw err;
    }
  }

  /** Forward one line of stdin to the server and write the replies to stdout. */
  async handleLine(line: string): Promise<void> {
    if (!line.trim()) {
      return;
    }
    let parsed: JsonRpcMessage | JsonRpcMessage[];
    try {
      parsed = JSON.parse(line);
    } catch {
      this.write(errorResponse(null, -32700, 'Parse error'));
      return;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const requestIds = messages
      .filter((m) => m && m.method !== undefined && m.id !== undefined && m.id !== null)
      .map((m) => m.id as JsonRpcId);
    const isInitialize = messages.some((m) => m?.method === 'initialize');
    const failAll = (message: string) => {
      for (const id of requestIds) {
        this.write(errorResponse(id, -32603, message));
      }
    };

    let response: Response;
    try {
      const url = await this.currentUrl();
      try {
        response = await this.post(url, line);
      } catch (err) {
        if (!(err instanceof ConnectionRefusedError)) {
          throw err;
        }
        // Not delivered: the server went away (window closed/reloaded). Safe to retry.
        this.url = undefined;
        response = await this.post(await this.ensureServer(), line);
      }
    } catch (err) {
      if (err instanceof ConnectionRefusedError || isConnectionRefused(err)) {
        this.url = undefined;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.env.log(message);
      failAll(message);
      return;
    }

    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      // The request reached the server (side effects may have happened): no retry.
      const message = `ESP Decoder MCP server connection lost while reading the response: ${
        err instanceof Error ? err.message : String(err)
      }`;
      this.env.log(message);
      this.url = undefined;
      failAll(message);
      return;
    }
    let replies: JsonRpcMessage[] = [];
    try {
      replies = parseBody(text, response.headers.get('content-type') ?? '');
    } catch {
      failAll(`ESP Decoder MCP server returned an invalid response (HTTP ${response.status})`);
      return;
    }
    if (!response.ok && replies.length === 0 && requestIds.length > 0) {
      failAll(`ESP Decoder MCP server returned HTTP ${response.status}`);
      return;
    }
    for (const reply of replies) {
      // Transport-level errors carry id null — attribute them to the request.
      if (reply.error && reply.id === null && requestIds.length === 1) {
        reply.id = requestIds[0];
      }
      if (isInitialize && reply.result?.protocolVersion) {
        this.protocolVersion = reply.result.protocolVersion;
      }
      this.write(reply);
    }
  }

  /** Pump newline-delimited JSON-RPC from `input` until it closes. */
  async run(input: NodeJS.ReadableStream): Promise<void> {
    const pending = new Set<Promise<void>>();
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      const p = this.handleLine(line).catch((err) => this.env.log(`Bridge error: ${err}`));
      pending.add(p);
      void p.finally(() => pending.delete(p));
    }
    await Promise.all(pending);
  }
}

/** TCP probe: is something listening at the URL's host:port? */
export function tcpReachable(url: string, timeoutMs = 1000): Promise<boolean> {
  const { hostname } = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname, port: urlPort(url) });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
