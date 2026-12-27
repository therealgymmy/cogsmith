// Default telemetry plugin: no-op stub. A builder's real plugin lives
// in local/telemetryPlugin.ts (gitignored); metro.config.js swaps it in.
import { stubTelemetry, type TelemetryEventInput } from './telemetry';

export const telemetry = stubTelemetry;
export function track(_input: TelemetryEventInput): void {}
export function initTelemetry(): void {}
