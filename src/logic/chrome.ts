/**
 * Compact top-right chrome (Canvas mockup, approved Dec 27 2026):
 * the old full-width top bar (connection widget + ERG Programs
 * button on every screen) is gone. Free / ERG / Road-select show
 * only trainer + controller status dots and a settings gear,
 * top-right. ERG program settings are reachable only from the ERG
 * screen's program row — never from Free or Road.
 */
import type { ConnectionKind, ConnectionPhase } from './connection';
import { connectionPhaseLabel, deviceKindLabel } from './connection';
import type { UiMode } from './modeActions';

/** Ride Select opens with Redwood Rd selected (mockup). */
export const DEFAULT_CLIMB_ID = 'redwood-road';

/** ERG program entry point exists on the ERG screen only. */
export function ergProgramsEntryVisible(mode: UiMode): boolean {
  return mode === 'erg';
}

/** Status dot colour: green connected, amber scanning/connecting/
 * found, red disconnected/not-found/error. */
export function statusDotColor(phase: ConnectionPhase): string {
  if (phase === 'connected') return '#8fd18b';
  if (phase === 'searching' || phase === 'connecting' || phase === 'found') {
    return '#f0b24a';
  }
  return '#e06c5a';
}

/** VoiceOver label for one status dot, e.g. "Trainer: Connected". */
export function deviceStatusAccessibilityLabel(
  kind: ConnectionKind,
  phase: ConnectionPhase,
): string {
  return `${deviceKindLabel(kind)}: ${connectionPhaseLabel(phase)}`;
}
