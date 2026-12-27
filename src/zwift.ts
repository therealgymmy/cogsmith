/**
 * Zwift Ride frame-controller protocol (reverse-engineered, unencrypted).
 * Pure functions only — unit-tested in Node.
 *
 * Provenance: implemented from public community documentation of the
 * controller Bluetooth protocol (Makinolo's Zwift Ride/Play write-ups,
 * qdomyos-zwift, BikeControl). No Zwift code, keys, logos, or images.
 * Only the open, unencrypted protocol is used; there is no decryption
 * or unlock bypass. See TRADEMARK.md.
 *
 * - Advertises "Zwift SF2", manufacturer 0x094A, device id 8 = Ride Left
 *   (connect left only; right presses tunnel through it), 7 = Ride Right.
 *   The advertisement shape is not trusted to stay that way: scans are
 *   unfiltered and classifyControllerAdvertisement also accepts renamed
 *   ("Zwift Ride DI") / service-hidden / renumbered advertisements.
 * - Service FC82 (firmware Jan 2025+) or legacy
 *   00000001-19ca-4651-86e5-fa29dcdd09d1. Characteristics ...0002 notify,
 *   ...0003 write, ...0004 indicate.
 * - Handshake: write ASCII "RideOn", controller echoes "RideOn".
 * - Key presses: byte 0x23 + protobuf RideKeyPadStatus
 *   { uint32 ButtonMap = 1; RideAnalogKeyGroup AnalogButtons = 2 }
 *   ButtonMap inverse logic: bit 0 = pressed. Analog values -100..100.
 */

import {
  clampGear, gearLabelFor, gearRatioFor, gearingPreset, isCrossChainedFor,
  type GearState, type GearingPreset,
} from './logic/gearing';
export type { GearState, GearingPreset };

export const ZWIFT_SERVICE_NEW = 'fc82';
/** iOS/CoreBluetooth reports 16-bit UUIDs expanded to the Bluetooth base. */
export const ZWIFT_SERVICE_NEW_FULL = '0000fc82-0000-1000-8000-00805f9b34fb';
export const ZWIFT_SERVICE_OLD = '00000001-19ca-4651-86e5-fa29dcdd09d1';

export function normalizeUuid(uuid: string): string {
  return uuid.trim().toLowerCase();
}

/**
 * Regression (field screenshot 2026-12-20): services were
 * 180a / 0000fc82-0000-1000-8000-00805f9b34fb / 180f, but the matcher used
 * endsWith('fc82') — false for the expanded form, where fc82 sits in the
 * middle. Match short, expanded, and legacy forms exactly.
 */
export function isZwiftServiceUuid(uuid: string): boolean {
  const u = normalizeUuid(uuid);
  return u === ZWIFT_SERVICE_NEW || u === ZWIFT_SERVICE_NEW_FULL || u === ZWIFT_SERVICE_OLD;
}

export interface DiscoveredCharacteristic {
  uuid: string;
  isNotifiable?: boolean;
  isIndicatable?: boolean;
  isWritableWithResponse?: boolean;
  isWritableWithoutResponse?: boolean;
}

export interface ResolvedZwiftCharacteristics {
  measurement: string;
  control: string;
  response: string;
  controlWritableWithResponse: boolean;
}

/** Chars keep the 19ca base (…0002 notify, …0003 write, …0004 indicate)
 *  even under the FC82 service; fall back to properties, never reusing one
 *  characteristic for two roles. */
