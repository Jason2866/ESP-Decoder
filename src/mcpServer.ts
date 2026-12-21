import * as http from 'node:http';
import * as vscode from 'vscode';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SerialPortManager } from './serialPortManager';
import {
  cacheCrashDecode,
  createCrashDecodeContext,
  decodeCrash,
  hasCachedCrashDecode,
  sameCrashDecodeContext,
  CrashEvent,
} from './crashDecoder';
import { findPioEnvironments } from './pioIntegration';
import { findEspIdfBuilds } from './espIdfIntegration';
import { withImprovSession } from './improvWiFi';
import type { SessionConfig } from './webviewPanel';
import type { LastUpload, UploadOptions, UploadResult } from './mcpUpload';

/**
 * Narrow view of EspDecoderWebviewPanel — the MCP layer reads the same
 * buffers the webview displays, without depending on the panel class.
 */
export interface MonitorDataSource {
  getSerialLines(
    afterCursor: number,
    maxLines: number
  ): { lines: string[]; nextCursor: number; dropped: boolean };
  getCrashEvents(): readonly CrashEvent[];
  getSessionConfig(): SessionConfig;
}

export interface McpServerDeps {
  serial: SerialPortManager;
  data: MonitorDataSource;
  getWorkspaceFolder(): string | undefined;
  log: vscode.OutputChannel;
  runUpload(environment?: string, firmwarePath?: string, options?: UploadOptions): Promise<UploadResult>;
  /** Outcome of the most recent upload, reported by get_status. */
  getLastUpload?(): LastUpload | undefined;
  /** How long upload_firmware waits before answering that the upload still runs. */
  uploadResponseWaitMs?: number;
}

/**
 * upload_firmware answers within this time even if the upload runs on: MCP
 * clients commonly give up on a request after about a minute, and a flash of
 * a large image at a low baud rate takes longer.
 */
export const UPLOAD_RESPONSE_WAIT_MS = 45_000;

const READ_SERIAL_DEFAULT_LINES = 200;
const READ_SERIAL_MAX_LINES = 1000;

function createEventDecodeContext(event: CrashEvent, config: SessionConfig) {
  if (!config.elfPath) {
    return undefined;
  }
  return createCrashDecodeContext(
    event.rawText,
    event.kind,
    config.elfPath,
    config.toolPath,
    config.targetArch,
    config.romElfPath,
    config.elfRevision,
  );
}

/** Strip ANSI escape sequences (CSI and OSC) so the LLM sees plain text. */
function stripAnsi(line: string): string {
  return line.replace(/\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g, '');
}

function jsonResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function crashSummary(event: CrashEvent, useDecoded = true): string {
  return (
    (useDecoded ? event.decoded?.faultInfo?.faultMessage : undefined) ??
    event.lines.find((l) => l.trim().length > 0)?.trim() ??
    '(no text)'
  );
}

const UPLOAD_LOCK_MESSAGE = 'a firmware upload owns the serial port — wait until it finishes';

/** Refuse serial-port actions while an upload owns the port. */
function assertNoUpload(serial: SerialPortManager, action: string): void {
  if (serial.uploadInProgress) {
    throw new Error(`Cannot ${action} while ${UPLOAD_LOCK_MESSAGE}`);
  }
}

