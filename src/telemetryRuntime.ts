/**
 * Telemetry entry point for app code. Delegates to the telemetry
 * plugin: local/telemetryPlugin.ts when a builder provides one
 * (gitignored), otherwise the no-op stub. See src/telemetry.ts.
 */
export { telemetry, track, initTelemetry } from './telemetryPlugin';