export function resolveZwiftCharacteristics(
  chars: DiscoveredCharacteristic[],
): ResolvedZwiftCharacteristics | null {
  const byId = (id: string) =>
    chars.find((c) => {
      const u = normalizeUuid(c.uuid);
      return u === id || u.startsWith(`0000${id}-`) || u.startsWith(`0000000${id.slice(-1)}-19ca-`);
    });
  const used = new Set<string>();
  const pick = (
    exact: DiscoveredCharacteristic | undefined,
    fallback: (c: DiscoveredCharacteristic) => boolean,
  ): DiscoveredCharacteristic | undefined => {
    const chosen = exact && !used.has(normalizeUuid(exact.uuid))
      ? exact
      : chars.find((c) => !used.has(normalizeUuid(c.uuid)) && fallback(c));
    if (chosen) used.add(normalizeUuid(chosen.uuid));
    return chosen;
  };
  const measurement = pick(byId('0002'), (c) => !!c.isNotifiable);
  const control = pick(
    byId('0003'),
    (c) => !!c.isWritableWithResponse || !!c.isWritableWithoutResponse,
  );
  const response = pick(byId('0004'), (c) => !!c.isIndicatable);
  if (!measurement || !control || !response) return null;
  return {
    measurement: measurement.uuid,
    control: control.uuid,
    response: response.uuid,
    controlWritableWithResponse: !!control.isWritableWithResponse,
  };
}
export const ZWIFT_CHAR_MEASUREMENT = '00000002-19ca-4651-86e5-fa29dcdd09d1';
export const ZWIFT_CHAR_CONTROL = '00000003-19ca-4651-86e5-fa29dcdd09d1';
export const ZWIFT_CHAR_RESPONSE = '00000004-19ca-4651-86e5-fa29dcdd09d1';
export const ZWIFT_MANUFACTURER_ID = 0x094a;
export const ZWIFT_DEVICE_RIDE_RIGHT = 7;
export const ZWIFT_DEVICE_RIDE_LEFT = 8;

export const BUTTON = {
  LEFT: 0x1,
  UP: 0x2,
  RIGHT: 0x4,
  DOWN: 0x8,
  A: 0x10,
  B: 0x20,
  Y: 0x40,
  Z: 0x100,
  SHIFT_UP_L: 0x200,
  SHIFT_DOWN_L: 0x400,
  POWERUP_L: 0x800,
  ONOFF_L: 0x1000,
  SHIFT_UP_R: 0x2000,
  SHIFT_DOWN_R: 0x4000,
  POWERUP_R: 0x10000,
  ONOFF_R: 0x20000,
} as const;

export type ButtonName = keyof typeof BUTTON;

/** Every bit the Ride mask assigns. 0x80 is unassigned in the protocol. */
export const KNOWN_BUTTON_MASK = Object.values(BUTTON).reduce((a, b) => a | b, 0);

/** Pressed bits (inverse logic) outside the known mask, as a mask. */
export function unknownPressedMask(buttonMap: number): number {
  return (~buttonMap & ~KNOWN_BUTTON_MASK) >>> 0;
}

export interface ControllerEvent {
  /** Raw inverse bitmap. */
  buttonMap: number;
  /** Buttons currently held down. */
  pressed: ButtonName[];
  /** Analog lever values by location (0 left, 1 right), -100..100. */
  analog: Record<number, number>;
}

export function encodeRideOn(): Uint8Array {
  return new TextEncoder().encode('RideOn');
}

export function isRideOn(bytes: Uint8Array): boolean {
  return bytes.length >= 6 && new TextDecoder().decode(bytes.slice(0, 6)) === 'RideOn';
}

/** Manufacturer data: id uint16 LE, device id byte, short address 2 bytes. */
export function parseManufacturerData(bytes: Uint8Array): { manufacturerId: number; deviceId: number } | null {
  if (bytes.length < 3) return null;
  return {
    manufacturerId: (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8),
    deviceId: bytes[2] ?? -1,
  };
}

export function isRideLeft(bytes: Uint8Array | null): boolean {
  if (!bytes) return false;
  const parsed = parseManufacturerData(bytes);
  return parsed?.manufacturerId === ZWIFT_MANUFACTURER_ID && parsed.deviceId === ZWIFT_DEVICE_RIDE_LEFT;
}

export interface ControllerAdvertisement {
  name?: string | null;
  manufacturerData?: Uint8Array | null;
  serviceUUIDs?: string[] | null;
}

export type ControllerNameClass =
  | 'ride-di' | 'sf2' | 'zwift-ride' | 'zwift-other' | 'other' | 'none';

