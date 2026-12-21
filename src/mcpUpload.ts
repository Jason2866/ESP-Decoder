import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { core as pioCore } from 'pioarduino-node-helpers';
import { findPioEnvironments } from './pioIntegration';
import { findEspIdfBuilds } from './espIdfIntegration';
import { SerialPortManager } from './serialPortManager';

export interface UploadResult {
  success: boolean;
  exitCode: number | null;
  durationMs: number;
  /**
   * Last ~8 KB of combined stdout/stderr from the upload tool, with runs of
   * progress lines (`Writing at 0x…`, progress bars) reduced to their last line.
   */
  outputTail: string;
}

export interface UploadOptions {
  /** Serial baud rate for flashing; see resolveUploadBaud(). */
  baudRate?: number;
}

/** The outcome of the most recent upload, for get_status. */
export interface LastUpload {
  label?: string;
  finishedAt: string;
  result?: UploadResult;
  error?: string;
}

const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const TAIL_LIMIT_BYTES = 8 * 1024;
/** Raw output kept before compaction, so progress lines don't crowd out the rest. */
const RAW_TAIL_LIMIT_BYTES = 256 * 1024;
/** esptool's baud rate for a prebuilt image when nothing else sets one. */
export const DEFAULT_ESPTOOL_BAUD = 460800;

/** Task definition type — must match the `taskDefinitions` contribution. */
export const MCP_UPLOAD_TASK_TYPE = 'espDecoderMcpUpload';

let uploadInFlight = false;
let lastUpload: LastUpload | undefined;

/** The most recent finished upload (success, failure or error), if any. */
export function getLastUpload(): LastUpload | undefined {
  return lastUpload;
}

const PROGRESS_LINE =
  /^(?:(?:Writing|Reading|Erasing) at 0x[0-9a-f]+|.*\[[\u2588\u2591#=>.\- ]{5,}\]\s*\d{1,3}(?:\.\d+)?\s*%)/i;

const ANSI_SEQUENCE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * Reduce tool output for the agent: terminal control sequences go, a line
 * rewritten with carriage returns keeps its last version, and a run of
 * progress lines (blank lines between them included) keeps only its last line.
 */
export function compactUploadOutput(text: string): string {
  const endsWithNewline = /\r?\n$/.test(text);
  // Terminal control sequences (colours, `ESC[K` line erase) mean nothing to the agent.
  const lines = text.replace(ANSI_SEQUENCE, '').replace(/\r\n/g, '\n').split('\n');
  if (endsWithNewline) {
    lines.pop();
  }
  const out: string[] = [];
  let progress: string | undefined; // last line of the current progress run
  let pendingBlank = 0;
  for (const raw of lines) {
    const segments = raw.split('\r').filter((seg) => seg.length > 0);
    const line = segments.length ? segments[segments.length - 1] : '';
    if (PROGRESS_LINE.test(line)) {
      progress = line;
      pendingBlank = 0;
      continue;
    }
    if (line.trim() === '' && progress !== undefined) {
      pendingBlank++;
      continue;
    }
    if (progress !== undefined) {
      out.push(progress);
      progress = undefined;
      for (; pendingBlank > 0; pendingBlank--) out.push('');
    }
    out.push(line);
  }
  if (progress !== undefined) {
    out.push(progress);
  }
  const joined = out.join('\n');
  return endsWithNewline && out.length ? `${joined}\n` : joined;
}

/** Strip a trailing `;` comment and surrounding whitespace from an ini value. */
function iniValue(raw: string): string {
  return raw.replace(/\s;.*$/, '').trim();
}

/** Minimal platformio.ini reader: section name -> key -> value (no interpolation). */
function readPlatformioIni(workspaceFolder: string): Map<string, Map<string, string>> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(workspaceFolder, 'platformio.ini'), 'utf8');
  } catch {
    return undefined;
  }
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  let lastKey: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\s*[;#]/.test(rawLine) || rawLine.trim() === '') {
      continue;
    }
    const section = rawLine.match(/^\s*\[([^\]]+)\]/);
    if (section) {
      current = new Map();
      sections.set(section[1].trim(), current);
      lastKey = undefined;
      continue;
    }
    if (!current) {
      continue;
    }
    if (/^\s/.test(rawLine) && lastKey) {
      // Continuation line of a multi-line value.
      current.set(lastKey, `${current.get(lastKey)}\n${iniValue(rawLine)}`);
      continue;
    }
    const kv = rawLine.match(/^([^=]+)=(.*)$/);
    if (kv) {
      lastKey = kv[1].trim();
      current.set(lastKey, iniValue(kv[2]));
    }
  }
  return sections;
}

