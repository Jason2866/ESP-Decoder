import { SerialPort } from 'serialport';
import * as vscode from 'vscode';

/** How long EN is held low during a hard reset (see hardReset()). */
const RESET_PULSE_MS = 500;

export interface SerialPortInfo {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  vendorId?: string;
  productId?: string;
  friendlyName?: string;
}

export interface DisconnectInfo {
  /** True when the user explicitly requested the disconnect (UI button / command). */
  userInitiated: boolean;
  /** True when the disconnect was triggered by releasePort() for an upload. */
  suspended: boolean;
}

export class SerialPortManager extends vscode.Disposable {
  private port: SerialPort | null = null;
  private _selectedPath: string | undefined;
  private _baudRate: number;
  private _isConnected = false;
  private _connectionIdentity: symbol | undefined;
  private readonly log: vscode.OutputChannel;
  private readonly ownsLog: boolean;

  // Connection gating to prevent race conditions
  private _connectPromise: Promise<boolean> | null = null;
  private _hardResetChain: Promise<void> = Promise.resolve();
  private _connectGeneration = 0; // Incremented on each connect attempt
  private _uploadOwner: symbol | null = null;
  /** Uploads run by other tools (pioarduino) — gate MCP actions only. */
  private readonly _externalUploads = new Set<symbol>();

  // Identity of the currently/last connected device — used to match the same
  // physical board when it re-enumerates (e.g. native USB-CDC after reset).
  private _connectedVendorId: string | undefined;
  private _connectedProductId: string | undefined;
  private _connectedSerialNumber: string | undefined;

  // Disconnect intent flags — read by listeners on the next 'connectionChange'
  // event to decide whether an unexpected close should trigger auto-reconnect.
  private _userInitiatedDisconnect = false;
  private _suppressErrorToasts = false;

  // Auto-reconnect polling state
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _reconnectDeadline = 0;
  // True from the moment startAutoReconnect() arms a reconnect window until
  // either a stable connection is established, the deadline elapses, or the
  // user/dispose explicitly cancels it. Used to:
  //   1. preserve the original deadline across multiple unstable reset cycles
  //      (the user may need to press the reset button several times);
  //   2. silently swallow benign read/close errors (ENXIO/EIO/...) that the OS
  //      reports while a native USB-CDC device is re-enumerating.
  private _isReconnecting = false;
  // Set after each successful (re)connect during a reconnect window. If the
  // port stays open for STABILITY_MS without closing, the reconnect window
  // ends. If the port closes first, the timer is cancelled and the existing
  // deadline continues to apply to the next attempt.
  private _stabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly STABILITY_MS = 1500;

  private readonly _onData = new vscode.EventEmitter<Buffer>();
  readonly onData = this._onData.event;

  private readonly _onError = new vscode.EventEmitter<Error>();
  readonly onError = this._onError.event;

  private readonly _onConnectionChange = new vscode.EventEmitter<boolean>();
  readonly onConnectionChange = this._onConnectionChange.event;

  private readonly _onDisconnect = new vscode.EventEmitter<DisconnectInfo>();
  /** Fired immediately after a transition to disconnected, with intent info. */
  readonly onDisconnect = this._onDisconnect.event;

  // State for temporary port release (e.g., during pioarduino upload)
  private _suspendedPath: string | undefined;
  private _suspendedBaudRate: number | undefined;

  // Optional raw-RX interceptor. When set, incoming bytes are delivered here
  // instead of the normal _onData consumers (used by Improv provisioning).
  private _rxInterceptor: ((data: Buffer) => void) | null = null;

  constructor(outputChannel?: vscode.OutputChannel) {
    super(() => this.dispose());
    this.ownsLog = !outputChannel;
    this.log = outputChannel || vscode.window.createOutputChannel('ESP Decoder');
    const config = vscode.workspace.getConfiguration('esp-decoder');
    this._baudRate = config.get<number>('defaultBaudRate', 115200);
  }

  get selectedPath(): string | undefined {
    return this._selectedPath;
  }

  get baudRate(): number {
    return this._baudRate;
  }

  get isConnected(): boolean {
    return this._isConnected;
  }

  /** Unique identity for the currently open serial connection. */
  get connectionIdentity(): symbol | undefined {
    return this._connectionIdentity;
  }

  /** True while any firmware upload (MCP or external, e.g. pioarduino) is running. */
  get uploadInProgress(): boolean {
    return this._uploadOwner !== null || this._externalUploads.size > 0;
  }

