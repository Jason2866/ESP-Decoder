/**
 * Unit tests for SerialPortManager.filterPorts regex filtering.
 *
 * Covers platform-specific filtering for darwin (macOS), linux, and win32
 * to prevent regressions in Bluetooth/internal port exclusion.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SerialPort } from 'serialport';
import { SerialPortManager } from '../serialPortManager.js';

// Mock vscode before importing SerialPortManager
vi.mock('serialport', () => {
  class MockSerialPort {
    static throwOnConstruct = false;
    static list = vi.fn(async () => []);
    isOpen = false;
    constructor() {
      if (MockSerialPort.throwOnConstruct) {
        throw new Error('invalid path');
      }
    }
    on() { return this; }
    open(cb: (err: Error | null) => void) {
      this.isOpen = true;
      cb(null);
    }
    set(_options: { dtr?: boolean; rts?: boolean }, cb: (err: Error | null) => void) {
      cb(null);
    }
    close(cb?: (err?: Error | null) => void) {
      this.isOpen = false;
      if (cb) {
        cb(null);
      }
    }
  }
  return { SerialPort: MockSerialPort };
});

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
    window: {
      createOutputChannel: () => ({
        appendLine: () => {},
        dispose: () => {},
      }),
      showErrorMessage: () => {},
    },
    workspace: {
      getConfiguration: () => ({
        get: (_section: string, defaultValue?: unknown) => defaultValue,
      }),
    },
    Disposable: class {
      dispose() {}
    },
  };
});

interface PortEntry {
  path: string;
  manufacturer?: string;
}

interface FilterPortsTestCase {
  name: string;
  platform: 'darwin' | 'linux' | 'win32';
  input: PortEntry[];
  expectedKeptPaths: string[];
  expectedFilteredPaths: string[];
}

describe('SerialPortManager.filterPorts', () => {
  let manager: SerialPortManager;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

  beforeEach(() => {
    manager = new SerialPortManager();
  });

  afterEach(() => {
    // Restore original platform
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    } else {
      // If there was no original descriptor, delete the mock
      // @ts-expect-error: platform is read-only
      delete process.platform;
    }
  });

  function setPlatform(platform: 'darwin' | 'linux' | 'win32') {
    Object.defineProperty(process, 'platform', {
      value: platform,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  const testCases: FilterPortsTestCase[] = [
    // Darwin (macOS) tests
    {
      name: 'filterPorts filters out .Bluetooth paths on darwin',
      platform: 'darwin',
      input: [
        { path: '/dev/tty.usbserial-1234' },
        { path: '/dev/tty.Bluetooth-Incoming-Port' },
        { path: '/dev/tty.usbmodem-5678' },
      ],
      expectedKeptPaths: ['/dev/tty.usbserial-1234', '/dev/tty.usbmodem-5678'],
      expectedFilteredPaths: ['/dev/tty.Bluetooth-Incoming-Port'],
    },
    {
      name: 'filterPorts filters out .debug paths on darwin (case insensitive)',
      platform: 'darwin',
      input: [
        { path: '/dev/tty.debug-xyz' },
        { path: '/dev/tty.DEBUG-ABC' },
        { path: '/dev/tty.usbserial-1234' },
      ],
      expectedKeptPaths: ['/dev/tty.usbserial-1234'],
      expectedFilteredPaths: ['/dev/tty.debug-xyz', '/dev/tty.DEBUG-ABC'],
    },
    {
      name: 'filterPorts handles mixed Bluetooth and debug on darwin',
      platform: 'darwin',
      input: [
        { path: '/dev/tty.Bluetooth-Keyboard' },
        { path: '/dev/tty.debug-console' },
        { path: '/dev/tty.usbserial-FTDI123' },
        { path: '/dev/cu.usbserial-FTDI123' },
      ],
      expectedKeptPaths: ['/dev/tty.usbserial-FTDI123', '/dev/cu.usbserial-FTDI123'],
      expectedFilteredPaths: ['/dev/tty.Bluetooth-Keyboard', '/dev/tty.debug-console'],
    },

    // Linux tests
    {
      name: 'filterPorts filters out /ttyS0 on linux',
      platform: 'linux',
      input: [
        { path: '/dev/ttyUSB0' },
        { path: '/dev/ttyS0' },
        { path: '/dev/ttyACM0' },
      ],
      expectedKeptPaths: ['/dev/ttyUSB0', '/dev/ttyACM0'],
      expectedFilteredPaths: ['/dev/ttyS0'],
    },
    {
      name: 'filterPorts filters out all /ttyS* ports on linux',
      platform: 'linux',
      input: [
        { path: '/dev/ttyS0' },
        { path: '/dev/ttyS1' },
        { path: '/dev/ttyS99' },
        { path: '/dev/ttyUSB0' },
      ],
      expectedKeptPaths: ['/dev/ttyUSB0'],
      expectedFilteredPaths: ['/dev/ttyS0', '/dev/ttyS1', '/dev/ttyS99'],
    },
    {
      name: 'filterPorts filters out /rfcomm ports on linux',
      platform: 'linux',
      input: [
        { path: '/dev/rfcomm0' },
        { path: '/dev/rfcomm1' },
        { path: '/dev/rfcomm99' },
        { path: '/dev/ttyUSB0' },
      ],
      expectedKeptPaths: ['/dev/ttyUSB0'],
      expectedFilteredPaths: ['/dev/rfcomm0', '/dev/rfcomm1', '/dev/rfcomm99'],
    },
    {
      name: 'filterPorts handles mixed ttyS and rfcomm on linux',
      platform: 'linux',
      input: [
        { path: '/dev/rfcomm0' },
        { path: '/dev/ttyS0' },
        { path: '/dev/ttyS5' },
        { path: '/dev/ttyUSB0' },
        { path: '/dev/ttyACM0' },
      ],
      expectedKeptPaths: ['/dev/ttyUSB0', '/dev/ttyACM0'],
      expectedFilteredPaths: ['/dev/rfcomm0', '/dev/ttyS0', '/dev/ttyS5'],
    },

    // Win32 tests
    {
      name: 'filterPorts filters out Bluetooth manufacturer on win32',
      platform: 'win32',
      input: [
        { path: 'COM3', manufacturer: 'Silicon Labs' },
        { path: 'COM4', manufacturer: 'Microsoft Bluetooth' },
        { path: 'COM5', manufacturer: 'FTDI' },
      ],
      expectedKeptPaths: ['COM3', 'COM5'],
      expectedFilteredPaths: ['COM4'],
    },
    {
      name: 'filterPorts filters out bluetooth (lowercase) manufacturer on win32',
      platform: 'win32',
      input: [
        { path: 'COM1', manufacturer: 'Generic bluetooth adapter' },
        { path: 'COM2', manufacturer: 'Bluetooth Serial' },
        { path: 'COM3', manufacturer: 'Prolific' },
      ],
      expectedKeptPaths: ['COM3'],
      expectedFilteredPaths: ['COM1', 'COM2'],
    },
    {
      name: 'filterPorts handles empty/undefined manufacturer on win32',
      platform: 'win32',
      input: [
        { path: 'COM1', manufacturer: undefined },
        { path: 'COM2', manufacturer: '' },
        { path: 'COM3', manufacturer: 'Unknown' },
        { path: 'COM4', manufacturer: 'Bluetooth' },
      ],
      expectedKeptPaths: ['COM1', 'COM2', 'COM3'],
      expectedFilteredPaths: ['COM4'],
    },
    {
      name: 'filterPorts keeps all ports on win32 when no Bluetooth',
      platform: 'win32',
      input: [
        { path: 'COM1', manufacturer: 'Silicon Labs' },
        { path: 'COM2', manufacturer: 'FTDI' },
        { path: 'COM3', manufacturer: 'Prolific' },
      ],
      expectedKeptPaths: ['COM1', 'COM2', 'COM3'],
      expectedFilteredPaths: [],
    },

    // Edge cases - empty arrays
    {
      name: 'filterPorts returns empty array when given empty array (darwin)',
      platform: 'darwin',
      input: [],
      expectedKeptPaths: [],
      expectedFilteredPaths: [],
    },
    {
      name: 'filterPorts returns empty array when given empty array (linux)',
      platform: 'linux',
      input: [],
      expectedKeptPaths: [],
      expectedFilteredPaths: [],
    },
    {
      name: 'filterPorts returns empty array when given empty array (win32)',
      platform: 'win32',
      input: [],
      expectedKeptPaths: [],
      expectedFilteredPaths: [],
    },

    // Edge cases - all filtered
    {
      name: 'filterPorts returns empty array when all ports filtered (darwin)',
      platform: 'darwin',
      input: [
        { path: '/dev/tty.Bluetooth-1' },
        { path: '/dev/tty.debug-2' },
      ],
      expectedKeptPaths: [],
      expectedFilteredPaths: ['/dev/tty.Bluetooth-1', '/dev/tty.debug-2'],
    },
    {
      name: 'filterPorts returns empty array when all ports filtered (linux)',
      platform: 'linux',
      input: [
        { path: '/dev/ttyS0' },
        { path: '/dev/rfcomm0' },
      ],
      expectedKeptPaths: [],
      expectedFilteredPaths: ['/dev/ttyS0', '/dev/rfcomm0'],
    },
    {
      name: 'filterPorts returns empty array when all ports filtered (win32)',
      platform: 'win32',
      input: [
        { path: 'COM1', manufacturer: 'Bluetooth 1' },
        { path: 'COM2', manufacturer: 'Bluetooth 2' },
      ],
      expectedKeptPaths: [],
      expectedFilteredPaths: ['COM1', 'COM2'],
    },
  ];

  testCases.forEach((testCase) => {
    it(testCase.name, () => {
      setPlatform(testCase.platform);
      const result = manager.filterPorts(testCase.input);

      const resultPaths = result.map((p) => p.path);

      expect(resultPaths).toEqual(testCase.expectedKeptPaths);

      // Verify filtered paths are NOT in the result
      for (const filteredPath of testCase.expectedFilteredPaths) {
        expect(resultPaths).not.toContain(filteredPath);
      }
    });
  });

  describe('filterPorts handles unknown platform gracefully', () => {
    it('returns all ports unfiltered for unknown platform', () => {
      Object.defineProperty(process, 'platform', {
        value: 'freebsd',
        writable: true,
        enumerable: true,
        configurable: true,
      });

      const input: PortEntry[] = [
        { path: '/dev/cuaU0' },
        { path: '/dev/cuaU1' },
      ];

      const result = manager.filterPorts(input);
      expect(result).toEqual(input);
    });
  });

  describe('connect', () => {
    afterEach(() => {
      (SerialPort as unknown as { throwOnConstruct: boolean }).throwOnConstruct = false;
    });

    it('does not cache a failed synchronous SerialPort construction', async () => {
      (SerialPort as unknown as { throwOnConstruct: boolean }).throwOnConstruct = true;
      manager.setPort('/dev/ttyUSB0');

      const first = await manager.connect();
      expect(first).toBe(false);

      (SerialPort as unknown as { throwOnConstruct: boolean }).throwOnConstruct = false;
      const second = await manager.connect();
      expect(second).toBe(true);
    });

    it('rejects new connections while upload ownership is held', async () => {
      const ownership = manager.acquireUploadOwnership();
      expect(await manager.connect()).toBe(false);
      ownership.release();
    });
  });

  describe('external upload lock', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('reports uploadInProgress without blocking connect()', async () => {
      expect(manager.uploadInProgress).toBe(false);
      const release = manager.beginExternalUpload();
      expect(manager.uploadInProgress).toBe(true);
      manager.setPort('/dev/ttyUSB0');
      // The extension must still be able to reacquire the port itself.
      expect(await manager.connect()).toBe(true);
      release();
      expect(manager.uploadInProgress).toBe(false);
    });

    it('blocks acquireUploadOwnership while an external upload runs', () => {
      const release = manager.beginExternalUpload();
      expect(() => manager.acquireUploadOwnership()).toThrow(/already in progress/);
      release();
      manager.acquireUploadOwnership().release();
    });

    it('tracks overlapping locks independently and release is idempotent', () => {
      const a = manager.beginExternalUpload();
      const b = manager.beginExternalUpload();
      a();
      a();
      expect(manager.uploadInProgress).toBe(true);
      b();
      expect(manager.uploadInProgress).toBe(false);
    });

    it('expires a lock whose end event never arrives', () => {
      vi.useFakeTimers();
      manager.beginExternalUpload(1000);
      vi.advanceTimersByTime(999);
      expect(manager.uploadInProgress).toBe(true);
      vi.advanceTimersByTime(1);
      expect(manager.uploadInProgress).toBe(false);
    });
  });

  describe('hardReset', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('serializes overlapping resets so each gets a full EN-low pulse', async () => {
      vi.useFakeTimers();
      const calls: Array<{ dtr?: boolean; rts?: boolean }> = [];
      const fakePort = {
        set: vi.fn((opts: { dtr?: boolean; rts?: boolean }, cb: (err: Error | null) => void) => {
          calls.push(opts);
          cb(null);
        }),
      };
      (manager as unknown as { port: unknown }).port = fakePort;
      (manager as unknown as { _isConnected: boolean })._isConnected = true;

      const first = manager.hardReset();
      const second = manager.hardReset();

      await vi.advanceTimersByTimeAsync(250);
      // Second request must not assert RTS while the first pulse is active.
      expect(calls).toEqual([{ dtr: false, rts: true }]);

      await vi.advanceTimersByTimeAsync(250);
      expect(calls).toEqual([
        { dtr: false, rts: true },
        { dtr: false, rts: false },
        { dtr: false, rts: true },
      ]);

      await vi.advanceTimersByTimeAsync(499);
      expect(calls).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([first, second]);
      expect(calls).toHaveLength(4);
      expect(calls[3]).toEqual({ dtr: false, rts: false });
    });

    it('runs the next reset even if the previous one failed', async () => {
      (manager as unknown as { port: unknown }).port = null;
      await expect(manager.hardReset()).rejects.toThrow('Serial port not connected');

      vi.useFakeTimers();
      const fakePort = {
        set: vi.fn((_o: unknown, cb: (err: Error | null) => void) => cb(null)),
      };
      (manager as unknown as { port: unknown }).port = fakePort;
      (manager as unknown as { _isConnected: boolean })._isConnected = true;
      const p = manager.hardReset();
      await vi.advanceTimersByTimeAsync(500);
      await p;
      expect(fakePort.set).toHaveBeenCalledTimes(2);
    });
  });

  describe('writeBytes', () => {
    it('drains the port instance captured when the write started', async () => {
      const secondPort = { write: vi.fn(), drain: vi.fn() };
      const firstPort = {
        write: vi.fn((_data: Buffer, callback: (err?: Error | null) => void) => {
          (manager as unknown as { port: unknown }).port = secondPort;
          callback(null);
        }),
        drain: vi.fn((callback: (err?: Error | null) => void) => callback(null)),
      };
      (manager as unknown as { port: unknown }).port = firstPort;
      (manager as unknown as { _isConnected: boolean })._isConnected = true;

      await manager.writeBytes(Buffer.from([1, 2, 3]));

      expect(firstPort.write).toHaveBeenCalledOnce();
      expect(firstPort.drain).toHaveBeenCalledOnce();
      expect(secondPort.drain).not.toHaveBeenCalled();
    });
  });
});
