/**
 * Zwift Ride firmware 1.3+ controller lock reports (2026).
 *
 * Verified here: Ride V2 on firmware 1.3.0 kept working in Cogsmith
 * many days after last using Zwift — unlocked once, working ever
 * since, no daily unlock needed. Some riders elsewhere report
 * buttons stopping outside Zwift on firmware >= 1.3; that behavior
 * is NOT verified here and must not be stated as fact. Cogsmith
 * does not bypass any lock: it reads the firmware revision when BLE
 * exposes it (Device Information Service 0x180A / 0x2A26) and warns
 * only if buttons actually stop, suggesting Zwift's own pairing.
 */

export interface FirmwareVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

/** Parse "1.3", "v1.3.0", "FW 1.10.2" etc. Null when unparseable. */
export function parseFirmwareVersion(input: string | null | undefined): FirmwareVersion | null {
  if (!input) return null;
  const m = input.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3] ?? 0),
    raw: input.trim(),
  };
}

export function compareFirmware(a: FirmwareVersion, b: FirmwareVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export const LOCK_FIRMWARE: FirmwareVersion = { major: 1, minor: 3, patch: 0, raw: '1.3' };

export type LockStatus = 'locked-firmware' | 'unknown' | 'pre-lock';

/** >= 1.3 is the reported-lock range; unknown stays unknown. */
export function lockStatus(firmware: string | null | undefined): LockStatus {
  const parsed = parseFirmwareVersion(firmware);
  if (!parsed) return 'unknown';
  return compareFirmware(parsed, LOCK_FIRMWARE) >= 0 ? 'locked-firmware' : 'pre-lock';
}

export const UNLOCK_STEPS: string[] = [
  'Open the Zwift app.',
  'Pair the Ride controllers in Zwift.',
  'Quit Zwift everywhere (phone, tablet, computer, Apple TV).',
  'Reconnect here in Cogsmith.',
];

export function lockWarningTitle(firmware: string | null | undefined): string {
  const status = lockStatus(firmware);
  if (status === 'locked-firmware') {
    return `Buttons stopped on Ride firmware ${parseFirmwareVersion(firmware)?.raw}`;
  }
  return 'Buttons stopped — they may need Zwift pairing';
}

export function lockWarningBody(firmware: string | null | undefined): string {
  const status = lockStatus(firmware);
  const lead =
    status === 'locked-firmware'
      ? 'Some riders report buttons stopping outside Zwift on firmware 1.3+, though verified 1.3.0 controllers have kept working many days without a daily unlock. If yours stopped, pairing in Zwift once may help.'
      : 'Some riders report buttons stopping outside Zwift on firmware 1.3+, though that is not verified here. Cogsmith could not read this controller’s firmware, so this may or may not apply. If buttons stopped, pairing in Zwift once may help.';
  return `${lead} The trainer is not locked — only the buttons. Cogsmith does not bypass any lock.`;
}

/**
 * Buttons-stopped pattern, conservative to avoid false claims:
 * - no events at all 20s after connect, or
 * - events arrived only in the first ~2.5 min, then 60s of silence
 *   (the reported "works about a minute, then stops" shape).
 * A rider who simply stops pressing later in a ride does not trip it.
 */
export function buttonsMayBeLocked(args: {
  connectedAtMs: number;
  lastEventAtMs: number | null;
  eventCount: number;
  nowMs: number;
}): boolean {
  const { connectedAtMs, lastEventAtMs, eventCount, nowMs } = args;
  if (eventCount === 0) return nowMs - connectedAtMs >= 20_000;
  if (lastEventAtMs == null) return false;
  const lastWithinEarlyWindow = lastEventAtMs - connectedAtMs <= 150_000;
  const silentLongEnough = nowMs - lastEventAtMs >= 60_000;
  return lastWithinEarlyWindow && silentLongEnough;
}
