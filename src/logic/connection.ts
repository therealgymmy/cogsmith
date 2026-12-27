/**
 * BLE connection setup logic (pure, unit-tested in Node).
 *
 * Why this exists (the rider, 2026-12-21): if the trainer was not seen, the
 * old UI had no way to rescan without restarting the app — the scan had
 * no timeout, the Scan button stayed disabled while "scanning", trainer
 * and controller scans shared one BleManager and overwrote each other,
 * scan errors were swallowed, and nothing was remembered or
 * auto-connected. The coordinator in App.tsx drives scans through these
 * rules; everything decidable without hardware lives here.
 */

export type ConnectionKind = 'trainer' | 'controller';

/**
 * The single Scan button's targets (the rider, Dec 21, 2026): one tap scans
 * for BOTH the trainer and the controller and auto-connects each as it
 * is detected. There are no per-device scan buttons anywhere in the UI;
 * internally the coordinator still scans sequentially (shared
 * BleManager), trainer first, then controller.
 */
export const SCAN_KINDS: ConnectionKind[] = ['trainer', 'controller'];

export type ConnectionPhase =
  | 'searching'
  | 'found'
  | 'connecting'
  | 'connected'
  | 'notfound'
  | 'error';

export interface RememberedDevice {
  id: string;
  name: string;
}

export interface ConnectionCandidate {
  id: string;
  name: string;
  rssi: number | null;
}

/** One scan attempt per device; after this, notfound/found + Scan again. */
export const SCAN_TIMEOUT_MS = 12_000;
/**
 * After the first auto-connectable candidate appears, wait this long for
 * a remembered device (or a better candidate) to show up before
 * connecting — remembered always wins, but it may advertise a beat later.
 */
export const SCAN_FOUND_GRACE_MS = 1_500;
/** Auto-connect gets the initial attempt plus exactly one retry. */
export const AUTO_CONNECT_MAX_ATTEMPTS = 2;
export const AUTO_CONNECT_RETRY_DELAY_MS = 1_000;

export function deviceKindLabel(kind: ConnectionKind): string {
  return kind === 'trainer' ? 'Trainer' : 'Ride controller';
}

/**
 * Validate a persisted / candidate device identity. IDs are BLE
 * peripheral identifiers (iOS UUID, Android MAC, mock ids in tests);
 * anything with whitespace/control characters or absurd length is
 * rejected rather than persisted or connected to.
 */
export function sanitizeRememberedDevice(
  raw: unknown,
  fallbackName = 'Remembered device',
): RememberedDevice | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { id?: unknown; name?: unknown };
  if (typeof r.id !== 'string') return null;
  const id = r.id.trim();
  if (id.length === 0 || id.length > 128) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(id)) return null;
  const rawName = typeof r.name === 'string' ? r.name : '';
  const name = rawName
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return { id, name: name || fallbackName };
}

export interface PickOptions {
  /**
   * Strict-remembered: only the remembered device may be picked.
   * Without this, a missing remembered device falls back to the
   * single-candidate rule so a replaced trainer can still be found.
   */
  strictRemembered?: boolean;
}

/**
 * Which found device (if any) may be connected without asking the rider?
 * Brand-neutral: remembered id first; otherwise a single candidate
 * only. Several candidates are ambiguous (any brand) and stay as
 * tappable device cards for the rider to pick.
 * Returns null when the choice is ambiguous or nothing was found.
 */
export function pickAutoConnectDevice(
  kind: ConnectionKind,
  candidates: ConnectionCandidate[],
  remembered: RememberedDevice | null,
  options: PickOptions = {},
): ConnectionCandidate | null {
  const byId = new Map<string, ConnectionCandidate>();
  for (const candidate of candidates) {
    const clean = sanitizeRememberedDevice(candidate);
    if (!clean) continue;
    const normalized: ConnectionCandidate = {
      id: clean.id,
      name: candidate.name,
      rssi: candidate.rssi,
    };
    const previous = byId.get(clean.id);
    if (!previous || (normalized.rssi ?? -999) > (previous.rssi ?? -999)) {
      byId.set(clean.id, normalized);
    }
  }
  const unique = [...byId.values()];
  if (remembered) {
    const match = unique.find((c) => c.id === remembered.id);
    if (match) return match;
    if (options.strictRemembered) return null;
  } else if (options.strictRemembered) {
    return null;
  }
  void kind;
  if (unique.length === 1) return unique[0] ?? null;
  return null;
}

export type ConnectionIssue =
  | 'bluetooth-off'
  | 'permission'
  | 'unsupported'
  | 'not-found'
  | 'zwift-holding'
  | 'connect-failed'
  | 'unknown';

export function classifyConnectionIssue(message: string | null | undefined): ConnectionIssue {
  const m = (message ?? '').toLowerCase();
  if (!m) return 'unknown';
  if (m.includes('permission') || m.includes('unauthorized') || m.includes('not authorized')) {
    return 'permission';
  }
  if (m.includes('unsupported') || m.includes('not supported')) return 'unsupported';
  if (
    m.includes('bluetooth is off') ||
    m.includes('powered off') ||
    m.includes('did not turn on') ||
    m.includes('bluetooth off')
  ) {
    return 'bluetooth-off';
  }
  if (m.includes('zwift') && (m.includes('holding') || m.includes('connected to'))) {
    return 'zwift-holding';
  }
  if (m.includes('not found') || m.includes('no trainer') || m.includes('no controller')) {
    return 'not-found';
  }
  if (m.includes('connect') || m.includes('disconnected') || m.includes('timed out') || m.includes('timeout')) {
    return 'connect-failed';
  }
  return 'unknown';
}

