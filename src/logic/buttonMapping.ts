/**
 * Handlebar button remapping (pure, unit-tested).
 * Defaults preserve the proven Ride V2 wiring (top/small lever =
 * easier on both sides). On 1x gearing the left side has no front
 * derailleur, so left buttons default to rear shifts. Click/Play
 * share the protocol; their defaults are the same map, unverified
 * on hardware (COMPATIBILITY.md). User overrides persist in settings.
 */
import type { ButtonName, ShiftAction } from '../zwift';
import { isSingleRing, type GearingPreset } from './gearing';

export type ControllerKind = 'ride' | 'click' | 'play';
export const CONTROLLER_KINDS: Array<{ id: ControllerKind; label: string }> = [
  { id: 'ride', label: 'Zwift Ride' },
  { id: 'click', label: 'Zwift Click' },
  { id: 'play', label: 'Zwift Play' },
];

export function sanitizeControllerKind(v: unknown): ControllerKind {
  return v === 'click' || v === 'play' ? v : 'ride';
}

export type ButtonActionId =
  | 'front-easier' | 'front-harder'
  | 'rear-easier' | 'rear-harder'
  | 'target-up' | 'target-down'
  | 'pause' | 'none';

export const BUTTON_ACTIONS: Array<{ id: ButtonActionId; label: string }> = [
  { id: 'rear-easier', label: 'Rear easier' },
  { id: 'rear-harder', label: 'Rear harder' },
  { id: 'front-easier', label: 'Front easier' },
  { id: 'front-harder', label: 'Front harder' },
  { id: 'target-up', label: 'Target +' },
  { id: 'target-down', label: 'Target −' },
  { id: 'pause', label: 'Pause/resume' },
  { id: 'none', label: 'Nothing' },
];

export const REMAPPABLE_BUTTONS: Array<{ button: ButtonName; label: string }> = [
  { button: 'SHIFT_UP_L', label: 'Left big lever' },
  { button: 'Z', label: 'Left small lever' },
  { button: 'SHIFT_UP_R', label: 'Right big lever' },
  { button: 'ONOFF_L', label: 'Right small lever' },
  { button: 'POWERUP_L', label: 'Left drop button' },
  { button: 'POWERUP_R', label: 'Right drop button' },
  { button: 'UP', label: 'D-pad up' },
  { button: 'DOWN', label: 'D-pad down' },
  { button: 'LEFT', label: 'D-pad left' },
  { button: 'RIGHT', label: 'D-pad right' },
  { button: 'A', label: 'A button' },
  { button: 'B', label: 'B button' },
  { button: 'Y', label: 'Y button' },
];

export type ButtonOverrides = Partial<Record<ButtonName, ButtonActionId>>;

export function defaultButtonAction(
  button: ButtonName,
  preset: GearingPreset,
): ButtonActionId {
  const single = isSingleRing(preset);
  switch (button) {
    case 'SHIFT_UP_L': return single ? 'rear-harder' : 'front-harder';
    case 'SHIFT_DOWN_L':
    case 'POWERUP_L':
    case 'Z': return single ? 'rear-easier' : 'front-easier';
    case 'SHIFT_UP_R': return 'rear-harder';
    case 'SHIFT_DOWN_R':
    case 'POWERUP_R':
    case 'ONOFF_L': return 'rear-easier';
    case 'UP': case 'RIGHT': return 'target-up';
    case 'DOWN': case 'LEFT': return 'target-down';
    case 'A': return 'pause';
    default: return 'none';
  }
}

export function resolveButtonAction(
  button: ButtonName,
  preset: GearingPreset,
  overrides: ButtonOverrides,
): ButtonActionId {
  return overrides[button] ?? defaultButtonAction(button, preset);
}

export function shiftActionFor(id: ButtonActionId): ShiftAction {
  switch (id) {
    case 'front-easier': return { type: 'front-shift', to: 0 };
    case 'front-harder': return { type: 'front-shift', to: 1 };
    case 'rear-easier': return { type: 'rear-shift', delta: 1 };
    case 'rear-harder': return { type: 'rear-shift', delta: -1 };
    case 'target-up': return { type: 'target-step', delta: 1 };
    case 'target-down': return { type: 'target-step', delta: -1 };
    case 'pause': return { type: 'pause-toggle' };
    case 'none': return { type: 'none' };
  }
}

const VALID = new Set(BUTTON_ACTIONS.map((a) => a.id));
const VALID_BUTTONS = new Set(REMAPPABLE_BUTTONS.map((b) => b.button));

export function sanitizeButtonOverrides(raw: unknown): ButtonOverrides {
  if (!raw || typeof raw !== 'object') return {};
  const out: ButtonOverrides = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (VALID_BUTTONS.has(k as ButtonName) && VALID.has(v as ButtonActionId)) {
      out[k as ButtonName] = v as ButtonActionId;
    }
  }
  return out;
}

/** Next action in the cycle (remap UI tap-to-cycle). */
export function cycleButtonAction(id: ButtonActionId): ButtonActionId {
  const i = BUTTON_ACTIONS.findIndex((a) => a.id === id);
  return BUTTON_ACTIONS[(i + 1) % BUTTON_ACTIONS.length]!.id;
}