/** Build a fresh MCP server wired to the live extension state. */
export function buildMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer({ name: 'esp-decoder', version: '0.1.0' });
  const { serial, data } = deps;

  server.registerTool(
    'list_ports',
    {
      description:
        'List available serial ports (Bluetooth/system ports filtered out).',
      annotations: { readOnlyHint: true },
    },
    async () => jsonResult({ ports: await serial.listPorts(true) })
  );

  server.registerTool(
    'connect',
    {
      description:
        'Connect to a serial port. If port is omitted, uses the currently selected port or the single available port. Serial output then flows into the monitor buffer (read with read_serial).',
      inputSchema: {
        port: z.string().optional().describe('Serial port path, e.g. /dev/cu.usbserial-0001'),
        baudRate: z.number().int().positive().optional().describe('Baud rate (default: current setting, typically 115200)'),
      },
    },
    async ({ port, baudRate }) => {
      assertNoUpload(serial, 'connect');
      if (port) {
        if (!serial.setPort(port)) {
          throw new Error(`Invalid port path: '${port}'`);
        }
      } else if (!serial.selectedPath) {
        const ports = await serial.listPorts(true);
        if (ports.length === 1) {
          serial.setPort(ports[0].path);
        } else if (ports.length === 0) {
          throw new Error('No serial ports found — is the board plugged in?');
        } else {
          throw new Error(
            `No port selected — specify one of: ${ports.map((p) => p.path).join(', ')}`
          );
        }
      }
      if (baudRate !== undefined && !serial.setBaudRate(baudRate)) {
        throw new Error(`Invalid baud rate: ${baudRate}`);
      }
      assertNoUpload(serial, 'connect');
      const connected = await serial.connect();
      if (!connected) {
        throw new Error(
          `Failed to connect to ${serial.selectedPath} @ ${serial.baudRate} — check that no other program holds the port`
        );
      }
      return jsonResult({
        connected,
        port: serial.selectedPath,
        baudRate: serial.baudRate,
      });
    }
  );

  server.registerTool(
    'disconnect',
    { description: 'Disconnect the serial port.' },
    async () => {
      assertNoUpload(serial, 'disconnect');
      await serial.disconnect();
      return jsonResult({ connected: false });
    }
  );

  server.registerTool(
    'get_status',
    {
      description:
        'Get monitor status: connection state, port, baud rate, whether a firmware upload is running (serial actions are refused until it finishes), the outcome of the last upload (lastUpload), configured ELF/architecture, crash count, and the latest serial log cursor.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      const config = data.getSessionConfig();
      return jsonResult({
        connected: serial.isConnected,
        port: serial.selectedPath,
        baudRate: serial.baudRate,
        isReconnecting: serial.isReconnecting,
        uploadInProgress: serial.uploadInProgress,
        lastUpload: deps.getLastUpload?.(),
        elfPath: config.elfPath,
        targetArch: config.targetArch,
        crashCount: data.getCrashEvents().length,
        latestCursor: data.getSerialLines(Number.MAX_SAFE_INTEGER, 0).nextCursor,
      });
    }
  );

  server.registerTool(
    'read_serial',
    {
      description:
        'Read serial monitor lines after a cursor position. Returns next_cursor for the following call — poll repeatedly to tail the log. dropped=true means the buffer was trimmed past your cursor (lines were lost).',
      inputSchema: {
        after_cursor: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Absolute line cursor from a previous call (0 = oldest buffered line)'),
        max_lines: z
          .number()
          .int()
          .min(1)
          .max(READ_SERIAL_MAX_LINES)
          .default(READ_SERIAL_DEFAULT_LINES),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ after_cursor, max_lines }) => {
      const { lines, nextCursor, dropped } = data.getSerialLines(after_cursor, max_lines);
      return jsonResult({
        lines: lines.map(stripAnsi),
        next_cursor: nextCursor,
        dropped,
      });
    }
  );

  server.registerTool(
    'send_serial',
    {
      description: 'Send text to the connected device over serial.',
      inputSchema: {
        data: z.string().describe('Text to send'),
        append_newline: z.boolean().default(true),
      },
    },
    async ({ data: text, append_newline }) => {
      assertNoUpload(serial, 'send serial data');
      await serial.sendData(append_newline ? `${text}\n` : text);
      return jsonResult({ sent: true });
    }
  );

  server.registerTool(
    'hard_reset',
    {
      description: 'Hard-reset the connected board by toggling the RTS line.',
      annotations: { destructiveHint: true },
    },
    async () => {
      assertNoUpload(serial, 'reset the board');
      await serial.hardReset();
      return jsonResult({ reset: true });
    }
  );

  server.registerTool(
    'provision_wifi',
    {
      description:
        'Provision WiFi credentials to the connected board over the Improv serial protocol. Requires firmware that implements Improv serial. Pauses the serial monitor for the duration.',
      inputSchema: {
        ssid: z.string().describe('WiFi network name'),
        password: z.string().default('').describe('WiFi password (empty for open networks)'),
      },
      annotations: { destructiveHint: true },
    },
    async ({ ssid, password }) => {
      assertNoUpload(serial, 'provision WiFi');
      const timeoutMs = vscode.workspace
        .getConfiguration('esp-decoder')
        .get<number>('improv.timeout', 30000);
      const { nextUrl } = await withImprovSession(serial, timeoutMs, (engine) =>
        engine.provision(ssid, password)
      );
      return jsonResult({ provisioned: true, nextUrl });
    }
  );

  server.registerTool(
    'list_crashes',
    {
      description:
        'List crash events detected in the serial stream (panics, Guru Meditation Errors, asserts). Use decode_crash to get the resolved backtrace.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      const config = data.getSessionConfig();
      return jsonResult({
        crashes: data.getCrashEvents().map((e) => {
          const context = createEventDecodeContext(e, config);
          const decoded = context !== undefined && hasCachedCrashDecode(e, context);
          return {
            id: e.id,
            kind: e.kind,
            timestamp: e.timestamp,
            decoded,
            summary: crashSummary(e, decoded),
          };
        }),
      });
    }
  );

  server.registerTool(
    'decode_crash',
    {
      description:
        'Decode a detected crash: resolve backtrace addresses to function/file/line using the configured ELF and toolchain. Returns cached result if already decoded.',
      inputSchema: {
        crash_id: z.string().describe('Crash id from list_crashes'),
      },
    },
    async ({ crash_id }) => {
      const missingCrash = () =>
        new Error(`No crash with id '${crash_id}' — call list_crashes for valid ids`);
      const currentCrash = () => data.getCrashEvents().find((e) => e.id === crash_id);
      let event = currentCrash();
      if (!event) {
        throw missingCrash();
      }

      let d: NonNullable<CrashEvent['decoded']> | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 2 && !d; attempt++) {
        event = currentCrash();
        if (!event) {
          throw missingCrash();
        }
        const config = data.getSessionConfig();
        const context = createEventDecodeContext(event, config);
        if (!context) {
          throw new Error(
            'No ELF file configured — build the project (so it can be auto-detected) or run "ESP Decoder: Select ELF File"'
          );
        }
        if (hasCachedCrashDecode(event, context)) {
          d = event.decoded;
          break;
        }

        const snapshot = { ...event };
        try {
          const decoded = await decodeCrash(
            snapshot,
            context.elfPath,
            context.toolPath,
            context.targetArch,
            deps.log,
            context.romElfPath,
          );

          // A panel clear/removal or a capture revision may have happened
          // while GDB was running. Always re-fetch before accepting the result.
          event = currentCrash();
          if (!event) {
            throw missingCrash();
          }
          const currentConfig = data.getSessionConfig();
          const currentContext = createEventDecodeContext(event, currentConfig);
          if (currentContext && hasCachedCrashDecode(event, currentContext)) {
            // A concurrent panel or MCP decode won with matching inputs.
            d = event.decoded;
          } else if (currentContext && sameCrashDecodeContext(context, currentContext)) {
            cacheCrashDecode(event, decoded, context);
            d = decoded;
          } else {
            lastError = new Error('Crash capture or session configuration changed during decode — retry decode_crash');
          }
        } catch (err) {
          // Re-fetch before handling a decode error too. A removed event has
          // the same public error whether its decode succeeded or failed.
          event = currentCrash();
          if (!event) {
            throw missingCrash();
          }
          const currentConfig = data.getSessionConfig();
          const currentContext = createEventDecodeContext(event, currentConfig);
          if (currentContext && hasCachedCrashDecode(event, currentContext)) {
            d = event.decoded;
          } else if (currentContext && sameCrashDecodeContext(context, currentContext)) {
            throw err;
          } else {
            lastError = new Error('Crash capture or session configuration changed during decode — retry decode_crash');
          }
        }
      }
      if (!d) {
        event = currentCrash();
        if (!event) {
          throw missingCrash();
        }
        throw lastError instanceof Error
          ? lastError
          : new Error('Crash capture kept changing during decode — retry decode_crash');
      }
      return jsonResult({
        faultInfo: d.faultInfo,
        frames: d.stacktrace,
        regAnnotations: d.regAnnotations,
        allocInfo: d.allocInfo,
        toolsMissing: d.toolsMissing,
        rawOutput: d.rawOutput,
      });
    }
  );

  server.registerTool(
    'upload_firmware',
    {
      description:
        'Build & flash firmware to the board via PlatformIO (pio run -t upload) or ESP-IDF (idf.py flash), or flash a prebuilt merged image with esptool. Runs as a visible VS Code task. The serial port is released during the upload and reconnected afterwards. Returns the result when the upload ends within about 45 s; otherwise returns {status: "running"} and the upload goes on: poll get_status until uploadInProgress is false, then read lastUpload.',
      inputSchema: {
        environment: z
          .string()
          .optional()
          .describe('PlatformIO environment name (required when the project defines several — see list_environments)'),
        firmwarePath: z
          .string()
          .optional()
          .describe('Path to a prebuilt merged firmware image inside the workspace; flashed at offset 0x0 with esptool'),
        baudRate: z
          .number()
          .int()
          .positive()
          .max(16_000_000)
          .optional()
          .describe(
            'Flashing baud rate, for a prebuilt image (firmwarePath) or idf.py. Default for an image: upload_speed from platformio.ini (of the first default_envs entry or [env]), else 460800. Not accepted for PlatformIO environments: they always use upload_speed from platformio.ini'
          ),
      },
      annotations: { destructiveHint: true },
    },
    async ({ environment, firmwarePath, baudRate }) => {
      assertNoUpload(serial, 'start another upload');
      const upload = deps.runUpload(environment, firmwarePath, baudRate !== undefined ? { baudRate } : undefined);
      // Its outcome is recorded for get_status; don't let a late rejection go unhandled.
      upload.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<'running'>((resolve) => {
        timer = setTimeout(() => resolve('running'), deps.uploadResponseWaitMs ?? UPLOAD_RESPONSE_WAIT_MS);
      });
      try {
        const outcome = await Promise.race([upload, waited]);
        if (outcome === 'running') {
          return jsonResult({
            status: 'running',
            message:
              'The upload is still running. Poll get_status until uploadInProgress is false, then read lastUpload for the result.',
          });
        }
        return jsonResult(outcome);
      } finally {
        clearTimeout(timer);
      }
    }
  );

  server.registerTool(
    'list_environments',
    {
      description:
        'List configured PlatformIO environment names once each, with their ELF paths and target architecture, plus detected ESP-IDF builds.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      const folder = deps.getWorkspaceFolder();
      if (!folder) {
        throw new Error('No workspace folder open');
      }
      const [pio, idf] = await Promise.all([
        findPioEnvironments(folder),
        findEspIdfBuilds(folder),
      ]);
      const pioByEnvironment = new Map<
        string,
        { name: string; elfPaths: string[]; targetArch?: string }
      >();
      for (const env of pio) {
        let entry = pioByEnvironment.get(env.environmentName);
        if (!entry) {
          entry = { name: env.environmentName, elfPaths: [], targetArch: env.targetArch };
          pioByEnvironment.set(env.environmentName, entry);
        }
        entry.elfPaths.push(env.elfPath);
      }
      return jsonResult({ pio: [...pioByEnvironment.values()], idf });
    }
  );

  return server;
}