export interface ControllerAdvertisementVerdict {
  accept: boolean;
  /** Machine-readable reason, safe for telemetry (no device name/id). */
  reason: string;
  nameClass: ControllerNameClass;
  /** Manufacturer-data device code byte (8 = Ride Left), not an identifier. */
  advDeviceCode: number | null;
  manufacturerId: number | null;
  hasZwiftService: boolean;
}

export function controllerNameClass(name: string | null | undefined): ControllerNameClass {
  const n = (name ?? '').trim();
  if (!n) return 'none';
  if (/zwift\s+ride\s+di\b/i.test(n)) return 'ride-di';
  if (/zwift\s+sf2\b/i.test(n)) return 'sf2';
  if (/zwift.*\bride\b/i.test(n)) return 'zwift-ride';
  if (/zwift/i.test(n)) return 'zwift-other';
  return 'other';
}

/**
 * Decide whether a BLE advertisement is a Ride controller we may connect
 * to. Field failure Dec 27, 2026: after a Zwift session the controller
 * vanished from Cogsmith scans (foundCount 0 twice) while Zwift shifting
 * worked. The old scan was service-UUID-filtered at the OS level
 * (startDeviceScan([fc82, legacy])), so an advertisement that hides the
 * Zwift service — or renames itself (e.g. "Zwift Ride DI") / renumbers
 * its manufacturer device code — never reached the name/manufacturer
 * fallback in the callback. The scan is now unfiltered and this pure
 * classifier is the only gate, so every advertisement shape is decided
 * here and unit-tested.
 *
 * Rules: Ride Left manufacturer code (0x094A/8) always accepts; Ride
 * Right (0x094A/7) always rejects (right presses tunnel through left)
 * unless the advertisement explicitly names itself "Zwift Ride DI"
 * (a combined/renamed advertisement must not be discarded on a legacy
 * code); a Zwift controller name accepts even with a renumbered
 * manufacturer code or no manufacturer data at all; a foreign
 * manufacturer with a Zwift name needs the Zwift service advertised.
 */
export function classifyControllerAdvertisement(
  adv: ControllerAdvertisement,
): ControllerAdvertisementVerdict {
  const nameClass = controllerNameClass(adv.name);
  const parsed = adv.manufacturerData ? parseManufacturerData(adv.manufacturerData) : null;
  const manufacturerId = parsed?.manufacturerId ?? null;
  const advDeviceCode = parsed?.deviceId ?? null;
  const hasZwiftService = (adv.serviceUUIDs ?? []).some(isZwiftServiceUuid);
  const base = { nameClass, advDeviceCode, manufacturerId, hasZwiftService };
  const zwiftMfr = manufacturerId === ZWIFT_MANUFACTURER_ID;
  const zwiftName = nameClass !== 'other' && nameClass !== 'none';

  if (zwiftMfr && advDeviceCode === ZWIFT_DEVICE_RIDE_RIGHT && nameClass !== 'ride-di') {
    return { ...base, accept: false, reason: 'ride-right' };
  }
  if (zwiftMfr && advDeviceCode === ZWIFT_DEVICE_RIDE_LEFT) {
    return { ...base, accept: true, reason: 'mfr-ride-left' };
  }
  if (nameClass === 'ride-di') {
    return { ...base, accept: true, reason: 'name-ride-di' };
  }
  if (zwiftName && (zwiftMfr || !parsed)) {
    return {
      ...base,
      accept: true,
      reason: zwiftMfr ? 'name-zwift-mfr-renumbered' : 'name-zwift-no-mfr',
    };
  }
  if (zwiftName && hasZwiftService) {
    return { ...base, accept: true, reason: 'name-zwift-service' };
  }
  if (hasZwiftService && zwiftMfr) {
    return { ...base, accept: true, reason: 'service-zwift-mfr' };
  }
  return {
    ...base,
    accept: false,
    reason: zwiftName ? 'foreign-mfr-no-service' : 'not-zwift-controller',
  };
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let i = offset;
  while (i < bytes.length && shift < 35) {
    const byte = bytes[i] ?? 0;
    i += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: i };
    shift += 7;
  }
  return null;
}

function zigzag(value: number): number {
  return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
}

