/**
 * Mode semantics for controller buttons (the rider, 2026-12-20):
 * - Free/Resistance: Shimano Claris gears, easiest gear = easiest
 *   resistance, hardest = hardest (see gearResistance span).
 * - Road: same Claris gears, resistance from gradient+gear physics
 *   (see logic/road.ts).
 * - ERG/Builder: gearing does NOTHING. Shift buttons are inert; only
 *   arrows trim intensity, target watts govern.
 * Pure resolver so every mode x button combination is unit-tested.
 */
import type { ShiftAction } from '../zwift';

export type UiMode = 'free' | 'erg' | 'road' | 'builder';

export type ModeEffect =
  | { kind: 'front-shift'; to: 0 | 1 }
  | { kind: 'rear-shift'; delta: 1 | -1 }
  | { kind: 'intensity-step'; percent: number }
  | { kind: 'difficulty-step'; percent: number }
  | { kind: 'pause-toggle' }
  | { kind: 'none' };

export function resolveModeAction(mode: UiMode, action: ShiftAction): ModeEffect {
  switch (action.type) {
    case 'pause-toggle':
      return { kind: 'pause-toggle' };
    case 'front-shift':
      return mode === 'free' || mode === 'road'
        ? { kind: 'front-shift', to: action.to }
        : { kind: 'none' };
    case 'rear-shift':
      return mode === 'free' || mode === 'road'
        ? { kind: 'rear-shift', delta: action.delta }
        : { kind: 'none' };
    case 'target-step':
      if (mode === 'erg') return { kind: 'intensity-step', percent: action.delta * 5 };
      if (mode === 'road') return { kind: 'difficulty-step', percent: action.delta * 5 };
      if (mode === 'free') {
        // Arrows in Free: up/right = harder cog, down/left = easier cog.
        return { kind: 'rear-shift', delta: action.delta === 1 ? -1 : 1 };
      }
      return { kind: 'none' }; // builder: no gear, no trim
    default:
      return { kind: 'none' };
  }
}