  /**
   * Mark an upload run by another tool (e.g. pioarduino). Unlike
   * {@link acquireUploadOwnership} this does not block {@link connect} — the
   * extension still reacquires the port itself — but it makes
   * {@link uploadInProgress} true so MCP tools refuse to touch the port.
   * Expires after `maxDurationMs` in case the end event never arrives.
   * Returns an idempotent release function.
   */
  beginExternalUpload(maxDurationMs = 15 * 60_000): () => void {
    const token = Symbol('external upload');
    this._externalUploads.add(token);
    const timer = setTimeout(() => this._externalUploads.delete(token), maxDurationMs);
    timer.unref?.();
    return () => {
      clearTimeout(timer);
      this._externalUploads.delete(token);
    };
  }

  /** Reserve the serial port across an upload and its recovery reconnect. */
  acquireUploadOwnership(): { token: symbol; release: () => void } {
    if (this._uploadOwner || this._externalUploads.size > 0) {
      throw new Error('An upload is already in progress');
    }
    if (this._connectPromise) {
      throw new Error('Cannot start an upload while a serial connection is in progress');
    }
    const owner = Symbol('serial upload');
    this._uploadOwner = owner;
    return {
      token: owner,
      release: () => {
        if (this._uploadOwner === owner) {
          this._uploadOwner = null;
        }
      },
    };
  }

  /**
   * Programmatically set the serial port path (used by external integrations,
   * e.g. pioarduino's "Monitor" task that hands the configured upload/monitor
   * port over to ESP Decoder so the user does not have to pick it again).
   */
  setPort(path: string): boolean {
    const trimmed = typeof path === 'string' ? path.trim() : '';
    if (!trimmed) {
      return false;
    }
    this._selectedPath = trimmed;
    return true;
  }

  /** Programmatically set the baud rate. Only positive integers are accepted. */
  setBaudRate(rate: number): boolean {
    if (!Number.isInteger(rate) || rate <= 0) {
      return false;
    }
    this._baudRate = rate;
    return true;
  }

  /** True while an auto-reconnect window is active. */
  get isReconnecting(): boolean {
    return this._isReconnecting;
  }

  public filterPorts<T extends { path: string; manufacturer?: string }>(
    ports: T[]
  ): T[] {
    if (process.platform === 'darwin') {
      return ports.filter((port) => !/\.(Bluetooth|debug)/i.test(port.path));
    } else if (process.platform === 'linux') {
      return ports.filter((port) => !/\/(ttyS\d+|rfcomm)/.test(port.path));
    } else if (process.platform === 'win32') {
      return ports.filter(
        (port) => !/bluetooth/i.test(port.manufacturer || '')
      );
    }
    return ports;
  }

  async listPorts(suppressToasts = false): Promise<SerialPortInfo[]> {
    try {
      const ports = await SerialPort.list();
      const mappedPorts = ports.map((p) => ({
        path: p.path,
        manufacturer: p.manufacturer,
        serialNumber: p.serialNumber,
        vendorId: p.vendorId,
        productId: p.productId,
        friendlyName: (p as unknown as Record<string, unknown>).friendlyName as string | undefined,
      }));
      return this.filterPorts(mappedPorts);
    } catch (err) {
      // Background callers (auto-reconnect poll, identity capture) pass
      // suppressToasts=true so a transient enumeration failure does not flood
      // the user with modal error messages mid-reset cycle.
      if (!suppressToasts) {
        vscode.window.showErrorMessage(
          `Failed to list serial ports: ${err instanceof Error ? err.message : err}`
        );
      } else {
        this.log.appendLine(
          `[ESP Decoder] listPorts failed (suppressed): ${err instanceof Error ? err.message : err}`
        );
      }
      return [];
    }
  }