/** Parse a 0x23 keypad notification. Null for other/malformed messages. */
export function decodeKeyPadStatus(bytes: Uint8Array): ControllerEvent | null {
  if (bytes.length < 2 || bytes[0] !== 0x23) return null;
  let offset = 1;
  let buttonMap: number | null = null;
  const analog: Record<number, number> = {};
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return null;
    offset = tag.next;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (field === 1 && wire === 0) {
      const v = readVarint(bytes, offset);
      if (!v) return null;
      buttonMap = v.value >>> 0;
      offset = v.next;
    } else if (field === 2 && wire === 2) {
      const len = readVarint(bytes, offset);
      if (!len) return null;
      offset = len.next;
      const end = offset + len.value;
      if (end > bytes.length) return null;
      // Repeated RideAnalogKeyPress { Location=1 varint; AnalogValue=2 sint32 }
      while (offset < end) {
        const innerTag = readVarint(bytes, offset);
        if (!innerTag) return null;
        offset = innerTag.next;
        if (Math.floor(innerTag.value / 8) !== 1 || innerTag.value % 8 !== 2) {
          // Skip unknown field conservatively.
          if (innerTag.value % 8 === 0) {
            const skip = readVarint(bytes, offset);
            if (!skip) return null;
            offset = skip.next;
            continue;
          }
          return null;
        }
        const innerLen = readVarint(bytes, offset);
        if (!innerLen) return null;
        offset = innerLen.next;
        const innerEnd = offset + innerLen.value;
        if (innerEnd > end) return null;
        let location: number | null = null;
        let value: number | null = null;
        while (offset < innerEnd) {
          const t = readVarint(bytes, offset);
          if (!t) return null;
          offset = t.next;
          const v = readVarint(bytes, offset);
          if (!v) return null;
          offset = v.next;
          if (Math.floor(t.value / 8) === 1) location = v.value;
          else if (Math.floor(t.value / 8) === 2) value = zigzag(v.value);
        }
        if (location != null && value != null) analog[location] = value;
        offset = innerEnd;
      }
      offset = end;
    } else if (wire === 0) {
      const v = readVarint(bytes, offset);
      if (!v) return null;
      offset = v.next;
    } else if (wire === 2) {
      const len = readVarint(bytes, offset);
      if (!len) return null;
      offset = len.next + len.value;
      if (offset > bytes.length) return null;
    } else {
      return null;
    }
  }
  if (buttonMap == null) return null;
  const pressed = (Object.entries(BUTTON) as Array<[ButtonName, number]>)
    .filter(([, mask]) => (buttonMap & mask) === 0)
    .map(([name]) => name);
  return { buttonMap, pressed, analog };
}

/** Edge detector: held button = one press, not a stream. */
export class ButtonEdgeDetector {
  private previous = new Set<ButtonName>();
  /** Returns newly-pressed buttons since last event. */
  update(event: ControllerEvent): ButtonName[] {
    const now = new Set(event.pressed);
    const fresh = event.pressed.filter((b) => !this.previous.has(b));
    this.previous = now;
    return fresh;
  }
  reset(): void {
    this.previous.clear();
  }
}

/** Build a 0x23 notification (mock controller + tests). */
export function encodeKeyPadStatus(pressed: ButtonName[], analog: Record<number, number> = {}): Uint8Array {
  let map = 0xffffffff;
  for (const name of pressed) map &= ~BUTTON[name];
  const varint = (value: number): number[] => {
    const out: number[] = [];
    let v = value >>> 0;
    do {
      let byte = v & 0x7f;
      v >>>= 7;
      if (v > 0) byte |= 0x80;
      out.push(byte);
    } while (v > 0);
    return out;
  };
  const bytes: number[] = [0x23, 0x08, ...varint(map >>> 0)];
  const entries = Object.entries(analog);
  if (entries.length > 0) {
    const group: number[] = [];
    for (const [loc, val] of entries) {
      const zig = val >= 0 ? val * 2 : -val * 2 - 1;
      const inner = [0x08, ...varint(Number(loc)), 0x10, ...varint(zig)];
      group.push(0x0a, inner.length, ...inner);
    }
    bytes.push(0x12, group.length, ...group);
  }
  return new Uint8Array(bytes);
}

