/**
 * Trainer control state machine, transport-agnostic.
 *
 * The BLE layer (trainer.ts, react-native-ble-plx) and the mock layer
 * (simulator + unit tests) both implement TrainerTransport. All command
 * sequencing lives here so it can be tested end to end in Node:
 *
 *   connect -> subscribe control point -> Request Control -> Start/Resume
 *   -> Set Target Power / Resistance / Simulation (one outstanding command,
 *      each awaited via its indication, with timeout)
 *
 * Rules learned from FTMS trainers generally:
 * - Only one control-point command may be outstanding; queue the rest.
 * - If a command is answered CONTROL_NOT_PERMITTED, re-request control once.
 * - ERG targets are re-sent on an interval (some trainers drop the target
 *   if they stop hearing from the controlling app).
 */

import {
  decodeControlPointResponse,
  decodeIndoorBikeData,
  decodePowerRange,
  decodeResistanceRange,
  decodeTargetFeatures,
  encodeRequestControl,
  encodeSetSimulation,
  encodeSetTargetPower,
  encodeSetTargetResistance,
  encodeStartResume,
  encodeStopPause,
  OP,
  RESULT,
  resultName,
  type IndoorBikeData,
  type SupportedRange,
  type TargetFeatures,
} from './ftms';
import { applyGearShift, clampGearState, DEFAULT_GEAR, gearRatio, gearResistance, type GearState } from './zwift';
import { roadTrainerGrade, type RoadContext } from './logic/road';
import {
  DEFAULT_GEARING_ID, gearingPreset, nearestGearForRatio, type GearingPreset,
} from './logic/gearing';
import { classifyError, type TelemetryEventInput } from './telemetry';

/** Telemetry sink injected by the app; cores stay transport/test pure. */
export type CoreEventSink = (event: TelemetryEventInput) => void;

export interface FoundDevice {
  id: string;
  name: string;
  rssi: number | null;
}

