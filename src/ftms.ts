/**
 * FTMS (Bluetooth Fitness Machine Service, 0x1826) protocol helpers.
 * Pure functions only — no BLE imports — so every byte layout is unit-tested
 * in Node before it ever touches the trainer.
 *
 * Spec references (Bluetooth FTMS 1.0):
 * - Indoor Bike Data 0x2AD2: flags uint16 LE, then fields in flag order.
 *   Bit 0 is inverted: 0 means Instantaneous Speed IS present.
 * - Fitness Machine Control Point 0x2AD9: opcode + params, answered by an
 *   indication [0x80, opcode, resultCode].
 * - Fitness Machine Feature 0x2ACC: two uint32 LE feature words.
 */

export const FTMS_SERVICE = '1826';
export const CHAR_FEATURE = '2acc';
export const CHAR_INDOOR_BIKE_DATA = '2ad2';
export const CHAR_RESISTANCE_RANGE = '2ad6';
export const CHAR_POWER_RANGE = '2ad8';
export const CHAR_CONTROL_POINT = '2ad9';
export const CHAR_MACHINE_STATUS = '2ada';

export const OP = {
  REQUEST_CONTROL: 0x00,
  RESET: 0x01,
  SET_TARGET_RESISTANCE: 0x04,
  SET_TARGET_POWER: 0x05,
  START_RESUME: 0x07,
  STOP_PAUSE: 0x08,
  SET_SIMULATION: 0x11,
} as const;

export const RESULT = {
  SUCCESS: 0x01,
  NOT_SUPPORTED: 0x02,
  INVALID_PARAMETER: 0x03,
  OPERATION_FAILED: 0x04,
  CONTROL_NOT_PERMITTED: 0x05,
} as const;

