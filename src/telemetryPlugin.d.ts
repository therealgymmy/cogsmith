// Resolved by metro.config.js to local/telemetryPlugin.ts when present,
// else src/telemetryPlugin.stub.ts. This declaration is the contract.
import type { TelemetryEventInput, TelemetryPlugin } from './telemetry';
export declare const telemetry: TelemetryPlugin;
export declare function track(input: TelemetryEventInput): void;
export declare function initTelemetry(): void;
