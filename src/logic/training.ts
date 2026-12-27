/**
 * Pure training logic: ERG workout programs (%FTP), builder text format,
 * simulated-road gradient route. No React Native imports — unit-tested.
 */

export interface WorkoutStep {
  durationSec: number;
  percentFtp: number;
  cadenceRpm?: number;
}

export interface WorkoutProgram {
  name: string;
  steps: WorkoutStep[];
}

export const DEFAULT_FTP = 200;

export function clampFtp(ftp: number): number {
  if (!Number.isFinite(ftp)) return DEFAULT_FTP;
  return Math.min(500, Math.max(50, Math.round(ftp)));
}

export function clampIntensity(percent: number): number {
  return Math.min(120, Math.max(50, Math.round(percent)));
}

/** ERG target for a step: %FTP rescaled by custom FTP and intensity trim. */
export function targetWattsForStep(step: WorkoutStep, ftp: number, intensityPercent: number): number {
  return Math.round((clampFtp(ftp) * step.percentFtp * clampIntensity(intensityPercent)) / 10000);
}

function parseDuration(token: string): number | null {
  const colon = token.match(/^(\d+):(\d{1,2})$/);
  if (colon) return Number(colon[1]) * 60 + Number(colon[2]);
  const unit = token.match(/^(\d+(?:\.\d+)?)(m|s)$/i);
  if (unit) return Math.round(Number(unit[1]) * (unit[2]!.toLowerCase() === 'm' ? 60 : 1));
  return null;
}

/**
 * Intervals.icu-style builder text:
 *   - 5m 55%
 *   6x
 *   - 3m 105% 95rpm
 *   - 2m 55%
 * A bare "Nx" line repeats the following indented/block steps until the
 * next repeat or end — here: the next two step lines form the repeat
 * block when followed by more steps, else all remaining. Simpler and
 * predictable: repeat applies to steps until a blank line or EOF.
 */
export function parseWorkoutText(text: string): WorkoutStep[] {
  const out: WorkoutStep[] = [];
  let repeat = 1;
  let block: WorkoutStep[] = [];
  const flush = () => {
    for (let i = 0; i < repeat; i++) out.push(...block.map((s) => ({ ...s })));
    block = [];
    repeat = 1;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const rep = line.match(/^(\d+)\s*x$/i);
    if (rep) { flush(); repeat = Math.min(20, Math.max(1, Number(rep[1]))); continue; }
    const m = line.match(/^-?\s*(\S+)\s+(\d+(?:\.\d+)?)%(?:\s+(\d+)\s*rpm)?/i);
    if (!m) continue;
    const durationSec = parseDuration(m[1]!);
    const percentFtp = Math.round(Number(m[2]));
    if (!durationSec || durationSec <= 0 || percentFtp < 30 || percentFtp > 200) continue;
    const step: WorkoutStep = { durationSec, percentFtp };
    if (m[3]) step.cadenceRpm = Number(m[3]);
    block.push(step);
  }
  flush();
  return out;
}

export function serializeWorkout(steps: WorkoutStep[]): string {
  return steps
    .map((s) => {
      const dur = s.durationSec % 60 === 0 ? `${s.durationSec / 60}m` : `${s.durationSec}s`;
      return `- ${dur} ${s.percentFtp}%${s.cadenceRpm ? ` ${s.cadenceRpm}rpm` : ''}`;
    })
    .join('\n');
}

export function expandWorkout(steps: WorkoutStep[]): WorkoutStep[] {
  return steps.map((s) => ({ ...s }));
}

export function workoutDurationSec(steps: WorkoutStep[]): number {
  return steps.reduce((sum, s) => sum + s.durationSec, 0);
}

export interface WorkoutPosition {
  index: number;
  step: WorkoutStep | null;
  next: WorkoutStep | null;
  elapsedInStepSec: number;
  remainingSec: number;
  finished: boolean;
}

export function workoutAt(steps: WorkoutStep[], elapsedSec: number): WorkoutPosition {
  let acc = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (elapsedSec < acc + step.durationSec) {
      return {
        index: i,
        step,
        next: steps[i + 1] ?? null,
        elapsedInStepSec: Math.floor(elapsedSec - acc),
        remainingSec: Math.ceil(acc + step.durationSec - elapsedSec),
        finished: false,
      };
    }
    acc += step.durationSec;
  }
  return { index: steps.length, step: null, next: null, elapsedInStepSec: 0, remainingSec: 0, finished: true };
}