export function resultName(code: number): string {
  switch (code) {
    case RESULT.SUCCESS:
      return 'success';
    case RESULT.NOT_SUPPORTED:
      return 'op code not supported';
    case RESULT.INVALID_PARAMETER:
      return 'invalid parameter';
    case RESULT.OPERATION_FAILED:
      return 'operation failed';
    case RESULT.CONTROL_NOT_PERMITTED:
      return 'control not permitted';
    default:
      return `unknown result ${code}`;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function int16LE(value: number): [number, number] {
  const v = clamp(Math.round(value), -32768, 32767) & 0xffff;
  return [v & 0xff, (v >> 8) & 0xff];
}

/** Request Control: single byte 0x00. Must succeed before any other command. */
export function encodeRequestControl(): Uint8Array {
  return new Uint8Array([OP.REQUEST_CONTROL]);
}

export function encodeStartResume(): Uint8Array {
  return new Uint8Array([OP.START_RESUME]);
}

/** Stop (0x01) or pause (0x02). */
export function encodeStopPause(stop: boolean): Uint8Array {
  return new Uint8Array([OP.STOP_PAUSE, stop ? 0x01 : 0x02]);
}

/** ERG mode: Set Target Power, sint16 watts. 200 W -> 05 C8 00. */
export function encodeSetTargetPower(watts: number): Uint8Array {
  const [lo, hi] = int16LE(clamp(watts, 0, 2000));
  return new Uint8Array([OP.SET_TARGET_POWER, lo, hi]);
}

/** Resistance mode: Set Target Resistance Level, sint16 at 0.1 resolution. Level 10 -> 04 64 00. */
export function encodeSetTargetResistance(level: number): Uint8Array {
  const [lo, hi] = int16LE(clamp(level, 0, 100) * 10);
  return new Uint8Array([OP.SET_TARGET_RESISTANCE, lo, hi]);
}

export interface SimulationParams {
  /** Simulated grade in percent, e.g. 5 = 5% climb, -2 = descent. */
  gradePercent: number;
  /** Wind speed m/s, positive = headwind. Default 0. */
  windSpeedMps?: number;
  /**
   * Rolling resistance coefficient, default 0. Road Mode folds rolling
   * + aero into the equivalent grade (logic/road.ts), so the trainer
   * must apply the grade term only — a nonzero coefficient here is
   * applied by the trainer at flywheel speed (~32 km/h at 85 rpm in
   * the fixed physical gear) on top of that grade, unscaled by
   * trainer difficulty. The old 0.51 wind default alone was a
   * ~380 W aero floor at 85 rpm, which is why lowering difficulty
   * to 10% on Old La Honda barely eased anything (the rider, Dec 23, 2026).
   */
  rollingResistance?: number;
  /** Wind resistance coefficient kg/m, default 0 (see above). */
  windResistance?: number;
}

/**
 * Slope/simulation mode: Set Indoor Bike Simulation Parameters.
 * Layout: opcode, wind sint16 (0.001 m/s), grade sint16 (0.01%),
 * rolling uint8 (0.0001), wind coeff uint8 (0.01).
 */
export function encodeSetSimulation(params: SimulationParams): Uint8Array {
  const wind = int16LE(clamp(params.windSpeedMps ?? 0, -32, 32) * 1000);
  const grade = int16LE(clamp(params.gradePercent, -40, 40) * 100);
  const rolling = clamp(Math.round((params.rollingResistance ?? 0) * 10000), 0, 255);
  const windCoeff = clamp(Math.round((params.windResistance ?? 0) * 100), 0, 255);
  return new Uint8Array([OP.SET_SIMULATION, wind[0], wind[1], grade[0], grade[1], rolling, windCoeff]);
}

export interface ControlPointResponse {
  opcode: number;
  result: number;
  ok: boolean;
}

/** Parse a control point indication [0x80, opcode, result]. Null if malformed. */
export function decodeControlPointResponse(bytes: Uint8Array): ControlPointResponse | null {
  if (bytes.length < 3 || bytes[0] !== 0x80) return null;
  const opcode = bytes[1] ?? -1;
  const result = bytes[2] ?? -1;
  return { opcode, result, ok: result === RESULT.SUCCESS };
}

export interface IndoorBikeData {
  speedKmh: number | null;
  cadenceRpm: number | null;
  powerW: number | null;
  resistanceLevel: number | null;
  heartRateBpm: number | null;
  totalDistanceM: number | null;
  elapsedSeconds: number | null;
}

/**
 * Parse Indoor Bike Data (0x2AD2). Returns null on truncated/malformed input
 * rather than throwing — a bad notification must never crash the UI.
 */
export function decodeIndoorBikeData(bytes: Uint8Array): IndoorBikeData | null {
  if (bytes.length < 2) return null;
  const flags = (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8);
  let offset = 2;
  const need = (n: number) => offset + n <= bytes.length;
  const u16 = () => {
    const v = (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
    offset += 2;
    return v;
  };
  const s16 = () => {
    const v = u16();
    return v >= 0x8000 ? v - 0x10000 : v;
  };

  const out: IndoorBikeData = {
    speedKmh: null,
    cadenceRpm: null,
    powerW: null,
    resistanceLevel: null,
    heartRateBpm: null,
    totalDistanceM: null,
    elapsedSeconds: null,
  };

  // Bit 0 inverted: 0 = Instantaneous Speed present.
  if ((flags & 0x0001) === 0) {
    if (!need(2)) return null;
    out.speedKmh = u16() * 0.01;
  }
  if (flags & 0x0002) {
    if (!need(2)) return null;
    u16(); // average speed, unused
  }
  if (flags & 0x0004) {
    if (!need(2)) return null;
    out.cadenceRpm = u16() * 0.5;
  }
  if (flags & 0x0008) {
    if (!need(2)) return null;
    u16(); // average cadence, unused
  }
  if (flags & 0x0010) {
    if (!need(3)) return null;
    out.totalDistanceM =
      (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
    offset += 3;
  }
  if (flags & 0x0020) {
    if (!need(2)) return null;
    out.resistanceLevel = s16();
  }
  if (flags & 0x0040) {
    if (!need(2)) return null;
    out.powerW = s16();
  }
  if (flags & 0x0080) {
    if (!need(2)) return null;
    s16(); // average power, unused
  }
  if (flags & 0x0100) {
    if (!need(5)) return null;
    offset += 5; // expended energy block, unused
  }
  if (flags & 0x0200) {
    if (!need(1)) return null;
    out.heartRateBpm = bytes[offset] ?? null;
    offset += 1;
  }
  if (flags & 0x0400) {
    if (!need(1)) return null;
    offset += 1; // metabolic equivalent, unused
  }
  if (flags & 0x0800) {
    if (!need(2)) return null;
    out.elapsedSeconds = u16();
  }
  // Remaining time (bit 12) and beyond: ignored.
  return out;
}

export interface TargetFeatures {
  resistance: boolean;
  power: boolean;
  simulation: boolean;
  inclination: boolean;
}

/** Parse Fitness Machine Feature (0x2ACC) target-setting word (second uint32). */
export function decodeTargetFeatures(bytes: Uint8Array): TargetFeatures | null {
  if (bytes.length < 8) return null;
  const word =
    ((bytes[4] ?? 0) |
      ((bytes[5] ?? 0) << 8) |
      ((bytes[6] ?? 0) << 16) |
      ((bytes[7] ?? 0) << 24)) >>>
    0;
  return {
    inclination: (word & (1 << 1)) !== 0,
    resistance: (word & (1 << 2)) !== 0,
    power: (word & (1 << 3)) !== 0,
    simulation: (word & (1 << 13)) !== 0,
  };
}

export interface SupportedRange {
  min: number;
  max: number;
  increment: number;
}

/** Supported Power Range 0x2AD8: sint16 min, sint16 max, uint16 increment (watts). */
export function decodePowerRange(bytes: Uint8Array): SupportedRange | null {
  if (bytes.length < 6) return null;
  const s16 = (i: number) => {
    const v = (bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8);
    return v >= 0x8000 ? v - 0x10000 : v;
  };
  return {
    min: s16(0),
    max: s16(2),
    increment: (bytes[4] ?? 0) | ((bytes[5] ?? 0) << 8),
  };
}

/** Supported Resistance Level Range 0x2AD6: same layout at 0.1 resolution. */
export function decodeResistanceRange(bytes: Uint8Array): SupportedRange | null {
  const raw = decodePowerRange(bytes);
  if (!raw) return null;
  return { min: raw.min / 10, max: raw.max / 10, increment: raw.increment / 10 };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** ble-plx speaks base64; implement it pure so it is testable and RN-safe. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64[a >> 2];
    out += B64[((a & 0x03) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? '=' : B64[((b & 0x0f) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? '=' : B64[c & 0x3f];
  }
  return out;
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64.indexOf(clean[i] ?? 'A');
    const b = B64.indexOf(clean[i + 1] ?? 'A');
    const cRaw = clean[i + 2];
    const dRaw = clean[i + 3];
    const c = cRaw === undefined || cRaw === '=' ? -1 : B64.indexOf(cRaw);
    const d = dRaw === undefined || dRaw === '=' ? -1 : B64.indexOf(dRaw);
    out.push(((a << 2) | (b >> 4)) & 0xff);
    if (c >= 0) out.push((((b & 0x0f) << 4) | (c >> 2)) & 0xff);
    if (d >= 0) out.push((((c & 0x03) << 6) | d) & 0xff);
  }
  return new Uint8Array(out);
}