/**
 * `upload_speed` of a PlatformIO environment: its own section, then the
 * sections it `extends`, then `[env]`. Without an environment, the first of
 * `default_envs`, else `[env]`. Undefined when none sets a plain number.
 */
export function readPioUploadSpeed(workspaceFolder: string, environment?: string): number | undefined {
  const ini = readPlatformioIni(workspaceFolder);
  if (!ini) {
    return undefined;
  }
  let env = environment;
  if (!env) {
    const defaults = ini.get('platformio')?.get('default_envs');
    env = defaults?.split(/[\s,]+/).find((name) => name.length > 0);
  }
  const visited = new Set<string>();
  const lookup = (sectionName: string): string | undefined => {
    if (visited.has(sectionName)) {
      return undefined;
    }
    visited.add(sectionName);
    const section = ini.get(sectionName);
    if (!section) {
      return undefined;
    }
    const own = section.get('upload_speed');
    if (own !== undefined) {
      return own;
    }
    for (const parent of (section.get('extends') ?? '').split(/[\s,]+/)) {
      if (parent) {
        const inherited = lookup(parent);
        if (inherited !== undefined) {
          return inherited;
        }
      }
    }
    return undefined;
  };
  const value = (env ? lookup(`env:${env}`) : undefined) ?? lookup('env');
  if (value === undefined || !/^\d+$/.test(value)) {
    return undefined;
  }
  const baud = Number(value);
  return baud > 0 ? baud : undefined;
}

/**
 * Baud rate for flashing a prebuilt image: the requested one, else the
 * project's PlatformIO `upload_speed`, else DEFAULT_ESPTOOL_BAUD.
 */
export function resolveUploadBaud(workspaceFolder: string, requested?: number): number {
  return requested ?? readPioUploadSpeed(workspaceFolder) ?? DEFAULT_ESPTOOL_BAUD;
}

/** Resolve the pio executable from the pioarduino penv, falling back to PATH. */
function findPioBinary(): string {
  try {
    const binDir = pioCore.getEnvBinDir();
    const candidate = path.join(binDir, process.platform === 'win32' ? 'pio.exe' : 'pio');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // fall through to PATH lookup
  }
  return 'pio';
}

/** Resolve the esptool executable from PlatformIO's Python environment or PATH. */
function findEsptoolBinary(): string {
  const executableNames =
    process.platform === 'win32' ? ['esptool.exe', 'esptool.py'] : ['esptool', 'esptool.py'];
  try {
    const binDir = pioCore.getEnvBinDir();
    for (const name of executableNames) {
      const candidate = path.join(binDir, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // fall through to PATH lookup
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const name of executableNames) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  throw new Error('esptool was not found in the PlatformIO environment or PATH');
}

/** Resolve the installed esptool version before releasing the serial port. */
function findEsptoolVersion(command: string): { major: number; version: string } {
  // `esptool version` is the subcommand in current esptool releases; fall back to
  // `--version` for builds that only understand the flag.
  let detail = '';
  for (const args of [['version'], ['--version']]) {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 5000 });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    const match = output.match(/\bv?(\d+)\.(\d+)(?:\.(\d+))?/i);
    if (!result.error && result.status === 0 && match) {
      return { major: Number(match[1]), version: match[0] };
    }
    detail ||= result.error?.message ?? (output.trim() || `exit code ${result.status}`);
  }
  throw new Error(`Could not determine esptool version before upload: ${detail}`);
}