/** Elapsed target for ERG segment skip (the rider, Dec 23, 2026).
 *  Next = start of next segment (last segment -> workout end).
 *  Prev = start of previous segment (first segment -> 0). At an
 *  exact boundary, Prev goes to the segment before it. */
export function segmentSkipElapsed(
  steps: WorkoutStep[],
  elapsedSec: number,
  direction: 1 | -1,
): number {
  const starts: number[] = [];
  let acc = 0;
  for (const step of steps) { starts.push(acc); acc += step.durationSec; }
  const total = acc;
  if (direction === 1) {
    const next = starts.find((start) => start > elapsedSec);
    return next ?? total;
  }
  const prev = [...starts].reverse().find((start) => start < elapsedSec);
  // Mid-segment: previous segment start, not current restart.
  const pos = workoutAt(steps, elapsedSec);
  if (!pos.finished && pos.index > 0 && elapsedSec > starts[pos.index]!) {
    return starts[pos.index - 1]!;
  }
  return prev ?? 0;
}

export const TEMPLATES: WorkoutProgram[] = [
  {
    name: 'Sweet Spot 2×12',
    steps: parseWorkoutText('- 5m 55%\n- 3m 75%\n- 12m 90% 90rpm\n- 4m 55%\n- 12m 90% 90rpm\n- 5m 50%'),
  },
  {
    name: 'VO2 6×3',
    steps: parseWorkoutText('- 8m 60%\n\n6x\n- 3m 112% 100rpm\n- 3m 55%\n\n- 5m 50%'),
  },
  {
    name: 'Endurance 60',
    steps: parseWorkoutText('- 5m 55%\n- 50m 68% 88rpm\n- 5m 50%'),
  },
  {
    name: 'Over-Unders 3×9',
    steps: parseWorkoutText('- 8m 60%\n\n3x\n- 2m 95%\n- 1m 105%\n- 2m 95%\n- 1m 105%\n- 3m 55%\n\n- 5m 50%'),
  },
];

// ---- Simulated road -------------------------------------------------------

export interface RouteSegment {
  durationSec: number;
  gradientPercent: number;
  name: string;
}

/** Rolling Hills: built-in route, gradient changes every segment. */
export const DEFAULT_ROUTE: RouteSegment[] = [
  { durationSec: 180, gradientPercent: 0.5, name: 'Warm-up flat' },
  { durationSec: 240, gradientPercent: 3.5, name: 'First rise' },
  { durationSec: 180, gradientPercent: -2.5, name: 'Descent' },
  { durationSec: 300, gradientPercent: 6.2, name: 'Main climb' },
  { durationSec: 150, gradientPercent: 1.0, name: 'Ridge' },
  { durationSec: 240, gradientPercent: 8.0, name: 'Steep pitch' },
  { durationSec: 210, gradientPercent: -4.0, name: 'Downhill' },
  { durationSec: 300, gradientPercent: 4.5, name: 'Rolling home' },
];

export function routeDurationSec(route: RouteSegment[]): number {
  return route.reduce((sum, s) => sum + s.durationSec, 0);
}

export function roadSegmentAt(route: RouteSegment[], elapsedSec: number): { index: number; segment: RouteSegment; elapsedInSegmentSec: number } {
  const total = routeDurationSec(route);
  const t = ((elapsedSec % total) + total) % total; // route loops
  let acc = 0;
  for (let i = 0; i < route.length; i++) {
    const segment = route[i]!;
    if (t < acc + segment.durationSec) return { index: i, segment, elapsedInSegmentSec: Math.floor(t - acc) };
    acc += segment.durationSec;
  }
  return { index: 0, segment: route[0]!, elapsedInSegmentSec: 0 };
}

export function roadGradientAt(route: RouteSegment[], elapsedSec: number): number {
  return roadSegmentAt(route, elapsedSec).segment.gradientPercent;
}

export function upcomingGradient(
  route: RouteSegment[],
  elapsedSec: number,
): { gradientPercent: number; inSec: number; name: string } {
  const { index, segment, elapsedInSegmentSec } = roadSegmentAt(route, elapsedSec);
  const next = route[(index + 1) % route.length]!;
  return {
    gradientPercent: next.gradientPercent,
    inSec: segment.durationSec - elapsedInSegmentSec,
    name: next.name,
  };
}

export function clampDifficulty(percent: number): number {
  // Trainer difficulty 0..100% (Zwift semantics; Road Mode A4).
  return Math.min(100, Math.max(0, Math.round(percent)));
}

export function formatClock(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${m}:${String(sec).padStart(2, '0')}`;
}