  async selectPort(): Promise<string | undefined> {
    const ports = await this.listPorts();
    if (ports.length === 0) {
      vscode.window.showWarningMessage('No serial ports found.');
      return undefined;
    }

    const items = ports.map((p) => ({
      label: p.path,
      description: [p.manufacturer, p.serialNumber].filter(Boolean).join(' — '),
      detail: p.vendorId && p.productId ? `VID:${p.vendorId} PID:${p.productId}` : undefined,
      path: p.path,
    }));

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select serial port',
      title: 'ESP Decoder: Serial Port Selection',
    });

    if (picked) {
      this._selectedPath = picked.path;
    }
    return picked?.path;
  }

  async selectBaudRate(): Promise<number | undefined> {
    const rates = [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600];
    const CUSTOM_LABEL = 'Custom…';
    const items: { label: string; description?: string; custom?: boolean }[] =
      rates.map((r) => ({
        label: r.toString(),
        description: r === this._baudRate ? '(current)' : undefined,
      }));
    // If the current rate isn't one of the presets, mark it as current in the
    // custom entry so the user can see at a glance what's active.
    const currentIsCustom = !rates.includes(this._baudRate);
    items.push({
      label: CUSTOM_LABEL,
      description: currentIsCustom ? `(current: ${this._baudRate})` : 'Enter a custom baud rate',
      custom: true,
    });

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `Current: ${this._baudRate}`,
      title: 'ESP Decoder: Select Baud Rate',
    });

    if (!picked) {
      return undefined;
    }

    if (picked.custom) {
      const entered = await vscode.window.showInputBox({
        title: 'ESP Decoder: Custom Baud Rate',
        prompt: 'Enter a custom baud rate (positive integer, e.g. 250000)',
        value: this._baudRate.toString(),
        validateInput: (value) => {
          const trimmed = value.trim();
          if (!trimmed) {
            return 'Baud rate is required';
          }
          if (!/^\d+$/.test(trimmed)) {
            return 'Baud rate must be a positive integer';
          }
          const n = parseInt(trimmed, 10);
          if (!Number.isInteger(n) || n <= 0) {
            return 'Baud rate must be a positive integer';
          }
          return undefined;
        },
      });
      if (!entered) {
        return undefined;
      }
      const rate = parseInt(entered.trim(), 10);
      this._baudRate = rate;
      return rate;
    }

    this._baudRate = parseInt(picked.label, 10);
    return this._baudRate;
  }

  async connect(uploadToken?: symbol): Promise<boolean> {
    if (this._uploadOwner && this._uploadOwner !== uploadToken) {
      this.log.appendLine('[ESP Decoder] Connection rejected while firmware upload owns the serial port');
      return false;
    }
    // Gate connection initiation - if a connection is already in progress, wait for it.
    // The promise is created and stored BEFORE any await so concurrent callers joining
    // after this point will always find it and share the same attempt.
    if (this._connectPromise) {
      this.log.appendLine('[ESP Decoder] Connection already in progress, waiting for existing connection to complete');
      return this._connectPromise;
    }

    let resolveAttempt!: (value: boolean) => void;
    const connectionPromise = new Promise<boolean>((resolve) => {
      resolveAttempt = resolve;
    });
    this._connectPromise = connectionPromise;

    const finishAttempt = (result: boolean) => {
      // Only clear the shared promise if it still belongs to this attempt.
      if (this._connectPromise === connectionPromise) {
        this._connectPromise = null;
      }
      resolveAttempt(result);
    };

    // Run the actual connection logic; any concurrent caller that arrives
    // after the assignment above will simply await connectionPromise.
    void this.connectInternal(connectionPromise, finishAttempt).catch((err) => {
      this.log.appendLine(`[ESP Decoder] connectInternal rejected unexpectedly: ${err instanceof Error ? err.message : err}`);
      finishAttempt(false);
    });
    return connectionPromise;
  }

  private async connectInternal(
    connectionPromise: Promise<boolean>,
    finishAttempt: (result: boolean) => void,
  ): Promise<void> {
    this.log.appendLine(`[ESP Decoder] connect() called, isConnected: ${this._isConnected}, path: ${this._selectedPath}`);

    // Snapshot the generation at the start of this attempt so we can detect
    // if a newer attempt (or a user-initiated disconnect) has superseded us
    // across the awaits below.
    var startGeneration = this._connectGeneration;

    if (this._isConnected) {
      const disconnecting = this.disconnect();
      // disconnect() bumps the generation synchronously; absorb our own bump.
      startGeneration = this._connectGeneration;
      await disconnecting;
      if (this._connectGeneration !== startGeneration) {
        this.log.appendLine('[ESP Decoder] connectInternal: superseded after disconnect, aborting');
        finishAttempt(false);
        return;
      }
    }

    if (!this._selectedPath) {
      const selected = await this.selectPort();
      if (!selected) {
        this.log.appendLine('[ESP Decoder] No port selected, aborting connect');
        finishAttempt(false);
        return;
      }
      if (this._connectGeneration !== startGeneration) {
        this.log.appendLine('[ESP Decoder] connectInternal: superseded after selectPort, aborting');
        finishAttempt(false);
        return;
      }
    }

    // Clear any pending poll timer — we are taking control of the port now.
    // Note: we deliberately do NOT clear `_isReconnecting` here, because this
    // method is itself called from the reconnect poll, and we want the window
    // (and its deadline) to survive until either a stable connection forms or
    // the user cancels. cancelReconnect() handles full teardown when needed.
    this.clearReconnectTimer();

    // Increment generation for this connection attempt
    this._connectGeneration++;
    const attemptGeneration = this._connectGeneration;

    const abandonPortIfStale = (portInstance: SerialPort) => {
      // Don't clear this.port if it belongs to a newer attempt.
      if (this.port === portInstance) {
        this.port = null;
      }
      try {
        if (portInstance.isOpen) {
          portInstance.close(() => { /* abandoned attempt */ });
        }
      } catch {
        /* ignore close errors on invalidated ports */
      }
    };

    this.log.appendLine(`[ESP Decoder] Creating SerialPort instance for ${this._selectedPath} @ ${this._baudRate}`);
    try {
      this.port = new SerialPort(
        {
          path: this._selectedPath!,
          baudRate: this._baudRate,
          autoOpen: false,
          hupcl: false,
        },
      );
    } catch (err) {
      this.log.appendLine(`[ESP Decoder] Failed to create SerialPort: ${err instanceof Error ? err.message : err}`);
      if (!this._suppressErrorToasts) {
        vscode.window.showErrorMessage(
          `Failed to create serial port: ${err instanceof Error ? err.message : err}`
        );
      }
      this.port = null;
      finishAttempt(false);
      return;
    }

    const portInstance = this.port;

    portInstance.on('error', (err: Error) => {
      // Only process callbacks from the current port instance
      if (this.port !== portInstance) {
        this.log.appendLine('[ESP Decoder] Ignoring error callback from stale port instance');
        return;
      }
      if (this.shouldSuppressTransient(err)) {
        this.log.appendLine(`[ESP Decoder] suppressed transient error (auto-reconnect): ${err.message}`);
        return;
      }
      this._onError.fire(err);
    });

    portInstance.on('close', (disconnectError?: Error | null) => {
      // Only process callbacks from the current port instance
      if (this.port !== portInstance) {
        this.log.appendLine('[ESP Decoder] Ignoring close callback from stale port instance');
        return;
      }
      // Cancel any pending stability check — connection didn't last.
      this.clearStabilityTimer();
      if (disconnectError) {
        if (this.shouldSuppressTransient(disconnectError)) {
          this.log.appendLine(`[ESP Decoder] suppressed transient close error (auto-reconnect): ${disconnectError.message}`);
        } else {
          this._onError.fire(disconnectError);
        }
      }
      this._connectionIdentity = undefined;
      this.port = null;
      if (this._isConnected) {
        this._isConnected = false;
        const info: DisconnectInfo = {
          userInitiated: this._userInitiatedDisconnect,
          suspended: this._suspendedPath !== undefined,
        };
        // Reset the intent flag so the next close (e.g. unexpected USB drop)
        // is correctly classified as not user-initiated.
        this._userInitiatedDisconnect = false;
        this._onConnectionChange.fire(false);
        this._onDisconnect.fire(info);
      }
    });

    portInstance.open((err) => {
      if (this.port !== portInstance || this._connectGeneration !== attemptGeneration) {
        this.log.appendLine('[ESP Decoder] Ignoring open callback from stale connection attempt');
        abandonPortIfStale(portInstance);
        finishAttempt(false);
        return;
      }
      if (err) {
        // During an active reconnect window, treat open failures as part of
        // the polling cycle — don't toast, don't fire the error event.
        if (this._isReconnecting) {
          this.log.appendLine(`[ESP Decoder] auto-reconnect: open failed, will retry: ${err.message}`);
        } else if (!this._suppressErrorToasts) {
          vscode.window.showErrorMessage(
            `Failed to open ${this._selectedPath}: ${err.message}`
          );
        }
        this.port = null;
        finishAttempt(false);
        return;
      }
      const config = vscode.workspace.getConfiguration('esp-decoder');
      const dtr = config.get<boolean | null>('monitorDtr', null);
      const rts = config.get<boolean | null>('monitorRts', null);

      const continueConnection = () => {
        // Register the data listener only after the port is open and any
        // explicitly configured modem control lines have been applied.
        portInstance.on('data', (data: Buffer) => {
          if (this.port !== portInstance) {
            return;
          }
          // While an RX interceptor is installed (e.g. Improv provisioning),
          // raw bytes are routed to it and withheld from the normal monitor /
          // crash-capturer / MCP consumers.
          if (this._rxInterceptor) {
            this._rxInterceptor(data);
            return;
          }
          this._onData.fire(data);
        });
        // Capture device identity BEFORE firing connection-change / resolving,
        // so that an immediate reset still finds VID/PID/SN populated when
        // startAutoReconnect runs.
        void this.captureDeviceIdentity()
          .catch(() => { /* best effort — identity used only for reconnect matching */ })
          .then(() => {
            if (this.port !== portInstance || this._connectGeneration !== attemptGeneration) {
              this.log.appendLine('[ESP Decoder] Ignoring delayed callback from stale connection attempt');
              abandonPortIfStale(portInstance);
              finishAttempt(false);
              return;
            }
            this._isConnected = true;
            this._connectionIdentity = Symbol('serial connection');
            if (this._isReconnecting) {
              this.clearStabilityTimer();
              this._stabilityTimer = setTimeout(() => {
                this._stabilityTimer = null;
                if (this._isConnected) {
                  this._isReconnecting = false;
                  this._reconnectDeadline = 0;
                  this.log.appendLine('[ESP Decoder] auto-reconnect: connection stable');
                }
              }, SerialPortManager.STABILITY_MS);
            }
            this._onConnectionChange.fire(true);
            finishAttempt(true);
          });
      };

      if (typeof dtr !== 'boolean' || typeof rts !== 'boolean') {
        // Set both lines together so a partial configuration cannot change one
        // line while leaving the other at an unintended driver state.
        this.log.appendLine(
          '[ESP Decoder] Warning: monitorDtr and monitorRts must both be configured as true or false to set DTR/RTS; skipping line settings.'
        );
        continueConnection();
      } else {
        // If a driver does not support changing a line, keep the serial
        // connection usable and report the failure in the output channel.
        portInstance.set({ dtr, rts }, (setErr) => {
          if (setErr) {
            const requested = `DTR=${Number(dtr)} RTS=${Number(rts)}`;
            this.log.appendLine(`[ESP Decoder] Failed to set ${requested}: ${setErr.message}`);
            if (!this._suppressErrorToasts) {
              vscode.window.showWarningMessage(
                `ESP Decoder: Failed to set serial monitor ${requested}: ${setErr.message}. The connection remains open.`
              );
            }
          }
          continueConnection();
        });
      }
    });
  }

  private clearStabilityTimer(): void {
    if (this._stabilityTimer) {
      clearTimeout(this._stabilityTimer);
      this._stabilityTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  /**
   * True if a transient I/O error (ENXIO/EIO/etc.) should be swallowed instead
   * of surfaced to the user. Suppression applies whenever the auto-reconnect
   * setting is enabled, even for the very first error of a reset cycle —
   * before {@link startAutoReconnect} has been called — so the user never sees
   * a stray "ENXIO: no such device" toast for a reset they expect to recover.
   */
  private shouldSuppressTransient(err: Error): boolean {
    if (!isTransientReconnectError(err)) {
      return false;
    }
    if (this._isReconnecting) {
      return true;
    }
    return this.isAutoReconnectEnabled();
  }

  /** Read the current auto-reconnect setting from the workspace config. */
  private isAutoReconnectEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('esp-decoder')
      .get<boolean>('serialMonitor.autoReconnect', false);
  }

  /** Look up and cache VID/PID/serialNumber for the currently connected port. */
  private async captureDeviceIdentity(): Promise<void> {
    if (!this._selectedPath) {
      return;
    }
    try {
      // Background lookup — never raise toasts on enumeration failure.
      const ports = await this.listPorts(/* suppressToasts */ true);
      const match = ports.find((p) => p.path === this._selectedPath);
      if (match) {
        this._connectedVendorId = match.vendorId;
        this._connectedProductId = match.productId;
        this._connectedSerialNumber = match.serialNumber;
        this.log.appendLine(
          `[ESP Decoder] Connected device identity: VID=${match.vendorId ?? '?'} PID=${match.productId ?? '?'} SN=${match.serialNumber ?? '?'}`
        );
      }
    } catch {
      /* ignore — identity capture is best-effort */
    }
  }

  async disconnect(): Promise<void> {
    // Cancel any pending auto-reconnect — an explicit disconnect always wins.
    this.cancelReconnect();
    this._userInitiatedDisconnect = true;

    // Bump the generation so connectInternal detects it has been superseded.
    // Do NOT null _connectPromise here — concurrent connect() callers must
    // still be able to join or observe the in-flight attempt settling.
    this._connectGeneration++;

    return new Promise<void>((resolve, reject) => {
      if (!this.port || !this._isConnected) {
        this._isConnected = false;
        this._connectionIdentity = undefined;
        this._userInitiatedDisconnect = false;
        this._onConnectionChange.fire(false);
        this._onDisconnect.fire({ userInitiated: true, suspended: false });
        resolve();
        return;
      }

      const portInstance = this.port;
      portInstance.close((err) => {
        if (err) {
          // Reset the intent flag on failure so we don't lie about the next close.
          this._userInitiatedDisconnect = false;
          reject(err);
        } else {
          // The 'close' event handler will set _isConnected and fire the events
          resolve();
        }
      });
    });
  }

  /**
   * Perform a hard reset of the connected ESP chip by toggling the RTS line
   * (which is wired to the chip's EN/RESET pin on the standard auto-reset
   * circuit used by virtually every ESP dev-board).
   *
   * Mirrors esptool's `HardReset` strategy
   * (https://github.com/espressif/esptool/blob/af0787da2cccaf68080d8032cfaf4ce918c3037d/esptool/reset.py)
   * and is invoked by `esptool reset_chip("hard-reset")`:
   *   RTS = True  → EN low  (chip held in reset)
   *   sleep RESET_PULSE_MS (500 ms)
   *   RTS = False → EN high (chip released, boots normally)
   *
   * esptool uses 100 ms, but boards with a larger RC delay on EN (e.g. the
   * ESP32-P4-Function-EV-Board) need >200 ms of EN low before the chip
   * actually resets. Tested live on an ESP32-P4 EV-Board via CP2102N:
   * 100/200 ms → no reset, 250 ms and above → reliable reset.
   *
   * DTR is explicitly held LOW (false) the whole time so the two-transistor
   * auto-reset circuit only pulls EN — pulling DTR high (the node-serialport
   * default for unspecified flags is `dtr: true`) would assert IO0 LOW and
   * drop the chip into the ROM bootloader instead of doing a normal boot.
   *
   * Note: on chips that talk via native USB-CDC (ESP32-S2/S3/C3/P4 when no
   * USB-UART bridge is involved) the reset may not work. The port disappears when 
   * the chip resets, and ESP-Decoder tries to auto-reconnect to the same port before the reset.
   */
  hardReset(): Promise<void> {
    // Serialize: overlapping requests (Reset button + MCP hard_reset, or
    // repeated clicks) would otherwise interleave their RTS toggles and cut
    // each other's EN-low pulse short. Each request runs only after the
    // previous one has fully released EN.
    const run = this._hardResetChain.then(() => this._hardResetOnce());
    this._hardResetChain = run.catch(() => undefined);
    return run;
  }

  private async _hardResetOnce(): Promise<void> {
    if (!this.port || !this._isConnected) {
      throw new Error('Serial port not connected');
    }
    const port = this.port;
    // Always pass BOTH dtr and rts: node-serialport's set() resets every
    // unspecified flag to its default (dtr: true, rts: true). Letting dtr
    // default to true would assert IO0 LOW via the auto-reset circuit and
    // send the chip into download mode instead of resetting it.
    const setSignals = (dtr: boolean, rts: boolean): Promise<void> =>
      new Promise((resolve, reject) => {
        port.set({ dtr, rts }, (err) => (err ? reject(err) : resolve()));
      });
    this.log.appendLine('[ESP Decoder] hard-reset: RTS=1 DTR=0 (EN low, IO0 high)');
    await setSignals(false, true);
    await new Promise<void>((r) => setTimeout(r, RESET_PULSE_MS));
    this.log.appendLine('[ESP Decoder] hard-reset: RTS=0 DTR=0 (EN high, IO0 high)');
    await setSignals(false, false);
  }

  async sendData(data: string): Promise<void> {
    if (!this.port || !this._isConnected) {
      throw new Error('Serial port not connected');
    }
    // Use latin1 encoding so every character is transmitted as its 8-bit
    // code-point value. The default UTF-8 encoding expands chars > 0x7F into
    // two-byte sequences, causing high-ASCII bytes to arrive garbled on the device.
    return new Promise((resolve, reject) => {
      this.port!.write(Buffer.from(data, 'latin1'), (err) => {
        if (err) {
          reject(err);
        } else {
          this.port!.drain((drainErr) => {
            if (drainErr) {
              reject(drainErr);
            } else {
              resolve();
            }
          });
        }
      });
    });
  }

  /**
   * Write raw bytes to the port. Unlike {@link sendData} (which takes text),
   * this transmits a Buffer verbatim — used for binary protocols such as the
   * Improv-WiFi framing.
   */
  async writeBytes(data: Buffer): Promise<void> {
    if (!this.port || !this._isConnected) {
      throw new Error('Serial port not connected');
    }
    const port = this.port;
    return new Promise((resolve, reject) => {
      port.write(data, (err) => {
        if (err) {
          reject(err);
        } else {
          port.drain((drainErr) => (drainErr ? reject(drainErr) : resolve()));
        }
      });
    });
  }

  /**
   * Install (or clear with `null`) a raw-RX interceptor. While set, incoming
   * serial bytes are delivered to `fn` and withheld from the normal monitor,
   * crash-capturer and MCP consumers. Always clear it in a `finally`.
   */
  setRxInterceptor(fn: ((data: Buffer) => void) | null): void {
    this._rxInterceptor = fn;
  }

  /**
   * Temporarily release the serial port so another extension (e.g. pioarduino)
   * can use it for flashing. The current connection state is saved so that
   * {@link reacquirePort} can restore it afterwards.
   */
  async releasePort(): Promise<void> {
    if (!this._isConnected) {
      this._suspendedPath = undefined;
      this._suspendedBaudRate = undefined;
      return;
    }
    this._suspendedPath = this._selectedPath;
    this._suspendedBaudRate = this._baudRate;
    // Clear any pending connection before disconnecting
    this._connectPromise = null;
    this._connectGeneration++;
    await this.disconnect();
  }

  /**
   * Re-open the serial port that was previously released via
   * {@link releasePort}. No-op if there was no suspended connection.
   */
  async reacquirePort(uploadToken?: symbol): Promise<void> {
    if (!this._suspendedPath) {
      return;
    }
    if (this._isConnected) {
      this._suspendedPath = undefined;
      this._suspendedBaudRate = undefined;
      return;
    }
    this._selectedPath = this._suspendedPath;
    this._baudRate = this._suspendedBaudRate ?? this._baudRate;
    // Only clear suspended state after a successful connect so that
    // callers (e.g. reacquireWithRetry) can retry on failure.
    const connected = await this.connect(uploadToken);
    if (!connected) {
      throw new Error(`Failed to reopen serial port ${this._selectedPath}`);
    }
    this._suspendedPath = undefined;
    this._suspendedBaudRate = undefined;
  }

  /**
   * Begin polling for the previously connected device to reappear, then
   * reconnect to it. The poll only matches a port whose VID/PID/serialNumber
   * exactly equal the values captured at the most recent successful connect,
   * so a different device plugged in afterwards is never auto-attached.
   *
   * Safe to call repeatedly — only one polling loop runs at a time.
   * Cancelled automatically by {@link connect}, {@link disconnect}, and
   * {@link dispose}.
   *
   * @param timeoutMs Total wall-clock budget for polling.
   * @param pollIntervalMs Delay between port-list polls.
   */
  startAutoReconnect(timeoutMs: number, pollIntervalMs = 500): void {
    if (this._isConnected && !this._stabilityTimer) {
      // Already stably connected — nothing to do.
      return;
    }
    if (!this._connectedVendorId && !this._connectedProductId && !this._connectedSerialNumber) {
      this.log.appendLine('[ESP Decoder] auto-reconnect skipped: no device identity captured');
      this._isReconnecting = false;
      return;
    }
    // Continue the existing window if one is already in progress; otherwise
    // arm a fresh window with the supplied timeout.
    const continuingExisting = this._isReconnecting && Date.now() < this._reconnectDeadline;
    if (!continuingExisting) {
      this._reconnectDeadline = Date.now() + timeoutMs;
      this._isReconnecting = true;
      this.log.appendLine(
        `[ESP Decoder] auto-reconnect armed: VID=${this._connectedVendorId ?? '?'} PID=${this._connectedProductId ?? '?'} SN=${this._connectedSerialNumber ?? '?'} timeout=${timeoutMs}ms`
      );
    }
    if (this._reconnectTimer) {
      // A poll is already scheduled — don't stack timers.
      return;
    }

    const targetVid = this._connectedVendorId;
    const targetPid = this._connectedProductId;
    const targetSn = this._connectedSerialNumber;
    const previousPath = this._selectedPath;

    const poll = async (): Promise<void> => {
      this._reconnectTimer = null;
      if (this._isConnected) {
        return;
      }
      if (!this._isReconnecting) {
        // Cancelled externally.
        return;
      }
      if (Date.now() > this._reconnectDeadline) {
        this.log.appendLine('[ESP Decoder] auto-reconnect: timed out waiting for device');
        this._isReconnecting = false;
        this._reconnectDeadline = 0;
        // Surface the failure so the user knows reconnection gave up rather
        // than silently never coming back.
        vscode.window.showWarningMessage(
          `ESP Decoder: auto-reconnect timed out — device with VID=${targetVid ?? '?'} PID=${targetPid ?? '?'} did not reappear.`
        );
        return;
      }
      let ports: SerialPortInfo[] = [];
      try {
        ports = await this.listPorts(/* suppressToasts */ true);
      } catch {
        ports = [];
      }
      // Re-check the reconnect guard after the await: cancelReconnect() or
      // disconnect() may have run while we were enumerating ports, in which
      // case we must not mutate _selectedPath / _suppressErrorToasts or call
      // connect() — that would silently undo the user's cancel.
      if (!this._isReconnecting || this._isConnected) {
        return;
      }
      const match = ports.find((p) =>
        portIdentityMatches(p, targetVid, targetPid, targetSn)
      );
      if (match) {
        this.log.appendLine(
          `[ESP Decoder] auto-reconnect: matched device at ${match.path} (was ${previousPath ?? '?'})`
        );
        this._selectedPath = match.path;
        this._suppressErrorToasts = true;
        try {
          const ok = await this.connect();
          if (!ok && this._isReconnecting) {
            // Open failed (device may still be re-enumerating) — try again.
            this._reconnectTimer = setTimeout(() => { void poll(); }, pollIntervalMs);
          }
        } finally {
          this._suppressErrorToasts = false;
        }
        return;
      }
      if (this._isReconnecting) {
        this._reconnectTimer = setTimeout(() => { void poll(); }, pollIntervalMs);
      }
    };

    // First poll runs after a short delay to give the OS time to enumerate.
    this._reconnectTimer = setTimeout(() => { void poll(); }, pollIntervalMs);
  }

  /**
   * Fully cancel the auto-reconnect window: stop polling, drop the deadline,
   * and clear any pending stability check. Called by user-initiated disconnect
   * and by dispose(). The reconnect poll itself uses {@link clearReconnectTimer}
   * (which preserves `_isReconnecting`) so a successful open inside the poll
   * does not abort the surrounding reconnect window.
   */
  cancelReconnect(): void {
    this.clearReconnectTimer();
    this.clearStabilityTimer();
    this._reconnectDeadline = 0;
    this._isReconnecting = false;
  }

  dispose(): void {
    this.cancelReconnect();
    this._connectionIdentity = undefined;
    this._connectPromise = null;
    this._connectGeneration++;
    if (this.port && this._isConnected) {
      this.port.close();
    }
    this._onData.dispose();
    this._onError.dispose();
    this._onConnectionChange.dispose();
    this._onDisconnect.dispose();
    if (this.ownsLog) {
      this.log.dispose();
    }
  }
}

