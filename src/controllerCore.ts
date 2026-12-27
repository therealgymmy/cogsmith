/**
 * Zwift Ride controller state machine, transport-agnostic (BLE + mock).
 * Connect -> subscribe measurement+response -> write RideOn -> events.
 * Some riders report Ride V2 buttons going silent outside Zwift;
 * verified firmware 1.3.0 here kept working many days with no daily
 * unlock. Surface actual silence as needsUnlock instead of failing
 * silently — never claim a daily lock as fact.
 *
 * Shift buttons (ground truth Dec 21, 2026, telemetry + the rider's
 * garage diagnostic): small-lever presses register ONLY the big-lever
 * SHIFT_UP bit; SHIFT_DOWN never arrives for them and no chord frame
 * has ever been seen (165 button events, pressedCount always 1). The
 * earlier sequential-chord hypothesis and its 75ms SHIFT_UP hold are
 * dead — removed, it only added latency. Same-event up+down still
 * resolves down-wins (harmless, never observed). Working down-shift
 * path: small levers decode as Z (left) / ONOFF_L (right), mapped in zwift.ts. Every button
 * event telemeters the raw map as hex (the numeric map exceeded the
 * telemetry prop cap and was silently dropped — that blinded us).
 */
import {
  ButtonEdgeDetector,
  decodeKeyPadStatus,
  encodeKeyPadStatus,
  encodeRideOn,
  isRideOn,
  type ButtonName,
  type ControllerEvent,
  type ShiftAction,
  unknownPressedMask,
} from './zwift';
import type { CoreEventSink, FoundDevice } from './trainerCore';
import { gearingPreset, type GearingPreset } from './logic/gearing';
import {
  resolveButtonAction, shiftActionFor, type ButtonOverrides,
} from './logic/buttonMapping';
import { classifyError } from './telemetry';
import { buttonsMayBeLocked, lockStatus } from './logic/firmwareLock';

