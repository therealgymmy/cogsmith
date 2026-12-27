import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buttonsMayBeLocked, lockStatus, lockWarningBody, lockWarningTitle,
  parseFirmwareVersion,
} from '../src/logic/firmwareLock';

test('parseFirmwareVersion handles common shapes', () => {
  assert.deepEqual(parseFirmwareVersion('1.3'), { major: 1, minor: 3, patch: 0, raw: '1.3' });
  assert.equal(parseFirmwareVersion('v1.10.2')?.minor, 10);
  assert.equal(parseFirmwareVersion('FW 2.0')?.major, 2);
  assert.equal(parseFirmwareVersion(''), null);
  assert.equal(parseFirmwareVersion(null), null);
  assert.equal(parseFirmwareVersion('unknown'), null);
});

test('lockStatus: 1.3+ locked, below pre-lock, unknown honest', () => {
  assert.equal(lockStatus('1.3'), 'locked-firmware');
  assert.equal(lockStatus('1.3.1'), 'locked-firmware');
  assert.equal(lockStatus('1.10'), 'locked-firmware');
  assert.equal(lockStatus('2.0'), 'locked-firmware');
  assert.equal(lockStatus('1.2.9'), 'pre-lock');
  assert.equal(lockStatus('0.9'), 'pre-lock');
  assert.equal(lockStatus(null), 'unknown');
  assert.equal(lockStatus('garbage'), 'unknown');
});

test('warning copy names firmware only when known', () => {
  assert.match(lockWarningTitle('1.3'), /1\.3/);
  assert.match(lockWarningBody('1.3'), /trainer is not locked/i);
  assert.match(lockWarningBody(null), /could not read/i);
  assert.match(lockWarningBody(null), /may or may not apply/i);
});

test('warning copy never claims a verified daily unlock', () => {
  // Verified Ride V2 fw 1.3.0 kept working many days with no daily
  // unlock; reports elsewhere must stay labelled as reports.
  for (const fw of ['1.3.0', null]) {
    assert.doesNotMatch(lockWarningBody(fw), /every 24 hours|daily unlock is required|requires its own app/i);
    assert.match(lockWarningBody(fw), /report/i);
  }
  assert.match(lockWarningBody('1.3.0'), /no daily unlock|without a daily unlock/i);
});

test('buttonsMayBeLocked: silent from connect', () => {
  const t0 = 1_000_000;
  assert.equal(buttonsMayBeLocked({ connectedAtMs: t0, lastEventAtMs: null, eventCount: 0, nowMs: t0 + 19_000 }), false);
  assert.equal(buttonsMayBeLocked({ connectedAtMs: t0, lastEventAtMs: null, eventCount: 0, nowMs: t0 + 20_000 }), true);
});

test('buttonsMayBeLocked: works ~1min then stops', () => {
  const t0 = 1_000_000;
  const last = t0 + 60_000;
  assert.equal(buttonsMayBeLocked({ connectedAtMs: t0, lastEventAtMs: last, eventCount: 5, nowMs: last + 59_000 }), false);
  assert.equal(buttonsMayBeLocked({ connectedAtMs: t0, lastEventAtMs: last, eventCount: 5, nowMs: last + 60_000 }), true);
});

test('buttonsMayBeLocked: late-ride quiet does not trip', () => {
  const t0 = 1_000_000;
  const last = t0 + 20 * 60_000;
  assert.equal(buttonsMayBeLocked({ connectedAtMs: t0, lastEventAtMs: last, eventCount: 50, nowMs: last + 5 * 60_000 }), false);
});
