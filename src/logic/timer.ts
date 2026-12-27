/**
 * Ride clock (the rider Dec 20, 2026): never auto-counts. App start and
 * tab/program switches land stopped at 0:00; only an explicit Start
 * begins counting. Reset returns to 0:00 stopped.
 */
export interface RideTimer {
  elapsedSec: number;
  running: boolean;
  /** Monotonic anchor (performance.now ms) + elapsed at anchor.
   * Elapsed is DERIVED from these, never tick-counted, so background
   * suspension / JS stalls cannot drift the ride clock. */
  anchorMs?: number | null;
  anchorElapsedSec?: number;
}

export const INITIAL_TIMER: RideTimer = { elapsedSec: 0, running: false };

export function startTimer(t: RideTimer, nowMs = 0): RideTimer {
  return { ...t, running: true, anchorMs: nowMs, anchorElapsedSec: t.elapsedSec };
}

/** Derive elapsed from the monotonic anchor. Idempotent; safe on
 * foreground after suspension — catches up in one step. */
export function reconcileTimer(t: RideTimer, nowMs: number): RideTimer {
  if (!t.running || t.anchorMs == null) return t;
  const derived = Math.floor((t.anchorElapsedSec ?? t.elapsedSec) + Math.max(0, nowMs - t.anchorMs) / 1000);
  return derived === t.elapsedSec ? t : { ...t, elapsedSec: Math.max(t.elapsedSec, derived) };
}

export function pauseTimer(t: RideTimer, nowMs = 0): RideTimer {
  const r = nowMs ? reconcileTimer(t, nowMs) : t;
  return { ...r, running: false, anchorMs: null };
}

export function toggleTimer(t: RideTimer, nowMs = 0): RideTimer {
  return t.running ? pauseTimer(t, nowMs) : startTimer(t, nowMs);
}

/** Seek (segment skip): re-anchor at target so derivation continues. */
export function seekTimer(t: RideTimer, targetSec: number, nowMs = 0): RideTimer {
  return { ...t, elapsedSec: targetSec, anchorMs: t.running ? nowMs : null, anchorElapsedSec: targetSec };
}

export function resetTimer(): RideTimer {
  return { elapsedSec: 0, running: false };
}

/** Switching mode/program starts from scratch, stopped. */
export function timerForNewMode(): RideTimer {
  return resetTimer();
}

export function tickTimer(t: RideTimer, nowMs?: number): RideTimer {
  if (!t.running) return t;
  if (nowMs != null && t.anchorMs != null) return reconcileTimer(t, nowMs);
  // Running without an anchor (legacy/demo state): re-anchor at the
  // current elapsed instead of +1 per tick — the interval is 250ms,
  // so tick-counting here ran the clock at 4x speed.
  if (nowMs != null) return startTimer(t, nowMs);
  return { ...t, elapsedSec: t.elapsedSec + 1 };
}

export function timerButtonLabel(t: RideTimer): string {
  if (t.running) return '❚❚ Pause';
  return t.elapsedSec > 0 ? '▶ Resume' : '▶ Start';
}

/**
 * Road route-selection start button (the rider Dec 24, 2026): just "Start".
 * The selected route's title used to be appended, which shrank the
 * button font to fit; the route name stays visible in the list row
 * and elevation preview, and in the button's accessibility label.
 */
export function roadStartButtonLabel(): string {
  return 'Start';
}