export interface ControllerTransport {
  scan(
    onDevice: (device: FoundDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void>;
  stopScan(): void;
  connect(id: string): Promise<void>;
  disconnect(): Promise<void>;
  subscribeMeasurement(cb: (bytes: Uint8Array) => void): Promise<() => void>;
  subscribeResponse(cb: (bytes: Uint8Array) => void): Promise<() => void>;
  writeControl(bytes: Uint8Array): Promise<void>;
  onDisconnect(cb: () => void): () => void;
  /** Firmware revision string if BLE exposes it (DIS 0x180A/0x2A26). */
  readFirmwareVersion?(): Promise<string | null>;
  /** Battery % if BLE exposes it (Battery Service 0x180F/0x2A19). */
  readBatteryLevel?(): Promise<number | null>;
  subscribeBatteryLevel?(cb: (level: number) => void): Promise<() => void>;
}

export type ControllerState = 'idle' | 'scanning' | 'connecting' | 'connected' | 'error';

export interface ControllerSnapshot {
  state: ControllerState;
  deviceName: string | null;
  handshakeOk: boolean;
  lastButton: ButtonName | null;
  /** Raw inverse button bitmap of the last event (diagnostic). */
  lastButtonMap: number | null;
  pressed: ButtonName[];
  /** Buttons whose bit has been seen pressed since connect (diagnostic). */
  seenButtons: ButtonName[];
  /** Newly-pressed buttons in the last event, before chord suppression. */
  lastFreshButtons: ButtonName[];
  analog: Record<number, number>;
  eventCount: number;
  /** Connected but buttons silent/stopped — may need Zwift pairing. */
  needsUnlockHint: boolean;
  /** Controller firmware revision, null when BLE does not expose it. */
  firmwareVersion: string | null;
  /** Battery % (0-100), null when BLE does not expose 0x180F. */
  batteryLevel: number | null;
  lastError: string | null;
}

const SHIFT_PAIRS: Array<{ up: ButtonName; down: ButtonName }> = [
  { up: 'SHIFT_UP_L', down: 'SHIFT_DOWN_L' },
  { up: 'SHIFT_UP_R', down: 'SHIFT_DOWN_R' },
];

export class ControllerCore {
  private transport: ControllerTransport;
  private onEvent: CoreEventSink;
  private scanFound = new Set<string>();
  private scanActive = false;
  private prevPressedKey = '';
  private listeners = new Set<(snap: ControllerSnapshot) => void>();
  private actionListeners = new Set<(action: ShiftAction, button: ButtonName) => void>();
  private edges = new ButtonEdgeDetector();
  private unsubscribers: Array<() => void> = [];
  private unlockTimers: Array<ReturnType<typeof setTimeout>> = [];
  private connectedAtMs = 0;
  /** BLE link is live (subscriptions active), independent of UI state. */
  private linkActive = false;
  private lastEventAtMs: number | null = null;
  private snapshot: ControllerSnapshot = {
    state: 'idle',
    deviceName: null,
    handshakeOk: false,
    lastButton: null,
    lastButtonMap: null,
    pressed: [],
    seenButtons: [],
    lastFreshButtons: [],
    analog: {},
    eventCount: 0,
    needsUnlockHint: false,
    firmwareVersion: null,
    batteryLevel: null,
    lastError: null,
  };

  constructor(
    transport: ControllerTransport,
    onEvent: CoreEventSink = () => {},
  ) {
    this.transport = transport;
    this.onEvent = onEvent;
  }

  /** Clear the seen-button checklist (settings diagnostic). */
  resetButtonDiagnostics(): void {
    this.emit({ seenButtons: [], lastButton: null, lastButtonMap: null, lastFreshButtons: [] });
  }

  private gearing: GearingPreset = gearingPreset(undefined);
  private buttonOverrides: ButtonOverrides = {};

  /** Gearing + user remap drive button actions (1x left = rear). */
  setButtonMapping(gearingId: string, overrides: ButtonOverrides): void {
    this.gearing = gearingPreset(gearingId);
    this.buttonOverrides = overrides;
  }

  private emitButtonAction(button: ButtonName): void {
    const action = shiftActionFor(
      resolveButtonAction(button, this.gearing, this.buttonOverrides),
    );
    if (action.type === 'none') return;
    for (const cb of this.actionListeners) cb(action, button);
  }

  getSnapshot(): ControllerSnapshot {
    return this.snapshot;
  }
  subscribe(cb: (snap: ControllerSnapshot) => void): () => void {
    this.listeners.add(cb);
    cb(this.snapshot);
    return () => this.listeners.delete(cb);
  }
  onAction(cb: (action: ShiftAction, button: ButtonName) => void): () => void {
    this.actionListeners.add(cb);
    return () => this.actionListeners.delete(cb);
  }
  private emit(patch: Partial<ControllerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const cb of this.listeners) cb(this.snapshot);
  }

  async startScan(
    onDevice: (device: FoundDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void> {
    // Never clobber a live connection: a rescan race used to flip
    // connected -> scanning -> idle while buttons kept working and
    // Settings showed "Not found" with no firmware (Dec 26, 2026).
    if (this.linkActive || this.snapshot.state === 'connected' || this.snapshot.state === 'connecting') return;
    this.emit({ state: 'scanning', lastError: null });
    this.scanFound.clear();
    this.scanActive = true;
    this.onEvent({ type: 'ble.scan', action: 'controller', outcome: 'started' });
    let errorReported = false;
    const reportScanError = (err: unknown) => {
      // Late callbacks after stopScan/connect must not clobber state.
      if (errorReported || !this.scanActive) return;
      errorReported = true;
      this.scanActive = false;
      const error = err instanceof Error ? err : new Error(String(err));
      this.onEvent({
        type: 'ble.scan', action: 'controller', outcome: 'error', severity: 'error',
        props: { errorCode: classifyError(error.message) },
      });
      this.emit({ state: 'error', lastError: error.message });
      onError?.(error);
    };
    try {
      await this.transport.scan(
        (device) => {
          if (!this.scanActive) return;
          this.scanFound.add(device.id);
          onDevice(device);
        },
        reportScanError,
      );
    } catch (err) {
      reportScanError(err);
      throw err;
    }
  }
  stopScan(): void {
    this.scanActive = false;
    this.transport.stopScan();
    if (this.snapshot.state === 'scanning') {
      this.onEvent({
        type: 'ble.scan_result', action: 'controller',
        props: { foundCount: this.scanFound.size },
      });
      this.emit({ state: 'idle' });
    }
  }

  async connect(device: FoundDevice): Promise<void> {
    this.stopScan();
    this.emit({
      state: 'connecting', deviceName: device.name, lastError: null, handshakeOk: false,
      eventCount: 0, needsUnlockHint: false, firmwareVersion: null, batteryLevel: null,
      seenButtons: [], lastButton: null, lastButtonMap: null,
      lastFreshButtons: [], pressed: [],
    });
    const startedAt = Date.now();
    try {
      await this.transport.connect(device.id);
      this.linkActive = true;
      this.unsubscribers.push(
        await this.transport.subscribeMeasurement((bytes) => this.handleMeasurement(bytes)),
      );
      this.unsubscribers.push(
        await this.transport.subscribeResponse((bytes) => {
          if (isRideOn(bytes) && !this.snapshot.handshakeOk) {
            this.emit({ handshakeOk: true, ...(this.linkActive ? { state: 'connected' as const } : {}) });
            this.onEvent({ type: 'controller.handshake', outcome: 'rideon' });
          }
        }),
      );
      this.unsubscribers.push(this.transport.onDisconnect(() => this.handleDisconnect()));
      await this.transport.writeControl(encodeRideOn());
      this.edges.reset();
      this.emit({ state: 'connected' });
      this.onEvent({
        type: 'ble.connect', action: 'controller', outcome: 'connected',
        durationMs: Date.now() - startedAt,
      });
      this.connectedAtMs = Date.now();
      this.lastEventAtMs = null;
      // Firmware read is best-effort; never blocks the connection.
      void this.transport.readFirmwareVersion?.()
        .then((fw) => {
          if (fw && this.linkActive) {
            this.emit({ firmwareVersion: fw });
            this.onEvent({
              type: 'controller.firmware',
              props: { lockStatus: lockStatus(fw) },
            });
          }
        })
        .catch(() => undefined);
      // Battery (0x180F) best-effort: read once, then notifications.
      void this.transport.readBatteryLevel?.()
        .then((level) => {
          if (!this.linkActive) return;
          if (level != null) this.emit({ batteryLevel: level });
          this.onEvent({
            type: 'controller.battery',
            props: { exposed: level != null, level: level ?? -1 },
          });
        })
        .catch(() => undefined);
      void this.transport.subscribeBatteryLevel?.((level) => {
        if (!this.linkActive) return;
        this.emit({ batteryLevel: level });
        this.onEvent({
          type: 'controller.battery', action: 'notify',
          props: { exposed: true, level },
        });
      }).then((unsub) => { if (unsub) this.unsubscribers.push(unsub); })
        .catch(() => undefined);
      // Silence checks: no events at 20s, or events only in the
      // first ~2.5min then stopped (fw1.3+ lock shape). Guidance
      // only — never a claim the lock is definitely the cause.
      for (const delayMs of [20_000, 90_000, 150_000, 215_000]) {
        const timer = setTimeout(() => {
          if (this.snapshot.state !== 'connected' || this.snapshot.needsUnlockHint) return;
          if (buttonsMayBeLocked({
            connectedAtMs: this.connectedAtMs,
            lastEventAtMs: this.lastEventAtMs,
            eventCount: this.snapshot.eventCount,
            nowMs: Date.now(),
          })) {
            this.emit({ needsUnlockHint: true });
            this.onEvent({
              type: 'controller.unlock_hint', severity: 'warn',
              props: {
                silentMs: delayMs,
                eventCount: this.snapshot.eventCount,
                lockStatus: lockStatus(this.snapshot.firmwareVersion),
              },
            });
          }
        }, delayMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.unlockTimers.push(timer);
      }
    } catch (err) {
      this.onEvent({
        type: 'ble.connect', action: 'controller', outcome: 'error', severity: 'error',
        durationMs: Date.now() - startedAt,
        props: { errorCode: classifyError(errorMessage(err)) },
      });
      this.emit({ state: 'error', lastError: errorMessage(err) });
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.linkActive = false;
    if (this.snapshot.state !== 'idle') {
      this.onEvent({
        type: 'ble.disconnect', action: 'controller', outcome: 'app',
        props: { fromState: this.snapshot.state, eventCount: this.snapshot.eventCount },
      });
    }
    for (const t of this.unlockTimers) clearTimeout(t);
    this.unlockTimers = [];
    for (const unsub of this.unsubscribers) {
      try { unsub(); } catch { /* ignore */ }
    }
    this.unsubscribers = [];
    try { await this.transport.disconnect(); } catch { /* already gone */ }
    this.emit({ state: 'idle', deviceName: null, handshakeOk: false, pressed: [], needsUnlockHint: false, firmwareVersion: null, batteryLevel: null });
  }

  private handleDisconnect(): void {
    this.linkActive = false;
    this.onEvent({
      type: 'ble.disconnect', action: 'controller', outcome: 'remote',
      severity: 'warn',
      props: { fromState: this.snapshot.state, eventCount: this.snapshot.eventCount },
    });
    for (const t of this.unlockTimers) clearTimeout(t);
    this.unlockTimers = [];
    this.emit({
      state: 'idle', deviceName: null, handshakeOk: false, pressed: [],
      firmwareVersion: null, batteryLevel: null, needsUnlockHint: false,
      lastError: 'Controller disconnected',
    });
  }

  private handleMeasurement(bytes: Uint8Array): void {
    const event: ControllerEvent | null = decodeKeyPadStatus(bytes);
    if (!event) return;
    this.lastEventAtMs = Date.now();
    const freshAll = this.edges.update(event);
    const pressedSet = new Set(event.pressed);
    const seenButtons = [...this.snapshot.seenButtons];
    for (const button of event.pressed) {
      if (!seenButtons.includes(button)) seenButtons.push(button);
    }

    // Same-event up+down (never observed on the reference controller):
    // down wins, up is suppressed. Everything else emits immediately
    // — no chord hold; telemetry proved small-lever presses arrive as
    // SHIFT_UP alone, so holding it only added 75ms of latency.
    let suppressedCount = 0;
    const emitNow: ButtonName[] = [];
    for (const button of freshAll) {
      const pair = SHIFT_PAIRS.find((p) => p.up === button);
      if (pair && pressedSet.has(pair.down)) {
        suppressedCount += 1;
      } else {
        emitNow.push(button);
      }
    }

    // Raw bits are the diagnostic signal for shift bugs. Emit on fresh
    // presses and pressed-set changes only, so an analog stream cannot
    // spam the queue. Button names/bits are safe telemetry; no device
    // ids/names, no heart rate, ever. Map goes as hex string: the
    // numeric uint32 exceeded sanitizeProps' 1e9 cap and was dropped.
    const pressedKey = [...event.pressed].sort().join(',');
    if (freshAll.length > 0 || pressedKey !== this.prevPressedKey) {
      this.onEvent({
        type: 'controller.button',
        action: (emitNow[0] ?? freshAll[freshAll.length - 1] ?? 'release').toLowerCase(),
        props: {
          buttonMapHex: (event.buttonMap >>> 0).toString(16).padStart(8, '0'),
          unknownMaskHex: unknownPressedMask(event.buttonMap).toString(16),
          analogL: event.analog[0] ?? 0,
          analogR: event.analog[1] ?? 0,
          pressedCount: event.pressed.length,
          freshCount: freshAll.length,
          emittedCount: emitNow.length,
          suppressedCount,
          chord: suppressedCount > 0,
          shiftUpL: pressedSet.has('SHIFT_UP_L'),
          shiftDownL: pressedSet.has('SHIFT_DOWN_L'),
          shiftUpR: pressedSet.has('SHIFT_UP_R'),
          shiftDownR: pressedSet.has('SHIFT_DOWN_R'),
          freshShiftUpL: freshAll.includes('SHIFT_UP_L'),
          freshShiftDownL: freshAll.includes('SHIFT_DOWN_L'),
          freshShiftUpR: freshAll.includes('SHIFT_UP_R'),
          freshShiftDownR: freshAll.includes('SHIFT_DOWN_R'),
          eventCount: this.snapshot.eventCount + 1,
        },
      });
    }
    this.prevPressedKey = pressedKey;
    this.emit({
      // A live button frame is proof of connection, whatever a scan
      // race did to the UI state.
      ...(this.linkActive && this.snapshot.state !== 'connected'
        ? { state: 'connected' as const }
        : {}),
      pressed: event.pressed,
      seenButtons,
      lastFreshButtons: freshAll,
      analog: event.analog,
      eventCount: this.snapshot.eventCount + 1,
      needsUnlockHint: false,
      lastButton: freshAll[freshAll.length - 1] ?? this.snapshot.lastButton,
      lastButtonMap: event.buttonMap,
    });
    for (const button of emitNow) this.emitButtonAction(button);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Mock Zwift Ride left controller for tests + simulator autodemo. */
export class MockControllerTransport implements ControllerTransport {
  readonly writes: Uint8Array[] = [];
  private measurementCb: ((bytes: Uint8Array) => void) | null = null;
  private responseCb: ((bytes: Uint8Array) => void) | null = null;
  private disconnectCb: (() => void) | null = null;

  async scan(
    onDevice: (device: FoundDevice) => void,
    _onError?: (error: Error) => void,
  ): Promise<void> {
    onDevice({ id: 'mock-zwift-left', name: 'Zwift SF2 (mock left)', rssi: -48 });
  }
  stopScan(): void {}
  async connect(_id: string): Promise<void> {}
  async disconnect(): Promise<void> {}
  async readFirmwareVersion(): Promise<string | null> {
    return (process.env.EXPO_PUBLIC_MOCK_FIRMWARE ?? '') || null;
  }
  async readBatteryLevel(): Promise<number | null> {
    const raw = process.env.EXPO_PUBLIC_MOCK_BATTERY ?? '';
    if (raw == null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : null;
  }
  async subscribeMeasurement(cb: (bytes: Uint8Array) => void): Promise<() => void> {
    this.measurementCb = cb;
    return () => { this.measurementCb = null; };
  }
  async subscribeResponse(cb: (bytes: Uint8Array) => void): Promise<() => void> {
    this.responseCb = cb;
    return () => { this.responseCb = null; };
  }
  async writeControl(bytes: Uint8Array): Promise<void> {
    this.writes.push(new Uint8Array(bytes));
    if (isRideOn(bytes)) {
      setTimeout(() => this.responseCb?.(encodeRideOn()), 0);
      // Idle frame so eventCount/unlock logic sees a live controller.
      setTimeout(() => this.measurementCb?.(encodeKeyPadStatus([])), 10);
    }
  }
  onDisconnect(cb: () => void): () => void {
    this.disconnectCb = cb;
    return () => { this.disconnectCb = null; };
  }
  /** Test/demo hook: press then release a button. */
  simulatePress(button: ButtonName): void {
    this.measurementCb?.(encodeKeyPadStatus([button]));
    setTimeout(() => this.measurementCb?.(encodeKeyPadStatus([])), 30);
  }
  /** Test hook: press a chord (multiple buttons in one event), then release. */
  simulateButtons(buttons: ButtonName[]): void {
    this.measurementCb?.(encodeKeyPadStatus(buttons));
    setTimeout(() => this.measurementCb?.(encodeKeyPadStatus([])), 30);
  }
  simulateDisconnect(): void {
    this.disconnectCb?.();
  }
  /** Test hook: feed a hand-built raw 0x23 frame, exactly as BLE would. */
  simulateRawFrame(bytes: Uint8Array): void {
    this.measurementCb?.(bytes);
  }
}
