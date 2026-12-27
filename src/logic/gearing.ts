/**
 * Virtual drivetrain presets (pure, unit-tested).
 * Chainrings ascending (small first), cassette cogs ascending
 * (hardest first). Cog lists are the common manufacturer cassettes
 * for each groupset; names are nominative (see TRADEMARK.md).
 */

export interface GearState {
  frontIndex: number;
  rearIndex: number;
}

export interface GearingPreset {
  id: string;
  name: string;
  chainrings: readonly number[];
  cassette: readonly number[];
}

export const GEARING_PRESETS: readonly GearingPreset[] = [
  { id: 'claris-2x8', name: 'Shimano Claris 2×8', chainrings: [34, 50], cassette: [11, 13, 15, 18, 21, 24, 28, 34] },
  { id: 'tiagra-2x10', name: 'Shimano Tiagra 2×10', chainrings: [34, 50], cassette: [11, 13, 15, 17, 19, 21, 23, 26, 30, 34] },
  { id: '105-2x11', name: 'Shimano 105 2×11', chainrings: [34, 50], cassette: [11, 13, 15, 17, 19, 21, 23, 25, 27, 30, 34] },
  { id: '105-2x12', name: 'Shimano 105 Di2 2×12', chainrings: [34, 50], cassette: [11, 12, 13, 14, 15, 17, 19, 21, 24, 27, 30, 34] },
  { id: 'ultegra-2x12', name: 'Shimano Ultegra 2×12', chainrings: [36, 52], cassette: [11, 12, 13, 14, 15, 16, 17, 19, 21, 24, 27, 30] },
  { id: 'grx-2x11', name: 'Shimano GRX 2×11', chainrings: [31, 48], cassette: [11, 13, 15, 17, 19, 21, 23, 25, 27, 30, 34] },
  { id: 'grx-1x12', name: 'Shimano GRX 1×12', chainrings: [40], cassette: [10, 12, 14, 16, 18, 21, 24, 28, 33, 39, 45, 51] },
  { id: 'sram-axs-2x12', name: 'SRAM AXS 2×12', chainrings: [35, 48], cassette: [10, 11, 12, 13, 14, 15, 17, 19, 21, 24, 28, 33] },
  { id: 'sram-xplr-1x12', name: 'SRAM XPLR AXS 1×12', chainrings: [40], cassette: [10, 11, 13, 15, 17, 19, 21, 24, 28, 32, 38, 44] },
  { id: 'sram-apex-1x12', name: 'SRAM Apex 1×12', chainrings: [40], cassette: [11, 13, 15, 17, 19, 21, 24, 28, 32, 36, 40, 44] },
];

export const DEFAULT_GEARING_ID = 'claris-2x8';

export function gearingPreset(id: unknown): GearingPreset {
  return GEARING_PRESETS.find((p) => p.id === id) ?? GEARING_PRESETS[0]!;
}

export function sanitizeGearingId(id: unknown): string {
  return gearingPreset(id).id;
}

export function isSingleRing(preset: GearingPreset): boolean {
  return preset.chainrings.length === 1;
}

export function clampGear(gear: GearState, preset: GearingPreset): GearState {
  return {
    frontIndex: Math.min(preset.chainrings.length - 1, Math.max(0, Math.round(gear.frontIndex))),
    rearIndex: Math.min(preset.cassette.length - 1, Math.max(0, Math.round(gear.rearIndex))),
  };
}

export function gearRatioFor(gear: GearState, preset: GearingPreset): number {
  const g = clampGear(gear, preset);
  return preset.chainrings[g.frontIndex]! / preset.cassette[g.rearIndex]!;
}

export function gearLabelFor(gear: GearState, preset: GearingPreset): string {
  const g = clampGear(gear, preset);
  return `${preset.chainrings[g.frontIndex]}×${preset.cassette[g.rearIndex]}`;
}

/** Gear in `preset` whose ratio is closest to `ratio` (log distance). */
export function nearestGearForRatio(ratio: number, preset: GearingPreset): GearState {
  let best: GearState = { frontIndex: 0, rearIndex: 0 };
  let bestErr = Infinity;
  preset.chainrings.forEach((ring, frontIndex) => {
    preset.cassette.forEach((cog, rearIndex) => {
      const err = Math.abs(Math.log(ring / cog / ratio));
      if (err < bestErr) { bestErr = err; best = { frontIndex, rearIndex }; }
    });
  });
  return best;
}

/** Middle-of-span start gear: small ring, ratio nearest 1.89 (Claris 34×18). */
export function defaultGearFor(preset: GearingPreset): GearState {
  const g = nearestGearForRatio(34 / 18, preset);
  return preset.chainrings.length > 1 ? { frontIndex: 0, rearIndex: nearestRearForRatio(34 / 18, preset, 0) } : g;
}

function nearestRearForRatio(ratio: number, preset: GearingPreset, frontIndex: number): number {
  let best = 0; let bestErr = Infinity;
  preset.cassette.forEach((cog, i) => {
    const err = Math.abs(Math.log(preset.chainrings[frontIndex]! / cog / ratio));
    if (err < bestErr) { bestErr = err; best = i; }
  });
  return best;
}

export function isCrossChainedFor(gear: GearState, preset: GearingPreset): boolean {
  if (preset.chainrings.length < 2) return false;
  const g = clampGear(gear, preset);
  const n = preset.cassette.length;
  return (g.frontIndex === preset.chainrings.length - 1 && g.rearIndex >= n - 2) ||
    (g.frontIndex === 0 && g.rearIndex <= 1);
}

export function presetSummary(preset: GearingPreset): string {
  const rings = [...preset.chainrings].reverse().join('/');
  return `${rings} · ${preset.cassette[0]}-${preset.cassette[preset.cassette.length - 1]}`;
}