/** Resolve an in-workspace merged image for direct esptool flashing. */
function resolveFirmwareFileCommand(
  workspaceFolder: string,
  firmwarePath: string,
  uploadPort: string | undefined,
  baudRate: number | undefined
): { command: string; args: string[]; label: string } {
  if (!uploadPort) {
    throw new Error('Connect to the board before uploading a prebuilt firmware image');
  }

  const workspaceRealPath = fs.realpathSync(workspaceFolder);
  const imagePath = path.resolve(workspaceFolder, firmwarePath);
  const realImagePath = fs.realpathSync(imagePath);
  const relativeImagePath = path.relative(workspaceRealPath, realImagePath);
  if (relativeImagePath === '..' || relativeImagePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeImagePath)) {
    throw new Error('Prebuilt firmware image must be inside the open workspace');
  }
  const imageStat = fs.statSync(realImagePath);
  if (!imageStat.isFile() || imageStat.size === 0) {
    throw new Error('Prebuilt firmware image must be a non-empty file');
  }

  const command = findEsptoolBinary();
  const { major, version } = findEsptoolVersion(command);
  const writeFlashCommand = major >= 5 ? 'write-flash' : 'write_flash';
  const flashSizeOption = major >= 5 ? '--flash-size' : '--flash_size';
  const args = [
    '--chip',
    'auto',
    '--port',
    uploadPort,
    '--baud',
    String(resolveUploadBaud(workspaceFolder, baudRate)),
    writeFlashCommand,
    flashSizeOption,
    'detect',
    '0x0',
    realImagePath,
  ];
  return { command, args, label: `esptool ${version} flash (${path.basename(realImagePath)})` };
}

/**
 * Resolve the upload command for the workspace: PlatformIO if platformio.ini
 * environments exist, otherwise ESP-IDF (idf.py flash).
 */
async function resolveUploadCommand(
  workspaceFolder: string,
  environment: string | undefined,
  uploadPort: string | undefined,
  baudRate: number | undefined
): Promise<{ command: string; args: string[]; label: string }> {
  const pioEnvs = await findPioEnvironments(workspaceFolder);
  if (pioEnvs.length > 0) {
    const environments = [...new Set(pioEnvs.map((env) => env.environmentName))];
    let env = environment;
    if (!env) {
      if (environments.length === 1) {
        env = environments[0];
      } else {
        throw new Error(
          `Multiple PlatformIO environments found — specify one of: ${environments.join(', ')}`
        );
      }
    } else if (!environments.includes(env)) {
      throw new Error(
        `Unknown PlatformIO environment '${env}' — available: ${environments.join(', ')}`
      );
    }
    const args = ['run', '-e', env, '-t', 'upload'];
    if (uploadPort) {
      args.push('--upload-port', uploadPort);
    }
    if (baudRate !== undefined) {
      // `pio run` has no option to override upload_speed for one run.
      throw new Error(
        `baudRate is not supported for PlatformIO uploads: set upload_speed in [env:${env}] of platformio.ini`
      );
    }
    return { command: findPioBinary(), args, label: `pio upload (${env})` };
  }

  const idfBuilds = await findEspIdfBuilds(workspaceFolder);
  if (idfBuilds.length > 0) {
    // idf.py must be on PATH (exported IDF environment).
    const args = ['flash'];
    if (uploadPort) {
      args.push('-p', uploadPort);
    }
    if (baudRate !== undefined) {
      args.push('-b', String(baudRate));
    }
    return { command: 'idf.py', args, label: 'idf.py flash' };
  }

  throw new Error(
    'No PlatformIO environments or ESP-IDF builds found in the workspace — build the project first'
  );
}

/**
 * Run the upload tool as a VS Code task whose Pseudoterminal wraps our own
 * child process: output is visible in the terminal UI *and* captured for the
 * tool result (a plain ShellExecution exposes no output programmatically).
 */