export interface TrainerTransport {
  scan(
    onDevice: (device: FoundDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void>;
  stopScan(): void;
  connect(id: string): Promise<void>;
  disconnect(): Promise<void>;
  subscribeIndoorBikeData(cb: (bytes: Uint8Array) => void): Promise<() => void>;
  subscribeControlPoint(cb: (bytes: Uint8Array) => void): Promise<() => void>;
  writeControlPoint(bytes: Uint8Array): Promise<void>;
  readFeature(): Promise<Uint8Array | null>;
  readPowerRange(): Promise<Uint8Array | null>;
  readResistanceRange(): Promise<Uint8Array | null>;
  onDisconnect(cb: () => void): () => void;
}

export type TrainerState =
  | 'idle'
  | 'scanning'
  | 'connecting'
  | 'connected'
  | 'controlling'
  | 'error';

export type ControlMode = 'erg' | 'resistance' | 'grade' | 'gears';

export interface TrainerSnapshot {
  state: TrainerState;
  deviceName: string | null;
  data: IndoorBikeData | null;
  mode: ControlMode;
  targetWatts: number;
  targetResistance: number;
  targetGrade: number;
  gear: GearState;
  gearingId: string;
  /** Road mode context (gradient/difficulty/speed); null outside Road. */
  roadContext: RoadContext | null;
  paused: boolean;
  features: TargetFeatures | null;
  powerRange: SupportedRange | null;
  resistanceRange: SupportedRange | null;
  lastError: string | null;
}

export interface TrainerCoreOptions {
  commandTimeoutMs?: number;
  ergKeepaliveMs?: number;
  onEvent?: CoreEventSink;
  /** Injectable timers so tests never wait on real time. */
  setIntervalFn?: (cb: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
  setTimeoutFn?: (cb: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

interface CommandMeta {
  source?: string;
  targetWatts?: number;
  targetResistance?: number;
  targetGrade?: number;
}

const OP_NAMES: Record<number, string> = {
  [OP.REQUEST_CONTROL]: 'request_control',
  [OP.RESET]: 'reset',
  [OP.SET_TARGET_RESISTANCE]: 'set_target_resistance',
  [OP.SET_TARGET_POWER]: 'set_target_power',
  [OP.START_RESUME]: 'start_resume',
  [OP.STOP_PAUSE]: 'stop_pause',
  [OP.SET_SIMULATION]: 'set_simulation',
};

interface PendingCommand {
  opcode: number;
  resolve: () => void;
  reject: (err: Error) => void;
  timer: unknown;
}

export class TrainerCore {
  private transport: TrainerTransport;
  private listeners = new Set<(snap: TrainerSnapshot) => void>();
  private snapshot: TrainerSnapshot = {
    state: 'idle',
    deviceName: null,
    data: null,
    mode: 'erg',
    targetWatts: 150,
    targetResistance: gearResistance(DEFAULT_GEAR),
    targetGrade: 0,
    gear: DEFAULT_GEAR,
    gearingId: DEFAULT_GEARING_ID,
    roadContext: null,
    paused: false,
    features: null,
    powerRange: null,
    resistanceRange: null,
    lastError: null,
  };
  private pending: PendingCommand | null = null;
  private queue: Array<() => Promise<void>> = [];
  private pumping = false;
  private unsubscribers: Array<() => void> = [];
  private keepalive: unknown = null;
  private scanFound = new Set<string>();
  private scanActive = false;
  private onEvent: CoreEventSink;
  private opts: Required<Omit<TrainerCoreOptions, 'onEvent'>>;

  constructor(transport: TrainerTransport, options: TrainerCoreOptions = {}) {
    this.transport = transport;
    this.onEvent = options.onEvent ?? (() => {});
    this.opts = {
      commandTimeoutMs: options.commandTimeoutMs ?? 4000,
      ergKeepaliveMs: options.ergKeepaliveMs ?? 2000,
      setIntervalFn:
        options.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms) as unknown),
      clearIntervalFn:
        options.clearIntervalFn ??
        ((handle) => clearInterval(handle as ReturnType<typeof setInterval>)),
      setTimeoutFn: options.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms) as unknown),
      clearTimeoutFn:
        options.clearTimeoutFn ??
        ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)),
    };
  }

  getSnapshot(): TrainerSnapshot {
    return this.snapshot;
  }

  subscribe(cb: (snap: TrainerSnapshot) => void): () => void {
    this.listeners.add(cb);
    cb(this.snapshot);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit(patch: Partial<TrainerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const cb of this.listeners) cb(this.snapshot);
  }

  async startScan(
    onDevice: (device: FoundDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void> {
    // Never clobber a live connection (same Dec 26, 2026 bug as the
    // controller: rescan flipped connected -> scanning -> idle).
    if (this.snapshot.state === 'connected' || this.snapshot.state === 'controlling' || this.snapshot.state === 'connecting') return;
    this.emit({ state: 'scanning', lastError: null });
    this.scanFound.clear();
    this.scanActive = true;
    this.onEvent({ type: 'ble.scan', action: 'trainer', outcome: 'started' });
    let errorReported = false;
    const reportScanError = (err: unknown) => {
      // Late callbacks after stopScan/connect must not clobber state.
      if (errorReported || !this.scanActive) return;
      errorReported = true;
      this.scanActive = false;
      const error = err instanceof Error ? err : new Error(String(err));
      this.onEvent({
        type: 'ble.scan', action: 'trainer', outcome: 'error', severity: 'error',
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
        type: 'ble.scan_result', action: 'trainer',
        props: { foundCount: this.scanFound.size },
      });
      this.emit({ state: 'idle' });
    }
  }

  async connect(device: FoundDevice): Promise<void> {
    this.stopScan();
    this.emit({ state: 'connecting', deviceName: device.name, lastError: null });
    const startedAt = Date.now();
    try {
      await this.transport.connect(device.id);
      this.unsubscribers.push(
        await this.transport.subscribeControlPoint((bytes) =>
          this.handleControlPoint(bytes),
        ),
      );
      this.unsubscribers.push(
        await this.transport.subscribeIndoorBikeData((bytes) => {
          const data = decodeIndoorBikeData(bytes);
          if (data) this.emit({ data });
        }),
      );
      this.unsubscribers.push(
        this.transport.onDisconnect(() => this.handleDisconnect()),
      );

      const [featureBytes, powerBytes, resistanceBytes] = await Promise.all([
        this.transport.readFeature().catch(() => null),
        this.transport.readPowerRange().catch(() => null),
        this.transport.readResistanceRange().catch(() => null),
      ]);
      this.emit({
        state: 'connected',
        features: featureBytes ? decodeTargetFeatures(featureBytes) : null,
        powerRange: powerBytes ? decodePowerRange(powerBytes) : null,
        resistanceRange: resistanceBytes
          ? decodeResistanceRange(resistanceBytes)
          : null,
      });

      // Service/feature discovery result (no device name/id, ever).
      const features = this.snapshot.features;
      this.onEvent({
        type: 'ble.services', action: 'trainer',
        props: {
          powerTarget: features?.power ?? false,
          resistanceTarget: features?.resistance ?? false,
          simulation: features?.simulation ?? false,
          powerMaxW: this.snapshot.powerRange?.max ?? -1,
          resistanceMax: this.snapshot.resistanceRange?.max ?? -1,
        },
      });
      await this.sendCommand(encodeRequestControl(), OP.REQUEST_CONTROL, { source: 'connect' });
      await this.sendCommand(encodeStartResume(), OP.START_RESUME, { source: 'connect' });
      this.emit({ state: 'controlling' });
      await this.applyCurrentTarget();
      this.startKeepalive();
      this.onEvent({
        type: 'ble.connect', action: 'trainer', outcome: 'controlling',
        durationMs: Date.now() - startedAt,
        props: { mode: this.snapshot.mode },
      });
    } catch (err) {
      this.onEvent({
        type: 'ble.connect', action: 'trainer', outcome: 'error', severity: 'error',
        durationMs: Date.now() - startedAt,
        props: { errorCode: classifyError(errorMessage(err)) },
      });
      this.emit({ state: 'error', lastError: errorMessage(err) });
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    if (this.snapshot.state !== 'idle') {
      this.onEvent({
        type: 'ble.disconnect', action: 'trainer', outcome: 'app',
        props: { fromState: this.snapshot.state, mode: this.snapshot.mode },
      });
    }
    this.stopKeepalive();
    this.rejectPending(new Error('disconnected'));
    this.queue = [];
    for (const unsub of this.unsubscribers) {
      try {
        unsub();
      } catch {
        // Unsubscribe failures must not block disconnect.
      }
    }
    this.unsubscribers = [];
    try {
      await this.transport.disconnect();
    } catch {
      // Already gone is fine.
    }
    this.emit({ state: 'idle', deviceName: null, data: null });
  }

  private handleDisconnect(): void {
    this.onEvent({
      type: 'ble.disconnect', action: 'trainer', outcome: 'remote',
      severity: 'warn',
      props: { fromState: this.snapshot.state, mode: this.snapshot.mode },
    });
    this.stopKeepalive();
    this.rejectPending(new Error('trainer disconnected'));
    this.queue = [];
    this.emit({
      state: 'idle',
      deviceName: null,
      data: null,
      lastError: 'Trainer disconnected',
    });
  }

  async setMode(mode: ControlMode): Promise<void> {
    const from = this.snapshot.mode;
    this.emit({ mode });
    if (from !== mode) {
      this.onEvent({
        type: 'mode.change', action: mode,
        props: { fromMode: from, toMode: mode, controlling: this.snapshot.state === 'controlling' },
      });
    }
    if (this.snapshot.state === 'controlling') await this.applyCurrentTarget();
  }

  async setTargetWatts(watts: number): Promise<void> {
    const range = this.snapshot.powerRange;
    const clamped = clamp(watts, range?.min ?? 0, range?.max ?? 2000);
    if (clamped !== this.snapshot.targetWatts) {
      this.onEvent({ type: 'trainer.target', action: 'watts', props: { targetWatts: clamped } });
    }
    this.emit({ targetWatts: clamped });
    if (this.snapshot.state === 'controlling' && this.snapshot.mode === 'erg') {
      await this.sendCommand(encodeSetTargetPower(clamped), OP.SET_TARGET_POWER,
        { source: 'target', targetWatts: clamped });
    }
  }

  async setTargetResistance(level: number): Promise<void> {
    const range = this.snapshot.resistanceRange;
    const clamped = clamp(level, range?.min ?? 0, range?.max ?? 100);
    if (clamped !== this.snapshot.targetResistance) {
      this.onEvent({ type: 'trainer.target', action: 'resistance', props: { targetResistance: clamped } });
    }
    this.emit({ targetResistance: clamped });
    if (
      this.snapshot.state === 'controlling' &&
      this.snapshot.mode === 'resistance'
    ) {
      await this.sendCommand(
        encodeSetTargetResistance(clamped),
        OP.SET_TARGET_RESISTANCE,
        { source: 'target', targetResistance: clamped },
      );
    }
  }

  async setTargetGrade(gradePercent: number): Promise<void> {
    const clamped = clamp(gradePercent, -10, 16);
    if (clamped !== this.snapshot.targetGrade) {
      this.onEvent({ type: 'trainer.target', action: 'grade', props: { targetGrade: clamped } });
    }
    this.emit({ targetGrade: clamped });
    if (this.snapshot.state === 'controlling' && this.snapshot.mode === 'grade') {
      await this.sendCommand(
        encodeSetSimulation({ gradePercent: clamped }),
        OP.SET_SIMULATION,
        { source: 'target', targetGrade: clamped },
      );
    }
  }

  get gearing(): GearingPreset {
    return gearingPreset(this.snapshot.gearingId);
  }

  /** Switch drivetrain preset, keeping the closest-ratio gear. */
  async setGearing(gearingId: string): Promise<void> {
    const preset = gearingPreset(gearingId);
    if (preset.id === this.snapshot.gearingId) return;
    const ratio = gearRatio(this.snapshot.gear, this.gearing);
    const gear = nearestGearForRatio(ratio, preset);
    this.emit({ gearingId: preset.id, gear });
    this.onEvent({ type: 'settings.change', action: 'gearing', props: { gearingId: preset.id } });
    if (this.snapshot.state !== 'controlling') return;
    if (this.snapshot.mode === 'gears') {
      await this.sendCommand(
        encodeSetTargetResistance(gearResistance(gear, preset)),
        OP.SET_TARGET_RESISTANCE,
        { source: 'gear', targetResistance: gearResistance(gear, preset) },
      );
    } else if (this.snapshot.mode === 'grade' && this.snapshot.roadContext) {
      await this.sendRoadGrade();
    }
  }

  async setGear(gear: GearState): Promise<void> {
    const before = this.snapshot.gear;
    const after = clampGearState(gear, this.gearing);
    this.emit({ gear: after });
    if (before.frontIndex !== after.frontIndex || before.rearIndex !== after.rearIndex) {
      const ratioBefore = gearRatio(before, this.gearing);
      const ratioAfter = gearRatio(after, this.gearing);
      this.onEvent({
        type: 'gear.shift',
        action: before.frontIndex !== after.frontIndex ? 'front' : 'rear',
        props: {
          frontBefore: before.frontIndex, frontAfter: after.frontIndex,
          rearBefore: before.rearIndex, rearAfter: after.rearIndex,
          direction: ratioAfter > ratioBefore ? 'harder' : ratioAfter < ratioBefore ? 'easier' : 'same',
          mode: this.snapshot.mode,
          controlling: this.snapshot.state === 'controlling',
          targetResistance: gearResistance(after, this.gearing),
        },
      });
    }
    if (this.snapshot.state !== 'controlling') return;
    if (this.snapshot.mode === 'gears') {
      await this.sendCommand(
        encodeSetTargetResistance(gearResistance(this.snapshot.gear, this.gearing)),
        OP.SET_TARGET_RESISTANCE,
        { source: 'gear', targetResistance: gearResistance(this.snapshot.gear, this.gearing) },
      );
    } else if (this.snapshot.mode === 'grade' && this.snapshot.roadContext) {
      await this.sendRoadGrade();
    }
    // ERG/resistance modes: gear state is recorded but sends nothing —
    // gearing must have no effect in ERG (the rider, 2026-12-20).
  }

  /**
   * Road mode: store gradient/difficulty/speed context and send the
   * physics simulation grade for the current gear. Deduped so speed
   * refreshes do not spam the control point.
   */
  async setRoadContext(ctx: RoadContext | null): Promise<void> {
    this.emit({ roadContext: ctx });
    if (ctx && this.snapshot.state === 'controlling' && this.snapshot.mode === 'grade') {
      await this.sendRoadGrade();
    }
  }

  private lastSentSimGrade: number | null = null;

  private async sendRoadGrade(): Promise<void> {
    const ctx = this.snapshot.roadContext;
    if (!ctx) return;
    const grade = roadTrainerGrade(ctx, this.snapshot.gear, this.gearing);
    this.emit({ targetGrade: grade });
    if (this.lastSentSimGrade != null && Math.abs(grade - this.lastSentSimGrade) < 0.05) return;
    this.lastSentSimGrade = grade;
    await this.sendCommand(encodeSetSimulation({ gradePercent: grade }), OP.SET_SIMULATION,
      { source: 'road', targetGrade: grade });
  }

  /** Front derailleur (left buttons): 0 = 34T, 1 = 50T. Never changes control mode. */
  async shiftFront(to: 0 | 1): Promise<void> {
    await this.setGear(applyGearShift(this.snapshot.gear, { type: 'front-shift', to }, this.gearing));
  }

  /** Rear derailleur (right buttons): +1 easier/larger cog, -1 harder. */
  async shiftRear(delta: 1 | -1): Promise<void> {
    await this.setGear(applyGearShift(this.snapshot.gear, { type: 'rear-shift', delta }, this.gearing));
  }

  /** Pause the workout (trainer holds / releases per its own behaviour). */
  async pause(): Promise<void> {
    if (this.snapshot.state !== 'controlling') return;
    await this.sendCommand(encodeStopPause(false), OP.STOP_PAUSE, { source: 'pause' });
    this.emit({ paused: true });
    this.onEvent({ type: 'trainer.pause', props: { mode: this.snapshot.mode } });
  }

  async resume(): Promise<void> {
    if (this.snapshot.state !== 'controlling') return;
    await this.sendCommand(encodeStartResume(), OP.START_RESUME, { source: 'resume' });
    this.emit({ paused: false });
    this.onEvent({ type: 'trainer.resume', props: { mode: this.snapshot.mode } });
    await this.applyCurrentTarget();
  }

  private async applyCurrentTarget(): Promise<void> {
    const { mode, targetWatts, targetResistance, targetGrade } = this.snapshot;
    if (mode === 'erg') {
      await this.sendCommand(encodeSetTargetPower(targetWatts), OP.SET_TARGET_POWER,
        { source: 'mode', targetWatts });
    } else if (mode === 'resistance') {
      await this.sendCommand(
        encodeSetTargetResistance(targetResistance),
        OP.SET_TARGET_RESISTANCE,
        { source: 'mode', targetResistance },
      );
    } else if (mode === 'grade') {
      if (this.snapshot.roadContext) {
        this.lastSentSimGrade = null; // force resend on mode entry
        await this.sendRoadGrade();
      } else {
        await this.sendCommand(
          encodeSetSimulation({ gradePercent: targetGrade }),
          OP.SET_SIMULATION,
          { source: 'mode', targetGrade },
        );
      }
    } else {
      await this.sendCommand(
        encodeSetTargetResistance(gearResistance(this.snapshot.gear, this.gearing)),
        OP.SET_TARGET_RESISTANCE,
        { source: 'mode', targetResistance: gearResistance(this.snapshot.gear, this.gearing) },
      );
    }
  }

  /**
   * Send one control-point command and await its indication. Commands are
   * serialized through a queue; a CONTROL_NOT_PERMITTED answer triggers one
   * automatic re-request of control and a single retry.
   */
  private sendCommand(
    bytes: Uint8Array,
    opcode: number,
    meta: CommandMeta = {},
  ): Promise<void> {
    const queueDepth = this.queue.length;
    return new Promise<void>((resolve, reject) => {
      this.queue.push(async () => {
        try {
          await this.sendCommandTraced(bytes, opcode, meta, queueDepth);
          resolve();
        } catch (err) {
          if (
            err instanceof ControlNotPermittedError &&
            opcode !== OP.REQUEST_CONTROL
          ) {
            try {
              await this.sendCommandTraced(
                encodeRequestControl(),
                OP.REQUEST_CONTROL,
                { source: 'control-retry' },
                queueDepth,
              );
              await this.sendCommandTraced(
                bytes,
                opcode,
                { ...meta, source: 'control-retry' },
                queueDepth,
              );
              resolve();
              return;
            } catch (retryErr) {
              reject(retryErr instanceof Error ? retryErr : new Error(String(retryErr)));
              return;
            }
          }
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      void this.pumpQueue();
    });
  }

  /** One FTMS command attempt + its telemetry (ack/reject/timeout/latency).
   *  Keepalive successes are suppressed — they fire every 2s in ERG and
   *  would drown the signal; keepalive failures still emit. */
  private async sendCommandTraced(
    bytes: Uint8Array,
    opcode: number,
    meta: CommandMeta,
    queueDepth: number,
  ): Promise<void> {
    const startedAt = Date.now();
    const props: Record<string, string | number | boolean> = {
      opcode,
      command: OP_NAMES[opcode] ?? 'unknown',
      source: meta.source ?? 'user',
      mode: this.snapshot.mode,
      queueDepth,
    };
    if (meta.targetWatts !== undefined) props.targetWatts = meta.targetWatts;
    if (meta.targetResistance !== undefined) props.targetResistance = meta.targetResistance;
    if (meta.targetGrade !== undefined) props.targetGrade = meta.targetGrade;
    try {
      await this.sendCommandOnce(bytes, opcode);
      if (meta.source !== 'keepalive') {
        this.onEvent({
          type: 'ftms.command', outcome: 'ack',
          durationMs: Date.now() - startedAt, props,
        });
      }
    } catch (err) {
      const message = errorMessage(err);
      const outcome =
        err instanceof ControlNotPermittedError
          ? 'control_not_permitted'
          : classifyError(message) === 'timeout'
            ? 'timeout'
            : classifyError(message) === 'command_rejected'
              ? 'rejected'
              : 'write_error';
      this.onEvent({
        type: 'ftms.command', outcome, severity: 'error',
        durationMs: Date.now() - startedAt,
        props: { ...props, errorCode: classifyError(message) },
      });
      throw err;
    }
  }

  private async pumpQueue(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      let next = this.queue.shift();
      while (next) {
        await next();
        next = this.queue.shift();
      }
    } finally {
      this.pumping = false;
    }
  }

  private sendCommandOnce(bytes: Uint8Array, opcode: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = this.opts.setTimeoutFn(() => {
        if (this.pending?.opcode === opcode) this.pending = null;
        reject(new Error(`trainer did not answer command 0x${opcode.toString(16)}`));
      }, this.opts.commandTimeoutMs);
      this.pending = { opcode, resolve, reject, timer };
      this.transport.writeControlPoint(bytes).catch((err: unknown) => {
        if (this.pending?.opcode === opcode) {
          this.opts.clearTimeoutFn(timer);
          this.pending = null;
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private handleControlPoint(bytes: Uint8Array): void {
    const response = decodeControlPointResponse(bytes);
    if (!response || !this.pending) return;
    if (response.opcode !== this.pending.opcode) return;
    const pending = this.pending;
    this.pending = null;
    this.opts.clearTimeoutFn(pending.timer);
    if (response.ok) {
      pending.resolve();
    } else if (response.result === RESULT.CONTROL_NOT_PERMITTED) {
      pending.reject(new ControlNotPermittedError());
    } else {
      pending.reject(
        new Error(
          `trainer rejected command 0x${response.opcode.toString(16)}: ${resultName(response.result)}`,
        ),
      );
    }
  }

  private rejectPending(err: Error): void {
    if (!this.pending) return;
    const pending = this.pending;
    this.pending = null;
    this.opts.clearTimeoutFn(pending.timer);
    pending.reject(err);
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    if (this.opts.ergKeepaliveMs <= 0) return;
    this.keepalive = this.opts.setIntervalFn(() => {
      if (this.snapshot.state !== 'controlling') return;
      if (this.snapshot.mode !== 'erg') return;
      // Fire and forget: a keepalive failure surfaces via lastError only.
      this.sendCommand(
        encodeSetTargetPower(this.snapshot.targetWatts),
        OP.SET_TARGET_POWER,
        { source: 'keepalive', targetWatts: this.snapshot.targetWatts },
      ).catch((err: unknown) => {
        this.emit({ lastError: errorMessage(err) });
      });
    }, this.opts.ergKeepaliveMs);
  }

  private stopKeepalive(): void {
    if (this.keepalive !== null) {
      this.opts.clearIntervalFn(this.keepalive);
      this.keepalive = null;
    }
  }
}

class ControlNotPermittedError extends Error {
  constructor() {
    super('control not permitted');
    this.name = 'ControlNotPermittedError';
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * In-memory FTMS trainer for unit tests and the simulator demo.
 * Answers control-point commands like a KICKR: success indications,
 * feature/range reads, and a synthetic indoor-bike-data stream whose
 * power tracks the ERG target.
 */
export class MockTrainerTransport implements TrainerTransport {
  readonly writes: Uint8Array[] = [];
  private controlCb: ((bytes: Uint8Array) => void) | null = null;
  private dataCb: ((bytes: Uint8Array) => void) | null = null;
  private disconnectCb: (() => void) | null = null;
  private dataTimer: ReturnType<typeof setInterval> | null = null;
  private tick = 0;
  targetWatts = 0;
  /** Test hook: make the next N commands answer CONTROL_NOT_PERMITTED. */
  denyControlTimes = 0;
  /** Test hook: never answer commands (timeout path). */
  silent = false;

  async scan(
    onDevice: (device: FoundDevice) => void,
    _onError?: (error: Error) => void,
  ): Promise<void> {
    onDevice({ id: 'mock-kickr', name: 'KICKR CORE (mock)', rssi: -52 });
  }

  stopScan(): void {}

  async connect(_id: string): Promise<void> {
    this.tick = 0;
    this.dataTimer = setInterval(() => this.emitData(), 500);
    // Node only: never let a mock timer keep a test process alive.
    const timer = this.dataTimer as unknown as { unref?: () => void };
    timer.unref?.();
  }

  async disconnect(): Promise<void> {
    if (this.dataTimer) clearInterval(this.dataTimer);
    this.dataTimer = null;
  }

  async subscribeIndoorBikeData(
    cb: (bytes: Uint8Array) => void,
  ): Promise<() => void> {
    this.dataCb = cb;
    return () => {
      this.dataCb = null;
    };
  }

  async subscribeControlPoint(
    cb: (bytes: Uint8Array) => void,
  ): Promise<() => void> {
    this.controlCb = cb;
    return () => {
      this.controlCb = null;
    };
  }

  async writeControlPoint(bytes: Uint8Array): Promise<void> {
    this.writes.push(new Uint8Array(bytes));
    if (this.silent) return;
    const opcode = bytes[0] ?? -1;
    if (opcode === OP.SET_TARGET_POWER && bytes.length >= 3) {
      const raw = (bytes[1] ?? 0) | ((bytes[2] ?? 0) << 8);
      this.targetWatts = raw >= 0x8000 ? raw - 0x10000 : raw;
    }
    let result: number = RESULT.SUCCESS;
    if (this.denyControlTimes > 0 && opcode !== OP.REQUEST_CONTROL) {
      this.denyControlTimes -= 1;
      result = RESULT.CONTROL_NOT_PERMITTED;
    }
    const response = new Uint8Array([0x80, opcode, result]);
    // Answer asynchronously, like a real indication.
    setTimeout(() => this.controlCb?.(response), 0);
  }

  async readFeature(): Promise<Uint8Array> {
    // Target features: resistance (bit2) + power (bit3) + simulation (bit13).
    const word = (1 << 2) | (1 << 3) | (1 << 13);
    return new Uint8Array([
      0, 0, 0, 0,
      word & 0xff, (word >> 8) & 0xff, (word >> 16) & 0xff, (word >> 24) & 0xff,
    ]);
  }

  async readPowerRange(): Promise<Uint8Array> {
    // 0..2000 W, increment 1.
    return new Uint8Array([0, 0, 0xd0, 0x07, 1, 0]);
  }

  async readResistanceRange(): Promise<Uint8Array> {
    // 0..100.0, increment 0.1 -> raw 0..1000, inc 1.
    return new Uint8Array([0, 0, 0xe8, 0x03, 1, 0]);
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnectCb = cb;
    return () => {
      this.disconnectCb = null;
    };
  }

  /** Test hook: simulate the trainer dropping the link. */
  simulateDisconnect(): void {
    if (this.dataTimer) clearInterval(this.dataTimer);
    this.dataTimer = null;
    this.disconnectCb?.();
  }

  private emitData(): void {
    if (!this.dataCb) return;
    this.tick += 1;
    const wobble = Math.round(Math.sin(this.tick / 3) * 6);
    const power = Math.max(0, this.targetWatts + wobble);
    const cadence = 88 + Math.round(Math.sin(this.tick / 5) * 3);
    const speedKmh = 28.4;
    // Flags: speed present (bit0=0), cadence bit2, resistance bit5, power bit6.
    const flags = 0x0004 | 0x0020 | 0x0040;
    const speedRaw = Math.round(speedKmh * 100);
    const cadenceRaw = cadence * 2;
    const bytes = new Uint8Array([
      flags & 0xff, (flags >> 8) & 0xff,
      speedRaw & 0xff, (speedRaw >> 8) & 0xff,
      cadenceRaw & 0xff, (cadenceRaw >> 8) & 0xff,
      10, 0, // resistance level 10
      power & 0xff, (power >> 8) & 0xff,
    ]);
    this.dataCb(bytes);
  }
}
