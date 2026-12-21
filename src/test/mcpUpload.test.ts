/**
 * Unit tests for the MCP upload flow (mcpUpload.runUpload):
 * - command resolution (PlatformIO / ESP-IDF / prebuilt image via esptool)
 * - esptool version detection (`esptool version`, fallback `--version`)
 * - serial port release/reacquire bracketing and ownership
 * - task execution: exit codes, output tail, spawn errors, timeout
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter as NodeEventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const h = vi.hoisted(() => ({
  binDir: '' as string,
  binDirThrows: false,
  executedTasks: [] as { name: string; definition: { type: string } }[],
  ptyWrites: [] as string[],
}));

vi.mock('vscode', () => {
  class EventEmitter<T> {
    private listeners: ((e: T) => void)[] = [];
    event = (listener: (e: T) => void) => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
    fire(e: T) {
      this.listeners.forEach((l) => l(e));
    }
    dispose() {}
  }
  class CustomExecution {
    constructor(public readonly callback: () => Promise<unknown>) {}
  }
  class Task {
    presentationOptions: unknown;
    constructor(
      public readonly definition: { type: string },
      public readonly scope: unknown,
      public readonly name: string,
      public readonly source: string,
      public readonly execution: CustomExecution
    ) {}
  }
  return {
    EventEmitter,
    CustomExecution,
    Task,
    TaskScope: { Workspace: 2 },
    TaskRevealKind: { Always: 1 },
    tasks: {
      executeTask: async (task: Task) => {
        h.executedTasks.push(task);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pty = (await task.execution.callback()) as any;
        pty.onDidWrite((t: string) => h.ptyWrites.push(t));
        pty.open();
        return {};
      },
    },
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn(), spawnSync: vi.fn() };
});

vi.mock('pioarduino-node-helpers', () => ({
  core: {
    getEnvBinDir: () => {
      if (h.binDirThrows) {
        throw new Error('no penv');
      }
      return h.binDir;
    },
  },
}));

vi.mock('../pioIntegration', () => ({ findPioEnvironments: vi.fn(async () => []) }));
vi.mock('../espIdfIntegration', () => ({ findEspIdfBuilds: vi.fn(async () => []) }));

import * as childProcess from 'child_process';
import { runUpload, MCP_UPLOAD_TASK_TYPE } from '../mcpUpload.js';
import { findPioEnvironments } from '../pioIntegration';
import { findEspIdfBuilds } from '../espIdfIntegration';
import type { SerialPortManager } from '../serialPortManager.js';

const spawnMock = vi.mocked(childProcess.spawn);
const spawnSyncMock = vi.mocked(childProcess.spawnSync);
const findPioMock = vi.mocked(findPioEnvironments);
const findIdfMock = vi.mocked(findEspIdfBuilds);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-mcp-upload-'));
const workspace = path.join(tmpRoot, 'ws');
const outside = path.join(tmpRoot, 'outside');
const penvBin = path.join(tmpRoot, 'penv-bin');
fs.mkdirSync(path.join(workspace, 'build'), { recursive: true });
fs.mkdirSync(outside);
fs.mkdirSync(penvBin);
fs.writeFileSync(path.join(workspace, 'build', 'merged.bin'), Buffer.alloc(16, 0xff));
fs.writeFileSync(path.join(workspace, 'build', 'empty.bin'), '');
fs.writeFileSync(path.join(outside, 'evil.bin'), Buffer.alloc(16, 0xaa));
// File symlinks need a privilege on Windows (admin / Developer Mode): skip only
// the symlink case when unavailable instead of failing the whole suite.
let canSymlink = true;
try {
  fs.symlinkSync(path.join(outside, 'evil.bin'), path.join(workspace, 'build', 'link.bin'));
} catch {
  canSymlink = false;
}
const esptoolName = process.platform === 'win32' ? 'esptool.exe' : 'esptool';
const pioName = process.platform === 'win32' ? 'pio.exe' : 'pio';
fs.writeFileSync(path.join(penvBin, esptoolName), '');
fs.writeFileSync(path.join(penvBin, pioName), '');

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const log = { appendLine: vi.fn() } as unknown as import('vscode').OutputChannel;

interface FakeChild extends NodeEventEmitter {
  stdout: NodeEventEmitter;
  stderr: NodeEventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

function makeChild(): FakeChild {
  const child = new NodeEventEmitter() as FakeChild;
  child.stdout = new NodeEventEmitter();
  child.stderr = new NodeEventEmitter();
  child.kill = vi.fn();
  return child;
}

/** spawn() returns a child that prints `output` and exits with `code`. */
function childExiting(code: number, output = '', stderr = '') {
  spawnMock.mockImplementation((() => {
    const child = makeChild();
    setImmediate(() => {
      if (output) child.stdout.emit('data', Buffer.from(output));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  }) as unknown as typeof childProcess.spawn);
}

function spawnSyncResult(status: number | null, stdout = '', error?: Error) {
  return { status, stdout, stderr: '', error, pid: 1, output: [], signal: null } as unknown as ReturnType<
    typeof childProcess.spawnSync
  >;
}

function makeSerial(selectedPath: string | null = '/dev/cu.usbmodem1') {
  let owner: symbol | null = null;
  const serial = {
    selectedPath: selectedPath ?? undefined,
    get uploadInProgress() {
      return owner !== null;
    },
    acquireUploadOwnership: vi.fn(() => {
      if (owner) throw new Error('An upload is already in progress');
      const token = Symbol('upload');
      owner = token;
      return { token, release: () => { if (owner === token) owner = null; } };
    }),
    releasePort: vi.fn(async () => {}),
    reacquirePort: vi.fn(async (_token?: symbol) => {}),
  };
  return serial;
}

function asSerial(s: ReturnType<typeof makeSerial>): SerialPortManager {
  return s as unknown as SerialPortManager;
}

function pioEnv(name: string) {
  return { environmentName: name, elfPath: `/ws/.pio/build/${name}/firmware.elf` } as Awaited<
    ReturnType<typeof findPioEnvironments>
  >[number];
}

beforeEach(() => {
  h.binDir = penvBin;
  h.binDirThrows = false;
  h.executedTasks.length = 0;
  h.ptyWrites.length = 0;
  spawnMock.mockReset();
  spawnSyncMock.mockReset();
  findPioMock.mockReset().mockResolvedValue([]);
  findIdfMock.mockReset().mockResolvedValue([]);
  childExiting(0, 'done\n');
});

// ---------------------------------------------------------------------------
// Prebuilt image via esptool
// ---------------------------------------------------------------------------

describe('runUpload — prebuilt firmware image (esptool)', () => {
  it('queries the version with `esptool version` and uses v5 hyphenated syntax', async () => {
    spawnSyncMock.mockReturnValue(spawnSyncResult(0, 'esptool v5.1.0\n5.1.0\n'));
    const serial = makeSerial();

    const result = await runUpload(asSerial(serial), workspace, undefined, 'build/merged.bin', log);

    expect(result.success).toBe(true);
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    expect(spawnSyncMock.mock.calls[0][0]).toBe(path.join(penvBin, esptoolName));
    expect(spawnSyncMock.mock.calls[0][1]).toEqual(['version']);

    const [command, args] = spawnMock.mock.calls[0] as unknown as [string, string[]];
    expect(command).toBe(path.join(penvBin, esptoolName));
    expect(args).toEqual([
      '--chip', 'auto',
      '--port', '/dev/cu.usbmodem1',
      '--baud', '460800',
      'write-flash', '--flash-size', 'detect',
      '0x0', fs.realpathSync(path.join(workspace, 'build', 'merged.bin')),
    ]);
    expect(h.executedTasks[0].name).toBe('esptool v5.1.0 flash (merged.bin)');
    expect(h.executedTasks[0].definition.type).toBe(MCP_UPLOAD_TASK_TYPE);
  });

  it('uses v4 underscore syntax for esptool 4.x', async () => {
    spawnSyncMock.mockReturnValue(spawnSyncResult(0, 'esptool.py v4.8.1\n4.8.1\n'));
    await runUpload(asSerial(makeSerial()), workspace, undefined, 'build/merged.bin', log);

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain('write_flash');
    expect(args).toContain('--flash_size');
    expect(args).not.toContain('write-flash');
  });

  it('falls back to `--version` when the `version` subcommand fails', async () => {
    spawnSyncMock
      .mockReturnValueOnce(spawnSyncResult(2, 'invalid choice: version'))
      .mockReturnValueOnce(spawnSyncResult(0, 'esptool.py v4.7.0'));

    await runUpload(asSerial(makeSerial()), workspace, undefined, 'build/merged.bin', log);

    expect(spawnSyncMock.mock.calls.map((c) => c[1])).toEqual([['version'], ['--version']]);
    expect(spawnMock.mock.calls[0][1]).toContain('write_flash');
  });

  it('fails before releasing the port when the version cannot be determined', async () => {
    spawnSyncMock
      .mockReturnValueOnce(spawnSyncResult(null, '', new Error('spawn EACCES')))
      .mockReturnValueOnce(spawnSyncResult(1, 'usage: esptool'));
    const serial = makeSerial();

    await expect(
      runUpload(asSerial(serial), workspace, undefined, 'build/merged.bin', log)
    ).rejects.toThrow(/Could not determine esptool version.*spawn EACCES/);
    expect(serial.releasePort).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(serial.uploadInProgress).toBe(false);
  });

  it('finds esptool on PATH when the PlatformIO penv is unavailable', async () => {
    h.binDirThrows = true;
    const originalPath = process.env.PATH;
    process.env.PATH = [path.join(tmpRoot, 'missing'), penvBin].join(path.delimiter);
    spawnSyncMock.mockReturnValue(spawnSyncResult(0, 'esptool v5.0.0'));
    try {
      await runUpload(asSerial(makeSerial()), workspace, undefined, 'build/merged.bin', log);
      expect(spawnMock.mock.calls[0][0]).toBe(path.join(penvBin, esptoolName));
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('errors when esptool is nowhere to be found', async () => {
    h.binDirThrows = true;
    const originalPath = process.env.PATH;
    process.env.PATH = path.join(tmpRoot, 'missing');
    try {
      await expect(
        runUpload(asSerial(makeSerial()), workspace, undefined, 'build/merged.bin', log)
      ).rejects.toThrow(/esptool was not found/);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('requires a selected serial port', async () => {
    await expect(
      runUpload(asSerial(makeSerial(null)), workspace, undefined, 'build/merged.bin', log)
    ).rejects.toThrow(/Connect to the board/);
  });

  it.each([
    ['a relative path escaping the workspace', '../outside/evil.bin'],
    ['an absolute path outside the workspace', path.join(outside, 'evil.bin')],
  ])('rejects %s', async (_label, firmwarePath) => {
    const serial = makeSerial();
    await expect(
      runUpload(asSerial(serial), workspace, undefined, firmwarePath, log)
    ).rejects.toThrow(/inside the open workspace/);
    expect(serial.releasePort).not.toHaveBeenCalled();
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it.skipIf(!canSymlink)('rejects a symlink pointing outside the workspace', async () => {
    const serial = makeSerial();
    await expect(
      runUpload(asSerial(serial), workspace, undefined, 'build/link.bin', log)
    ).rejects.toThrow(/inside the open workspace/);
    expect(serial.releasePort).not.toHaveBeenCalled();
  });

  it('rejects an empty image and a directory', async () => {
    await expect(
      runUpload(asSerial(makeSerial()), workspace, undefined, 'build/empty.bin', log)
    ).rejects.toThrow(/non-empty file/);
    await expect(
      runUpload(asSerial(makeSerial()), workspace, undefined, 'build', log)
    ).rejects.toThrow(/non-empty file/);
  });

  it('rejects a missing image', async () => {
    await expect(
      runUpload(asSerial(makeSerial()), workspace, undefined, 'build/nope.bin', log)
    ).rejects.toThrow(/ENOENT/);
  });

  it('rejects specifying both an environment and an image', async () => {
    const serial = makeSerial();
    await expect(
      runUpload(asSerial(serial), workspace, 'esp32dev', 'build/merged.bin', log)
    ).rejects.toThrow(/either a PlatformIO environment or a prebuilt firmware image/);
    expect(serial.releasePort).not.toHaveBeenCalled();
    expect(serial.uploadInProgress).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// PlatformIO / ESP-IDF command resolution
// ---------------------------------------------------------------------------

describe('runUpload — PlatformIO / ESP-IDF', () => {
  it('auto-selects the single PlatformIO environment (deduplicated) and passes the port', async () => {
    findPioMock.mockResolvedValue([pioEnv('esp32dev'), pioEnv('esp32dev')]);

    await runUpload(asSerial(makeSerial()), workspace, undefined, undefined, log);

    const [command, args, options] = spawnMock.mock.calls[0] as unknown as [string, string[], { cwd: string }];
    expect(command).toBe(path.join(penvBin, pioName));
    expect(args).toEqual(['run', '-e', 'esp32dev', '-t', 'upload', '--upload-port', '/dev/cu.usbmodem1']);
    expect(options.cwd).toBe(workspace);
    expect(h.executedTasks[0].name).toBe('pio upload (esp32dev)');
    expect(findIdfMock).not.toHaveBeenCalled();
  });

  it('omits --upload-port when no port is selected and falls back to pio on PATH', async () => {
    h.binDirThrows = true;
    findPioMock.mockResolvedValue([pioEnv('esp32dev')]);

    await runUpload(asSerial(makeSerial(null)), workspace, undefined, undefined, log);

    expect(spawnMock.mock.calls[0][0]).toBe('pio');
    expect(spawnMock.mock.calls[0][1]).toEqual(['run', '-e', 'esp32dev', '-t', 'upload']);
  });

  it('requires an environment when several exist', async () => {
    findPioMock.mockResolvedValue([pioEnv('esp32dev'), pioEnv('esp32s3')]);
    const serial = makeSerial();
    await expect(
      runUpload(asSerial(serial), workspace, undefined, undefined, log)
    ).rejects.toThrow(/specify one of: esp32dev, esp32s3/);
    expect(serial.releasePort).not.toHaveBeenCalled();
  });

  it('uses the requested environment', async () => {
    findPioMock.mockResolvedValue([pioEnv('esp32dev'), pioEnv('esp32s3')]);
    await runUpload(asSerial(makeSerial()), workspace, 'esp32s3', undefined, log);
    expect(spawnMock.mock.calls[0][1]).toEqual(
      expect.arrayContaining(['-e', 'esp32s3'])
    );
  });

  it('rejects an unknown environment', async () => {
    findPioMock.mockResolvedValue([pioEnv('esp32dev')]);
    await expect(
      runUpload(asSerial(makeSerial()), workspace, 'nope', undefined, log)
    ).rejects.toThrow(/Unknown PlatformIO environment 'nope'/);
  });

  it('falls back to idf.py flash for ESP-IDF projects', async () => {
    findIdfMock.mockResolvedValue([{ elfPath: '/ws/build/app.elf' }] as Awaited<
      ReturnType<typeof findEspIdfBuilds>
    >);
    await runUpload(asSerial(makeSerial()), workspace, undefined, undefined, log);
    expect(spawnMock.mock.calls[0][0]).toBe('idf.py');
    expect(spawnMock.mock.calls[0][1]).toEqual(['flash', '-p', '/dev/cu.usbmodem1']);
  });

  it('errors when the workspace has no build system', async () => {
    await expect(
      runUpload(asSerial(makeSerial()), workspace, undefined, undefined, log)
    ).rejects.toThrow(/No PlatformIO environments or ESP-IDF builds/);
  });
});

// ---------------------------------------------------------------------------
// Execution, port handling, results
// ---------------------------------------------------------------------------

describe('runUpload — execution and serial port bracketing', () => {
  beforeEach(() => {
    findPioMock.mockResolvedValue([pioEnv('esp32dev')]);
  });

  it('releases the port before spawning and reacquires it with the upload token afterwards', async () => {
    const order: string[] = [];
    const serial = makeSerial();
    serial.releasePort.mockImplementation(async () => { order.push('release'); });
    serial.reacquirePort.mockImplementation(async () => { order.push('reacquire'); });
    spawnMock.mockImplementation((() => {
      order.push('spawn');
      const child = makeChild();
      setImmediate(() => child.emit('close', 0));
      return child;
    }) as unknown as typeof childProcess.spawn);

    await runUpload(asSerial(serial), workspace, undefined, undefined, log);

    expect(order).toEqual(['release', 'spawn', 'reacquire']);
    const token = serial.acquireUploadOwnership.mock.results[0].value.token;
    expect(serial.reacquirePort).toHaveBeenCalledWith(token);
    expect(serial.uploadInProgress).toBe(false);
  });

  it('reports success, exit code, duration and the combined output tail', async () => {
    childExiting(0, 'Writing at 0x00010000...\n', 'Hard resetting via RTS pin...\n');
    const result = await runUpload(asSerial(makeSerial()), workspace, undefined, undefined, log);
    expect(result).toMatchObject({ success: true, exitCode: 0 });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.outputTail).toBe('Writing at 0x00010000...\nHard resetting via RTS pin...\n');
    // Pseudoterminal output uses CRLF
    expect(h.ptyWrites.join('')).toContain('Writing at 0x00010000...\r\n');
  });

  it('reports failure for a non-zero exit code and still reacquires the port', async () => {
    childExiting(1, 'A fatal error occurred: Failed to connect\n');
    const serial = makeSerial();
    const result = await runUpload(asSerial(serial), workspace, undefined, undefined, log);
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(result.outputTail).toContain('Failed to connect');
    expect(serial.reacquirePort).toHaveBeenCalledOnce();
  });

  it('caps the output tail at 8 KB', async () => {
    childExiting(0, 'x'.repeat(20_000) + 'END');
    const result = await runUpload(asSerial(makeSerial()), workspace, undefined, undefined, log);
    expect(result.outputTail.length).toBe(8 * 1024);
    expect(result.outputTail.endsWith('END')).toBe(true);
  });

  it('rejects on a spawn error but still reacquires the port and releases ownership', async () => {
    spawnMock.mockImplementation((() => {
      const child = makeChild();
      setImmediate(() => child.emit('error', new Error('spawn pio ENOENT')));
      return child;
    }) as unknown as typeof childProcess.spawn);
    const serial = makeSerial();

    await expect(
      runUpload(asSerial(serial), workspace, undefined, undefined, log)
    ).rejects.toThrow(/ENOENT/);
    expect(serial.reacquirePort).toHaveBeenCalledOnce();
    expect(serial.uploadInProgress).toBe(false);
  });

  it('refuses a second upload while one is in flight', async () => {
    let finish!: () => void;
    spawnMock.mockImplementation((() => {
      const child = makeChild();
      finish = () => child.emit('close', 0);
      return child;
    }) as unknown as typeof childProcess.spawn);
    const serial = makeSerial();

    const first = runUpload(asSerial(serial), workspace, undefined, undefined, log);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    await expect(
      runUpload(asSerial(serial), workspace, undefined, undefined, log)
    ).rejects.toThrow(/already in progress/);

    finish();
    await expect(first).resolves.toMatchObject({ success: true });
    // A new upload is possible afterwards.
    childExiting(0);
    await expect(
      runUpload(asSerial(serial), workspace, undefined, undefined, log)
    ).resolves.toMatchObject({ success: true });
  });

  it('propagates ownership conflicts from the serial manager without touching the port', async () => {
    const serial = makeSerial();
    serial.acquireUploadOwnership.mockImplementation(() => {
      throw new Error('Cannot start an upload while a serial connection is in progress');
    });
    await expect(
      runUpload(asSerial(serial), workspace, undefined, undefined, log)
    ).rejects.toThrow(/connection is in progress/);
    expect(serial.releasePort).not.toHaveBeenCalled();
    expect(serial.reacquirePort).not.toHaveBeenCalled();
    // The module-level in-flight flag must be cleared again.
    await expect(
      runUpload(asSerial(makeSerial()), workspace, undefined, undefined, log)
    ).resolves.toMatchObject({ success: true });
  });

  it('retries reacquiring the port with back-off', async () => {
    const serial = makeSerial();
    serial.reacquirePort
      .mockRejectedValueOnce(new Error('busy'))
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce(undefined);

    const result = await runUpload(asSerial(serial), workspace, undefined, undefined, log);
    expect(result.success).toBe(true);
    expect(serial.reacquirePort).toHaveBeenCalledTimes(3);
  });

  describe('with fake timers', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('gives up reacquiring after 5 attempts and logs instead of throwing', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const serial = makeSerial();
      serial.reacquirePort.mockRejectedValue(new Error('gone'));
      const appendLine = vi.fn();

      const pending = runUpload(asSerial(serial), workspace, undefined, undefined, {
        appendLine,
      } as unknown as import('vscode').OutputChannel);
      await vi.waitFor(() => expect(serial.reacquirePort).toHaveBeenCalled());
      // Back-off totals 300+600+900+1200 ms — well below the upload timeout.
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(pending).resolves.toMatchObject({ success: true });
      expect(serial.reacquirePort).toHaveBeenCalledTimes(5);
      expect(appendLine).toHaveBeenCalledWith(expect.stringMatching(/failed to reacquire port/));
      expect(serial.uploadInProgress).toBe(false);
    });

    it('kills the upload after the 10 minute timeout', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const child = makeChild();
      spawnMock.mockReturnValue(child as unknown as ReturnType<typeof childProcess.spawn>);

      const pending = runUpload(asSerial(makeSerial()), workspace, undefined, undefined, log);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      const result = await pending;
      expect(child.kill).toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, exitCode: null });
      expect(result.outputTail).toMatch(/timed out/);
    });
  });
});
