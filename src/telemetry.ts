/**
 * Telemetry interface + no-op stub.
 *
 * The open-source tree ships NO telemetry implementation: no endpoint,
 * no network code, no credentials. App code calls track() everywhere;
 * by default it does nothing.
 *
 * Builders who want telemetry implement TelemetryPlugin in
 * local/telemetryPlugin.ts (gitignored, never committed) exporting
 * `telemetry`, `track`, and `initTelemetry`. metro.config.js resolves
 * './telemetryPlugin' to that file when present, else to the stub.
 * See README "Telemetry plugin" for the contract and event schema.
 */

export type Severity = 'debug' | 'info' | 'warn' | 'error';
export type PropValue = string | number | boolean;

export interface TelemetryEventInput {
  type: string;
  ts?: string;
  severity?: Severity;
  screen?: string;
  action?: string;
  outcome?: string;
  durationMs?: number;
  props?: Record<string, PropValue>;
}

export interface TelemetryPlugin {
  enabled: boolean;
  track(input: TelemetryEventInput): void;
  init(): Promise<void>;
  flush(reason: string): Promise<void>;
  heartbeat(props: Record<string, PropValue>): void;
  flushRollup(): void;
  persistNow(): void;
}

/** No-op plugin: the default in every build without a local plugin. */
export const stubTelemetry: TelemetryPlugin = {
  enabled: false,
  track() {},
  async init() {},
  async flush() {},
  heartbeat() {},
  flushRollup() {},
  persistNow() {},
};

/** Map a raw error message to a coarse, privacy-safe code. */
export function classifyError(message: string): string {
  const m = message.toLowerCase();
  if (m.includes('did not answer') || m.includes('timeout') || m.includes('timed out')) return 'timeout';
  if (m.includes('control not permitted') || m.includes('not permitted')) return 'control_not_permitted';
  if (m.includes('permission') || m.includes('unauthorized')) return 'permission';
  if (m.includes('unsupported') || m.includes('not supported')) return 'unsupported';
  if (m.includes('not found')) return 'not_found';
  if (m.includes('bluetooth') && (m.includes('off') || m.includes('did not turn on'))) return 'bluetooth_off';
  if (m.includes('powered off')) return 'bluetooth_off';
  if (m.includes('disconnected') || m.includes('not connected')) return 'disconnected';
  if (m.includes('rejected command')) return 'command_rejected';
  if (m.includes('cancel')) return 'cancelled';
  return 'unknown';
}

/** Round a measurement to a coarse bucket (privacy-safe props). */
export function bucket(value: number, size: number): number {
  return Math.round(value / size) * size;
}