/**
 * Plain-language next step for every non-connected phase. The Zwift
 * case matters most in practice: a trainer/controller already held by
 * Zwift (or another app/device) will not advertise or accept a second
 * BLE connection, which looks exactly like "cannot see the trainer".
 */
export function connectionGuidance(
  kind: ConnectionKind,
  phase: ConnectionPhase,
  errorMessage?: string | null,
  foundCount = 0,
): string | null {
  const label = deviceKindLabel(kind);
  if (phase === 'connected') return null;
  if (phase === 'searching') {
    return `Searching… ${SCAN_TIMEOUT_MS / 1000}s max. Wake it.`;
  }
  if (phase === 'found') {
    return foundCount > 1 ? `Found ${foundCount} — tap one in Settings.` : 'Found — connecting…';
  }
  if (phase === 'connecting') return 'Connecting…';
  const issue = phase === 'notfound' ? 'not-found' : classifyConnectionIssue(errorMessage);
  switch (issue) {
    case 'permission':
      return 'Bluetooth denied. iOS Settings > Cogsmith > Bluetooth, then tap Scan.';
    case 'bluetooth-off':
      return 'Bluetooth is off. Turn it on, tap Scan.';
    case 'unsupported':
      return 'Bluetooth LE unsupported here.';
    case 'zwift-holding':
      return 'Zwift is holding it. Quit Zwift, tap Scan.';
    case 'not-found':
      return kind === 'trainer'
        ? 'Pedal to wake · quit Zwift · tap Scan'
        : 'Press button to wake · quit Zwift · tap Scan';
    case 'connect-failed':
      return kind === 'trainer'
        ? 'Connect failed. Wake trainer, quit Zwift, tap Scan.'
        : 'Connect failed. Wake it, quit Zwift, tap Scan.';
    default:
      return errorMessage ? `${label} failed. Tap Scan.` : `${label} not connected. Tap Scan.`;
  }
}

export function connectionPhaseLabel(phase: ConnectionPhase, foundCount = 0): string {
  switch (phase) {
    case 'searching':
      return 'Searching…';
    case 'found':
      return foundCount > 1 ? `Found ${foundCount}` : 'Found';
    case 'connecting':
      return 'Connecting…';
    case 'connected':
      return 'Connected';
    case 'notfound':
      return 'Not found';
    case 'error':
      return 'Error';
  }
}

/** Map a core snapshot state (+ scan outcome) onto a UI phase. */
export function deriveConnectionPhase(input: {
  coreState: string;
  foundCount?: number;
  timedOut?: boolean;
}): ConnectionPhase {
  const foundCount = input.foundCount ?? 0;
  if (input.coreState === 'connected' || input.coreState === 'controlling') return 'connected';
  if (input.coreState === 'connecting') return 'connecting';
  if (input.coreState === 'scanning') return foundCount > 0 ? 'found' : 'searching';
  if (input.coreState === 'error') return 'error';
  // idle: a finished scan with candidates is "found" (tap a card);
  // otherwise nothing is connected/found yet.
  if (foundCount > 0) return 'found';
  return 'notfound';
}

/**
 * Manual-disconnect suppression: if the rider disconnects a device on
 * purpose, foreground auto-connect must not immediately undo that for
 * the rest of the session. Tapping the single Scan button clears it.
 */
export interface ManualDisconnectSuppression {
  trainer: boolean;
  controller: boolean;
}

export const NO_SUPPRESSION: ManualDisconnectSuppression = {
  trainer: false,
  controller: false,
};

export function suppressAutoConnect(
  state: ManualDisconnectSuppression,
  kind: ConnectionKind,
): ManualDisconnectSuppression {
  return { ...state, [kind]: true };
}

export function clearAutoConnectSuppression(
  state: ManualDisconnectSuppression,
  kind?: ConnectionKind,
): ManualDisconnectSuppression {
  if (!kind) return { ...NO_SUPPRESSION };
  return { ...state, [kind]: false };
}

export function shouldAutoConnect(
  kind: ConnectionKind,
  suppression: ManualDisconnectSuppression,
  connected: boolean,
): boolean {
  return !connected && !suppression[kind];
}

/**
 * Which scan, if any, the UI may claim is running. A scan banner for a
 * device that is already connected is always stale (field screenshot
 * Dec 26, 2026: "Scanning ride controller..." over Connected +
 * Firmware 1.3.0) — the coordinator's scanningKind is only cleared
 * when its scan wait settles, and a connect by another path (manual
 * tap, queued setup) can land first. Derive visibility from live
 * connection state, never from the coordinator flag alone.
 */
export function visibleScanningKind(
  scanning: ConnectionKind | null,
  trainerConnected: boolean,
  controllerConnected: boolean,
): ConnectionKind | null {
  if (!scanning) return null;
  if (scanning === 'trainer' && trainerConnected) return null;
  if (scanning === 'controller' && controllerConnected) return null;
  return scanning;
}