/**
 * Recognises errors that the OS commonly emits while a USB-CDC device is
 * re-enumerating (boot/reset of ESP32-S2/S3/C3, ESP32-P4, etc.) or while the
 * user is hunting for the right CDC/JTAG port by repeatedly pressing reset.
 * These are not actionable for the user during an active reconnect window;
 * they're swallowed so the monitor stays quiet until either a stable
 * connection forms or the reconnect deadline expires.
 */
export function isTransientReconnectError(err: Error): boolean {
  const msg = err.message.toLowerCase();
  // POSIX: ENXIO (no such device), EIO (input/output error), ENOENT,
  // EBADF (bad file descriptor), ENODEV (no such device), EAGAIN.
  // macOS: "device not configured".
  // Windows: "operation aborted", "the device does not recognize the command",
  // "the i/o operation has been aborted", "cannot find the file specified".
  //
  // NOTE: "access denied" is intentionally NOT suppressed. On Windows it
  // typically means another process is holding the port (bootloader tool,
  // Zadig, another serial monitor) — that is actionable for the user, and
  // silently swallowing it during a reconnect window would hide the real
  // reason reconnection never succeeds.
  return /\b(enxio|eio|enoent|ebadf|enodev|eagain|eacces)\b/.test(msg)
    || msg.includes('no such device')
    || msg.includes('device not configured')
    || msg.includes('operation aborted')
    || msg.includes('i/o operation has been aborted')
    || msg.includes('does not recognize the command')
    || msg.includes('cannot find the file specified')
    || msg.includes('device disconnected');
}

/**
 * Returns true when `port` has the same VID, PID, and serialNumber as the
 * given target identity. At least one of the three target fields must be
 * defined, and every defined target field must match exactly. This avoids
 * matching a different device that happens to enumerate at the same path.
 */
function portIdentityMatches(
  port: SerialPortInfo,
  vendorId: string | undefined,
  productId: string | undefined,
  serialNumber: string | undefined
): boolean {
  const targets: Array<[string | undefined, string | undefined]> = [
    [vendorId, port.vendorId],
    [productId, port.productId],
    [serialNumber, port.serialNumber],
  ];
  let anyDefined = false;
  for (const [target, actual] of targets) {
    if (target === undefined) {
      continue;
    }
    anyDefined = true;
    if (actual === undefined) {
      return false;
    }
    if (target.toLowerCase() !== actual.toLowerCase()) {
      return false;
    }
  }
  return anyDefined;
}