function executeUploadTask(
  command: string,
  args: string[],
  cwd: string,
  label: string
): Promise<{ exitCode: number | null; outputTail: string }> {
  return new Promise((resolve, reject) => {
    const writeEmitter = new vscode.EventEmitter<string>();
    const closeEmitter = new vscode.EventEmitter<number>();
    let child: ChildProcess | undefined;
    let tail = '';
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const settle = (exitCode: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      closeEmitter.fire(exitCode ?? 1);
      resolve({ exitCode, outputTail: compactUploadOutput(tail).slice(-TAIL_LIMIT_BYTES) });
    };

    const appendOutput = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      // Pseudoterminals require CRLF line endings.
      writeEmitter.fire(text.replace(/\r?\n/g, '\r\n'));
      tail = (tail + text).slice(-RAW_TAIL_LIMIT_BYTES);
    };

    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open: () => {
        writeEmitter.fire(`${command} ${args.join(' ')}\r\n`);
        try {
          child = spawn(command, args, { cwd });
        } catch (err) {
          settled = true;
          reject(err);
          closeEmitter.fire(1);
          return;
        }
        child.stdout?.on('data', appendOutput);
        child.stderr?.on('data', appendOutput);
        child.on('error', (err) => {
          if (!settled) {
            settled = true;
            closeEmitter.fire(1);
            reject(err);
          }
        });
        child.on('close', (code) => settle(code));
        timeoutTimer = setTimeout(() => {
          tail += '\n[ESP Decoder] Upload timed out — killing process';
          child?.kill();
          settle(null);
        }, UPLOAD_TIMEOUT_MS);
      },
      close: () => {
        // Terminal closed by the user — kill the child; 'close' settles.
        child?.kill();
      },
    };

    const task = new vscode.Task(
      { type: MCP_UPLOAD_TASK_TYPE },
      vscode.TaskScope.Workspace,
      label,
      'ESP Decoder',
      new vscode.CustomExecution(async () => pty)
    );
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always,
      clear: true,
    };

    vscode.tasks.executeTask(task).then(undefined, (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * Upload firmware via PlatformIO or ESP-IDF, releasing the serial port for
 * the duration and reacquiring it afterwards (same flow as pioarduino's
 * onWillUpload/onDidUpload integration).
 */
export async function runUpload(
  serial: SerialPortManager,
  workspaceFolder: string,
  environment: string | undefined,
  firmwarePath: string | undefined,
  log: vscode.OutputChannel,
  options: UploadOptions = {}
): Promise<UploadResult> {
  if (uploadInFlight) {
    throw new Error('An upload is already in progress');
  }
  uploadInFlight = true;
  const start = Date.now();
  let uploadOwnership: ReturnType<SerialPortManager['acquireUploadOwnership']> | undefined;
  let label: string | undefined;
  try {
    uploadOwnership = serial.acquireUploadOwnership();
    if (firmwarePath && environment) {
      throw new Error('Choose either a PlatformIO environment or a prebuilt firmware image');
    }
    const { baudRate } = options;
    if (baudRate !== undefined && (!Number.isInteger(baudRate) || baudRate <= 0)) {
      throw new Error(`Invalid baud rate: ${baudRate}`);
    }
    const resolved = firmwarePath
      ? resolveFirmwareFileCommand(workspaceFolder, firmwarePath, serial.selectedPath, baudRate)
      : await resolveUploadCommand(workspaceFolder, environment, serial.selectedPath, baudRate);
    const { command, args } = resolved;
    label = resolved.label;

    log.appendLine(`[ESP Decoder] MCP upload: releasing serial port for ${label}`);
    await serial.releasePort();
    const { exitCode, outputTail } = await executeUploadTask(
      command,
      args,
      workspaceFolder,
      label
    );
    const result: UploadResult = {
      success: exitCode === 0,
      exitCode,
      durationMs: Date.now() - start,
      outputTail,
    };
    lastUpload = { label, finishedAt: new Date().toISOString(), result };
    return result;
  } catch (err) {
    // Only an upload that got going is recorded: a refused second upload
    // must not overwrite the outcome of the one still running.
    if (uploadOwnership) {
      lastUpload = {
        label,
        finishedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  } finally {
    try {
      if (uploadOwnership) {
        await reacquireWithRetry(serial, log, uploadOwnership.token);
      }
    } finally {
      uploadOwnership?.release();
      uploadInFlight = false;
    }
  }
}

/**
 * Reconnect with a short back-off — the OS may still hold the USB device for
 * a moment after the upload tool exits (mirrors extension.ts).
 */
async function reacquireWithRetry(
  serial: SerialPortManager,
  log: vscode.OutputChannel,
  uploadToken?: symbol,
  maxAttempts = 5,
  baseDelayMs = 300
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await serial.reacquirePort(uploadToken);
      return;
    } catch (err) {
      if (attempt === maxAttempts) {
        log.appendLine(`[ESP Decoder] MCP upload: failed to reacquire port: ${err}`);
        return;
      }
      await new Promise((r) => setTimeout(r, baseDelayMs * attempt));
    }
  }
}