/**
 * Streamable-HTTP MCP endpoint at http://127.0.0.1:<port>/mcp.
 * Stateless mode: a fresh McpServer + transport per POST (tools are thin
 * wrappers over long-lived extension singletons, so this is cheap).
 */
export class EspDecoderMcpHttpServer implements vscode.Disposable {
  private httpServer: http.Server | undefined;
  private port = 0;

  constructor(private readonly deps: McpServerDeps) {}

  get url(): string | undefined {
    return this.httpServer ? `http://127.0.0.1:${this.port}/mcp` : undefined;
  }

  async start(port: number): Promise<void> {
    if (this.httpServer) {
      return;
    }
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res, this.port);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    // Use the port actually bound (differs from `port` when 0 was requested).
    const address = server.address();
    this.port = typeof address === 'object' && address ? address.port : port;
    this.httpServer = server;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    port: number
  ): Promise<void> {
    const path = req.url?.split('?')[0];
    if (path !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      res
        .writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' })
        .end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed' },
            id: null,
          })
        );
      return;
    }
    try {
      const mcpServer = buildMcpServer(this.deps);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts: [
          '127.0.0.1',
          'localhost',
          `127.0.0.1:${port}`,
          `localhost:${port}`,
        ],
      });
      res.on('close', () => {
        void transport.close();
        void mcpServer.close();
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      this.deps.log.appendLine(`[ESP Decoder] MCP request failed: ${err}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          })
        );
      }
    }
  }

  dispose(): void {
    this.httpServer?.close();
    this.httpServer = undefined;
  }
}
