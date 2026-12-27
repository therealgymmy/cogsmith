/**
 * Persisted settings: custom FTP + saved workout programs + remembered
 * trainer/controller (id+name only, for auto-connect; never telemetried).
 * Uses expo-file-system (core Expo dependency, present in the binary);
 * every access is guarded so a missing native module degrades to
 * in-memory defaults instead of crashing — JS-only OTA safe.
 */
import { clampDifficulty, clampFtp, DEFAULT_FTP, type WorkoutProgram } from './logic/training';
import { DEFAULT_DIFFICULTY_PERCENT } from './logic/routePhysics';
import { sanitizeRememberedDevice, type RememberedDevice } from './logic/connection';
import { DEFAULT_GEARING_ID, sanitizeGearingId } from './logic/gearing';
import {
  sanitizeButtonOverrides, sanitizeControllerKind,
  type ButtonOverrides, type ControllerKind,
} from './logic/buttonMapping';

export type { RememberedDevice };

export interface Settings {
  ftp: number;
  /** Trainer difficulty % (Road Mode); default 50 (the rider, Dec 23, 2026). */
  difficulty: number;
  /**
   * One-time migration marker: settings saved before the Dec 23, 2026
   * default change (no marker) have difficulty reset to 50% on load,
   * whatever was persisted under the old 100% default. Optional so
   * App.tsx's initial settings literal stays valid; sanitizeSettings
   * always writes it true.
   */
  difficultyV2?: boolean;
  programs: WorkoutProgram[];
  rememberedTrainer: RememberedDevice | null;
  rememberedController: RememberedDevice | null;
  gearingId: string;
  controllerKind: ControllerKind;
  buttonOverrides: ButtonOverrides;
}

export const DEFAULT_SETTINGS: Settings = {
  ftp: DEFAULT_FTP,
  difficulty: DEFAULT_DIFFICULTY_PERCENT,
  difficultyV2: true,
  programs: [],
  rememberedTrainer: null,
  rememberedController: null,
  gearingId: DEFAULT_GEARING_ID,
  controllerKind: 'ride',
  buttonOverrides: {},
};

/** Exported for unit tests; every persisted field is re-validated. */
export function sanitizeSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
  const r = raw as {
    ftp?: unknown;
    difficulty?: unknown;
    difficultyV2?: unknown;
    programs?: unknown;
    rememberedTrainer?: unknown;
    rememberedController?: unknown;
    gearingId?: unknown;
    controllerKind?: unknown;
    buttonOverrides?: unknown;
  };
  const programs: WorkoutProgram[] = Array.isArray(r.programs)
    ? r.programs
        .filter(
          (p): p is WorkoutProgram =>
            !!p && typeof p === 'object' &&
            typeof (p as WorkoutProgram).name === 'string' &&
            Array.isArray((p as WorkoutProgram).steps),
        )
        .map((p) => ({
          name: p.name.slice(0, 60),
          steps: p.steps
            .filter((s) => s && s.durationSec > 0 && s.percentFtp >= 30 && s.percentFtp <= 200)
            .map((s) => ({ durationSec: Math.round(s.durationSec), percentFtp: Math.round(s.percentFtp), ...(s.cadenceRpm ? { cadenceRpm: Math.round(s.cadenceRpm) } : {}) })),
        }))
        .filter((p) => p.steps.length > 0)
    : [];
  return {
    ftp: clampFtp(typeof r.ftp === 'number' ? r.ftp : DEFAULT_FTP),
    // Pre-Dec 23, 2026 settings (no difficultyV2 marker): reset to the
    // new 50% default once; later adjustments persist normally.
    difficulty:
      r.difficultyV2 === true
        ? clampDifficulty(
            typeof r.difficulty === 'number' ? r.difficulty : DEFAULT_DIFFICULTY_PERCENT,
          )
        : DEFAULT_DIFFICULTY_PERCENT,
    difficultyV2: true,
    programs,
    rememberedTrainer: sanitizeRememberedDevice(r.rememberedTrainer, 'Remembered trainer'),
    rememberedController: sanitizeRememberedDevice(
      r.rememberedController,
      'Remembered controller',
    ),
    gearingId: sanitizeGearingId(r.gearingId),
    controllerKind: sanitizeControllerKind(r.controllerKind),
    buttonOverrides: sanitizeButtonOverrides(r.buttonOverrides),
  };
}

function settingsFile(): { exists: boolean; text: () => Promise<string>; write: (t: string) => void } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('expo-file-system') as { File: new (dir: unknown, name: string) => { exists: boolean; text: () => Promise<string>; write: (t: string) => void }; Paths: { document: unknown } };
    return new fs.File(fs.Paths.document, 'cogsmith-settings.json');
  } catch {
    return null;
  }
}

export async function loadSettings(): Promise<Settings> {
  try {
    const file = settingsFile();
    if (!file || !file.exists) return { ...DEFAULT_SETTINGS };
    return sanitizeSettings(JSON.parse(await file.text()));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings): void {
  try {
    settingsFile()?.write(JSON.stringify(sanitizeSettings(settings)));
  } catch {
    // Persistence is best-effort; in-memory state remains authoritative.
  }
}