// ---- Shimano Claris 2x8 virtual drivetrain -------------------------------
//
// Mirrors a 2020 road bike (Claris groupset, approved
// 2026-12-20), replacing the generic Zwift-style sequential gear 1-24:
//   front chainrings 34/50T  — LEFT controller side (front derailleur)
//   rear cassette 11-34T     — RIGHT controller side (rear derailleur)
// Exact Claris CS-HG50-8 11-34 cogs: 11-13-15-18-21-24-28-34.
//
// Lever semantics on the Zwift Ride buttons — top/small = easier,
// bottom/big = harder on BOTH sides (the rider, Dec 21, 2026 ~7:14 PM PT:
// think cassette movement; deliberate flip of the right paddle away
// from Shimano rear semantics so both paddles agree):
//   SHIFT_UP_L   (left big lever)   -> front up to 50T (harder)
//   Z            (left small lever) -> front down to 34T (easier)
//   SHIFT_UP_R   (right big lever)  -> rear harder (smaller cog)
//   ONOFF_L      (right small lever)-> rear easier (larger cog)
// In ERG/Builder mode gear buttons do nothing (the rider, 2026-12-20: ERG
// gearing must have no effect; target watts govern). Arrows step the
// current mode target (rear cog in Free, intensity in ERG, difficulty
// in Road), A pauses/resumes.
// LB/RB orange drop buttons (POWERUP_L/R) are a fallback easier-shift
// on each side (same direction as that side's small/top lever), as are
// the unseen SHIFT_DOWN_L/R bits — no fallback path may contradict
// the top = easier rule.
//
// Ground truth Dec 21, 2026 (telemetry 165 button events + the rider's
// button diagnostic in the garage, verbatim 7:05 PM PT): "the small
// lever button they don't activate anything. Only the big one actually
// activate for both left and right... the small one on the left. I see
// Z it says last button is Z. And then for the right one it says the
// last button press and the press now button is on_off_L."
// So on the reference Ride V2 the SMALL levers decode as Z (0x100, left) and
// ONOFF_L (0x1000, right) — the Makinolo/Play-derived mask names do
// not match this firmware's lever wiring. SHIFT_DOWN_R has never been
// received; SHIFT_DOWN_L arrived 3x Dec 21 5:20 PM from some other
// press. No chord frame has ever arrived (pressedCount always 1), so
// the sequential-chord hypothesis is dead. Map Z -> front down 34T
// and ONOFF_L -> rear easier (flipped Dec 21 ~7:14 PM PT, see above):
// that is the small levers, by the rider's
// own diagnostic readout. Telemetry counts corroborate: Z 24x and
// ONOFF_L 26x were his repeated down-shift attempts.

export const CHAINRINGS = [34, 50] as const;
export const CASSETTE_COGS = [11, 13, 15, 18, 21, 24, 28, 34] as const;
export const CLARIS_PRESET = gearingPreset('claris-2x8');

/** 34x18 (ratio 1.89) — middle of the Claris span. */
export const DEFAULT_GEAR: GearState = { frontIndex: 0, rearIndex: 3 };

export function clampGearState(gear: GearState, preset: GearingPreset = CLARIS_PRESET): GearState {
  return clampGear(gear, preset);
}

export function gearLabel(gear: GearState, preset: GearingPreset = CLARIS_PRESET): string {
  return gearLabelFor(gear, preset);
}

export function gearRatio(gear: GearState, preset: GearingPreset = CLARIS_PRESET): number {
  return gearRatioFor(gear, preset);
}

/**
 * Free-mode gearing: modeled watts at 90 rpm are linear in ABSOLUTE
 * gear ratio between Claris anchors (ratio 1.00 -> 50W floor,
 * 50/11 -> 500W cap), clamped. Presets therefore share one physical
 * feel: same ratio = same resistance on any groupset; wider-range
 * presets simply reach the floor/cap sooner. Claris values unchanged
 * from the Dec 23, 2026 calibration (50W + 36W per FTMS resistance
 * percent; assumption, not a measured trainer curve — recalibrate
 * FREE_BRAKE_WATTS_PER_LEVEL_90 from a known gear/cadence reading).
 */
