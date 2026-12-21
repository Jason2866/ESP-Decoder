/**
 * Entry point of dist/mcpBridge.js — the stdio MCP server an AI agent spawns:
 *
 *   claude mcp add esp-decoder -- node ~/.esp-decoder/mcp-bridge.js
 *
 * Options (all optional):
 *   --cwd <dir>        project directory (default: current directory)
 *   --port <n>         talk to this port directly, skip workspace discovery
 *   --scheme <s>       editor URI scheme to wake (vscode, vscode-insiders, cursor…)
 *   --timeout <sec>    how long to wait for the server to start (default 120)
 *   --no-auto-start    never ask VS Code to start the server
 *
 * stdout carries the MCP protocol; diagnostics go to stderr.
 */

import { spawn } from 'child_process';
import * as path from 'path';
import { McpBridge, tcpReachable, type BridgeOptions } from './mcpBridge';
import { START_REQUEST_MAX_LIFETIME_MS } from './mcpDiscovery';

export function parseBridgeArgs(argv: string[], env: NodeJS.ProcessEnv, cwd: string): BridgeOptions {
  const options: BridgeOptions = {
    cwd,
    scheme: env.ESP_DECODER_MCP_SCHEME || 'vscode',
    startTimeoutMs: 120_000,
    autoStart: true,
  };
  if (env.ESP_DECODER_MCP_PORT) {
    options.port = Number(env.ESP_DECODER_MCP_PORT);
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) {
        throw new Error(`Missing value for ${arg}`);
      }
      return v;
    };
    switch (arg) {
      case '--cwd':
        // Relative to the launch directory; the extension must see an absolute path.
        options.cwd = path.resolve(cwd, value());
        break;
      case '--port':
        options.port = Number(value());
        break;
      case '--scheme':
        options.scheme = value();
        break;
      case '--timeout':
        options.startTimeoutMs = Number(value()) * 1000;
        break;
      case '--no-auto-start':
        options.autoStart = false;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (options.port !== undefined && !(Number.isInteger(options.port) && options.port > 0 && options.port < 65536)) {
    throw new Error(`Invalid port: ${options.port}`);
  }
  if (!/^[a-z][a-z0-9+.-]*$/i.test(options.scheme)) {
    throw new Error(`Invalid URI scheme: ${options.scheme}`);
  }
  if (!(options.startTimeoutMs > 0) || options.startTimeoutMs > START_REQUEST_MAX_LIFETIME_MS) {
    throw new Error(`Invalid timeout (1–${START_REQUEST_MAX_LIFETIME_MS / 1000} s)`);
  }
  return options;
}

/** Hand a URI to the OS so the editor's URI handler receives it. */
export function openUri(uri: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const [command, args] =
    platform === 'darwin'
      ? ['open', [uri]]
      : platform === 'win32'
        ? // rundll32 avoids cmd.exe parsing of '&' in the query string
          ['rundll32', ['url.dll,FileProtocolHandler', uri]]
        : ['xdg-open', [uri]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function main(): Promise<void> {
  const log = (message: string) => process.stderr.write(`[esp-decoder-mcp-bridge] ${message}\n`);
  if (typeof globalThis.fetch !== 'function') {
    log(`Node.js 18 or newer is required (running ${process.version})`);
    process.exit(2);
  }
  let options: BridgeOptions;
  try {
    options = parseBridgeArgs(process.argv.slice(2), process.env, process.cwd());
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const bridge = new McpBridge(
    options,
    {
      fetch: globalThis.fetch,
      openUri: (uri) => openUri(uri),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      isReachable: (url) => tcpReachable(url),
      pid: process.pid,
      log,
    },
    (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
  );
  await bridge.run(process.stdin);
}

// Guarded so the module can be imported by tests (ESM, no `require`).
if (typeof require !== 'undefined' && require.main === module) {
  void main();
}
