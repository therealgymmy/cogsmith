// Telemetry stub tests: OSS default is a no-op plugin.
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyError, stubTelemetry } from '../src/telemetry';

test('stub telemetry is disabled and never throws', async () => {
  assert.equal(stubTelemetry.enabled, false);
  stubTelemetry.track({ type: 'session.start' });
  stubTelemetry.heartbeat({ state: 'active' });
  stubTelemetry.flushRollup();
  stubTelemetry.persistNow();
  await stubTelemetry.init();
  await stubTelemetry.flush('test');
});

test('classifyError maps messages to coarse codes', () => {
  assert.equal(classifyError('Bluetooth is powered off'), 'bluetooth_off');
  assert.equal(classifyError('operation timed out'), 'timeout');
  assert.equal(classifyError('something else'), 'unknown');
});