export const FREE_FLOOR_WATTS_90 = 50;
export const FREE_MAX_WATTS_90 = 500;
export const FREE_BRAKE_WATTS_PER_LEVEL_90 = 36;
export const FREE_RESISTANCE_MAX =
  (FREE_MAX_WATTS_90 - FREE_FLOOR_WATTS_90) / FREE_BRAKE_WATTS_PER_LEVEL_90; // 12.5
const EASIEST_RATIO = 1;
const HARDEST_RATIO = 50 / 11;

export function freeTargetWatts90(gear: GearState, preset: GearingPreset = CLARIS_PRESET): number {
  const frac = (gearRatio(gear, preset) - EASIEST_RATIO) / (HARDEST_RATIO - EASIEST_RATIO);
  const clamped = Math.min(1, Math.max(0, frac));
  return FREE_FLOOR_WATTS_90 + (FREE_MAX_WATTS_90 - FREE_FLOOR_WATTS_90) * clamped;
}

export function gearResistance(gear: GearState, preset: GearingPreset = CLARIS_PRESET): number {
  const level =
    (freeTargetWatts90(gear, preset) - FREE_FLOOR_WATTS_90) / FREE_BRAKE_WATTS_PER_LEVEL_90;
  return Math.floor(level * 10) / 10;
}

export function estimatedFreeWatts(gear: GearState, cadenceRpm: number, preset: GearingPreset = CLARIS_PRESET): number {
  const cadence = Math.max(0, cadenceRpm);
  const watts90 =
    FREE_FLOOR_WATTS_90 + gearResistance(gear, preset) * FREE_BRAKE_WATTS_PER_LEVEL_90;
  return Math.round(watts90 * (cadence / 90));
}

export function isCrossChained(gear: GearState, preset: GearingPreset = CLARIS_PRESET): boolean {
  return isCrossChainedFor(gear, preset);
}

export type ShiftAction =
  | { type: 'front-shift'; to: 0 | 1 }
  | { type: 'rear-shift'; delta: 1 | -1 }
  | { type: 'target-step'; delta: 1 | -1 }
  | { type: 'pause-toggle' }
  | { type: 'none' };

/** Pure gear transition; end stops hold, never wrap. */
export function applyGearShift(gear: GearState, action: ShiftAction, preset: GearingPreset = CLARIS_PRESET): GearState {
  const g = clampGearState(gear, preset);
  if (action.type === 'front-shift') return clampGearState({ ...g, frontIndex: action.to }, preset);
  if (action.type === 'rear-shift') {
    return clampGearState({ ...g, rearIndex: g.rearIndex + action.delta }, preset);
  }
  return g;
}

export function actionForButton(button: ButtonName): ShiftAction {
  switch (button) {
    case 'SHIFT_UP_L':
      return { type: 'front-shift', to: 1 };
    case 'SHIFT_DOWN_L':
    case 'POWERUP_L': // LB drop button: fallback front-down
    case 'Z': // LEFT SMALL LEVER on the reference Ride V2 (diagnostic-proven)
      return { type: 'front-shift', to: 0 };
    case 'SHIFT_UP_R': // RIGHT BIG LEVER -> harder (flipped Dec 21, 2026)
      return { type: 'rear-shift', delta: -1 };
    case 'SHIFT_DOWN_R': // unseen bit: fallback easier, top-consistent
    case 'POWERUP_R': // RB drop button: fallback rear-easier
    case 'ONOFF_L': // RIGHT SMALL LEVER on the reference Ride V2 (diagnostic-proven)
      return { type: 'rear-shift', delta: 1 };
    case 'UP':
    case 'RIGHT':
      return { type: 'target-step', delta: 1 };
    case 'DOWN':
    case 'LEFT':
      return { type: 'target-step', delta: -1 };
    case 'A':
      return { type: 'pause-toggle' };
    default:
      return { type: 'none' };
  }
}
