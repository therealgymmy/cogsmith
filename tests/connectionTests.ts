import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUTO_CONNECT_MAX_ATTEMPTS,
  clearAutoConnectSuppression,
  classifyConnectionIssue,
  connectionGuidance,
  connectionPhaseLabel,
  deriveConnectionPhase,
  NO_SUPPRESSION,
  pickAutoConnectDevice,
  sanitizeRememberedDevice,
  SCAN_KINDS,
  SCAN_TIMEOUT_MS,
  shouldAutoConnect,
  suppressAutoConnect,
  visibleScanningKind,
} from '../src/logic/connection';
import { sanitizeSettings } from '../src/settings';
import { MockTrainerTransport, TrainerCore, type FoundDevice } from '../src/trainerCore';
import { ControllerCore, MockControllerTransport } from '../src/controllerCore';

// Registered via trainerCore.test.ts import: package.json scripts are an
// Expo fingerprint source, so the test script cannot gain a file
// mid-runtime without orphaning OTA from the installed build.

const kickr = { id: 'kickr-1', name: 'KICKR CORE 1234', rssi: -60 };
const otherTrainer = { id: 'trainer-2', name: 'TACX NEO', rssi: -40 };
const controllerA = { id: 'ride-left-1', name: 'Zwift SF2', rssi: -50 };
const controllerB = { id: 'ride-left-2', name: 'Zwift SF2', rssi: -45 };

test('connection: scan timeout is 12s and auto-connect retries once', () => {
  assert.equal(SCAN_TIMEOUT_MS, 12_000);
  assert.equal(AUTO_CONNECT_MAX_ATTEMPTS, 2);
});

test('connection: single Scan button targets trainer and controller together', () => {
  // the rider, Dec 21, 2026: one Scan button, no per-device scan buttons;
  // it must cover both devices so both auto-connect from one tap.
  assert.deepEqual(SCAN_KINDS, ['trainer', 'controller']);
  const guidance = connectionGuidance('trainer', 'notfound') ?? '';
  assert.match(guidance, /tap Scan/);
  assert.doesNotMatch(guidance, /Rescan/);
});

test('connection: phases derive from core state and scan outcome', () => {
  assert.equal(deriveConnectionPhase({ coreState: 'scanning', foundCount: 0 }), 'searching');
  assert.equal(deriveConnectionPhase({ coreState: 'scanning', foundCount: 2 }), 'found');
  assert.equal(deriveConnectionPhase({ coreState: 'connecting' }), 'connecting');
  assert.equal(deriveConnectionPhase({ coreState: 'connected' }), 'connected');
  assert.equal(deriveConnectionPhase({ coreState: 'controlling' }), 'connected');
  assert.equal(deriveConnectionPhase({ coreState: 'error' }), 'error');
  assert.equal(deriveConnectionPhase({ coreState: 'idle', foundCount: 0, timedOut: true }), 'notfound');
  assert.equal(deriveConnectionPhase({ coreState: 'idle', foundCount: 2, timedOut: true }), 'found');
  assert.equal(connectionPhaseLabel('notfound'), 'Not found');
  assert.equal(connectionPhaseLabel('found', 3), 'Found 3');
});

test('connection: remembered device sanitize rejects junk, trims names', () => {
  assert.deepEqual(
    sanitizeRememberedDevice({ id: '  ABC-123  ', name: '  KICKR   CORE  ' }),
    { id: 'ABC-123', name: 'KICKR CORE' },
  );
  assert.deepEqual(sanitizeRememberedDevice({ id: 'AA:BB:CC', name: '' }, 'Trainer'), {
    id: 'AA:BB:CC',
    name: 'Trainer',
  });
  for (const bad of [
    null,
    'kickr',
    {},
    { id: '', name: 'x' },
    { id: 'has space', name: 'x' },
    { id: 'x'.repeat(129), name: 'x' },
    { id: 42, name: 'x' },
    { id: '-leading-dash', name: 'x' },
  ]) {
    assert.equal(sanitizeRememberedDevice(bad), null, JSON.stringify(bad));
  }
});

test('connection: settings sanitize persists remembered, drops invalid', () => {
  const s = sanitizeSettings({
    ftp: 250,
    programs: [],
    rememberedTrainer: { id: 'kickr-1', name: 'KICKR CORE' },
    rememberedController: { id: 'bad id', name: 'Zwift SF2' },
  });
  assert.equal(s.ftp, 250);
  assert.deepEqual(s.rememberedTrainer, { id: 'kickr-1', name: 'KICKR CORE' });
  assert.equal(s.rememberedController, null);
  // Old settings files (no remembered fields) still load.
  const old = sanitizeSettings({ ftp: 200, programs: [] });
  assert.equal(old.rememberedTrainer, null);
  assert.equal(old.rememberedController, null);
  // Difficulty: default 50% (the rider, Dec 23, 2026). Pre-migration
  // settings (no difficultyV2 marker) reset to 50 once, whatever was
  // persisted under the old 100% default; after migration a saved
  // choice persists and out-of-range clamps.
  assert.equal(old.difficulty, 50);
  assert.equal(sanitizeSettings({ difficulty: 100 }).difficulty, 50);
  assert.equal(sanitizeSettings({ difficulty: 65, difficultyV2: true }).difficulty, 65);
  assert.equal(sanitizeSettings({ difficulty: 140, difficultyV2: true }).difficulty, 100);
  assert.equal(sanitizeSettings({ difficulty: 'x', difficultyV2: true }).difficulty, 50);
  assert.equal(sanitizeSettings({ difficulty: 65 }).difficultyV2, true);
});

test('connection: auto-connect pick — remembered first, then single only (brand-neutral)', () => {
  const remembered = { id: 'trainer-2', name: 'TACX NEO' };
  // Remembered beats a stronger KICKR.
  assert.equal(pickAutoConnectDevice('trainer', [kickr, otherTrainer], remembered)?.id, 'trainer-2');
  // Single trainer / single controller.
  assert.equal(pickAutoConnectDevice('trainer', [otherTrainer], null)?.id, 'trainer-2');
  assert.equal(pickAutoConnectDevice('controller', [controllerA], null)?.id, 'ride-left-1');
  // Several trainers: ambiguous regardless of brand/signal — rider picks.
  assert.equal(pickAutoConnectDevice('trainer', [otherTrainer, kickr], null), null);
  const kickrStrong = { id: 'kickr-2', name: 'KICKR CORE 9999', rssi: -35 };
  assert.equal(pickAutoConnectDevice('trainer', [kickr, kickrStrong], null), null);
  assert.equal(
    pickAutoConnectDevice('trainer', [otherTrainer, { id: 't3', name: 'ELITE', rssi: -50 }], null),
    null,
  );
  assert.equal(pickAutoConnectDevice('controller', [controllerA, controllerB], null), null);
  assert.equal(pickAutoConnectDevice('trainer', [], null), null);
  // Remembered missing: fallback allowed normally, never when strict.
  assert.equal(pickAutoConnectDevice('trainer', [kickr], remembered)?.id, 'kickr-1');
  assert.equal(
    pickAutoConnectDevice('trainer', [kickr], remembered, { strictRemembered: true }),
    null,
  );
  assert.equal(pickAutoConnectDevice('controller', [controllerA], null, { strictRemembered: true }), null);
  // Duplicate advertisements collapse to one candidate.
  assert.equal(pickAutoConnectDevice('controller', [controllerA, controllerA], null)?.id, 'ride-left-1');
});

test('connection: guidance covers BLE off, permission, not found, Zwift holding', () => {
  assert.match(connectionGuidance('trainer', 'error', 'Bluetooth is off') ?? '', /Bluetooth is off/);
  assert.match(
    connectionGuidance('trainer', 'error', 'Bluetooth permission denied') ?? '',
    /Settings > Cogsmith > Bluetooth/,
  );
  const notFound = connectionGuidance('trainer', 'notfound') ?? '';
  assert.match(notFound, /Pedal to wake/);
  assert.match(notFound, /Zwift/);
  assert.match(notFound, /tap Scan/);
  const controllerNotFound = connectionGuidance('controller', 'notfound') ?? '';
  assert.match(controllerNotFound, /wake/i);
  assert.match(controllerNotFound, /Zwift/);
  assert.match(
    connectionGuidance('trainer', 'error', 'Zwift is holding the trainer') ?? '',
    /quit Zwift/i,
  );
  assert.match(connectionGuidance('trainer', 'searching') ?? '', /12s/);
  assert.equal(connectionGuidance('trainer', 'connected'), null);
  assert.equal(classifyConnectionIssue('Bluetooth powered off'), 'bluetooth-off');
  assert.equal(classifyConnectionIssue('unauthorized'), 'permission');
  assert.equal(classifyConnectionIssue('device not found'), 'not-found');
});

test('connection: manual disconnect suppresses auto-connect until Scan', () => {
  let suppression = { ...NO_SUPPRESSION };
  assert.equal(shouldAutoConnect('trainer', suppression, false), true);
  assert.equal(shouldAutoConnect('trainer', suppression, true), false);
  suppression = suppressAutoConnect(suppression, 'trainer');
  assert.equal(shouldAutoConnect('trainer', suppression, false), false);
  // Other device is unaffected.
  assert.equal(shouldAutoConnect('controller', suppression, false), true);
  // Manual Scan clears suppression (per-kind clearing still supported).
  suppression = suppressAutoConnect(suppression, 'controller');
  suppression = clearAutoConnectSuppression(suppression, 'trainer');
  assert.equal(shouldAutoConnect('trainer', suppression, false), true);
  assert.equal(shouldAutoConnect('controller', suppression, false), false);
  suppression = clearAutoConnectSuppression(suppression);
  assert.equal(shouldAutoConnect('controller', suppression, false), true);
});

test('connection: scan error callback surfaces to core and caller, Scan recovers', async () => {
  class FlakyTrainerTransport extends MockTrainerTransport {
    failNextScan = true;
    lateError: ((error: Error) => void) | null = null;
    async scan(
      onDevice: (device: FoundDevice) => void,
      onError?: (error: Error) => void,
    ): Promise<void> {
      this.lateError = onError ?? null;
      if (this.failNextScan) {
        this.failNextScan = false;
        onError?.(new Error('Bluetooth is off. Turn it on in Control Centre, then tap Scan.'));
        return;
      }
      onDevice({ id: 'mock-kickr', name: 'KICKR CORE (mock)', rssi: -52 });
    }
  }
  const transport = new FlakyTrainerTransport();
  const core = new TrainerCore(transport, { ergKeepaliveMs: 0 });
  const errors: string[] = [];
  await core.startScan(() => {}, (e) => errors.push(e.message));
  assert.equal(core.getSnapshot().state, 'error');
  assert.match(errors[0] ?? '', /Bluetooth is off/);
  // Scan again without restarting anything: scan works again.
  const found: string[] = [];
  await core.startScan((d) => found.push(d.id), (e) => errors.push(e.message));
  assert.equal(core.getSnapshot().state, 'scanning');
  assert.deepEqual(found, ['mock-kickr']);
  core.stopScan();
  assert.equal(core.getSnapshot().state, 'idle');
  // Late scan error after stop must not clobber state.
  transport.lateError?.(new Error('Bluetooth is off'));
  assert.equal(core.getSnapshot().state, 'idle');
  assert.equal(errors.length, 1);
});

test('connection: controller scan error surfaces, late error ignored after stop', async () => {
  class FlakyControllerTransport extends MockControllerTransport {
    lateError: ((error: Error) => void) | null = null;
    async scan(
      _onDevice: (device: FoundDevice) => void,
      onError?: (error: Error) => void,
    ): Promise<void> {
      this.lateError = onError ?? null;
      onError?.(new Error('Bluetooth permission denied. Enable it in Settings > Cogsmith > Bluetooth, then tap Scan.'));
    }
  }
  const transport = new FlakyControllerTransport();
  const core = new ControllerCore(transport);
  const errors: string[] = [];
  await core.startScan(() => {}, (e) => errors.push(e.message));
  assert.equal(core.getSnapshot().state, 'error');
  assert.match(errors[0] ?? '', /permission denied/);
  core.stopScan();
  transport.lateError?.(new Error('Bluetooth permission denied'));
  assert.equal(errors.length, 1);
  assert.equal(core.getSnapshot().state, 'error');
});

test('connection: rescan never clobbers a live controller (Dec 26 bug)', async () => {
  process.env.EXPO_PUBLIC_MOCK_FIRMWARE = '1.2.0';
  process.env.EXPO_PUBLIC_MOCK_BATTERY = '73';
  const transport = new MockControllerTransport();
  const core = new ControllerCore(transport);
  await core.connect(controllerA);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(core.getSnapshot().state, 'connected');
  assert.equal(core.getSnapshot().handshakeOk, true);
  assert.equal(core.getSnapshot().firmwareVersion, '1.2.0');
  assert.equal(core.getSnapshot().batteryLevel, 73);
  // A later scan attempt (auto-connect race / Scan tap) must not turn a
  // working controller into scanning -> idle while buttons still work.
  await core.startScan(() => {});
  assert.equal(core.getSnapshot().state, 'connected');
  core.stopScan();
  assert.equal(core.getSnapshot().state, 'connected');
  assert.equal(core.getSnapshot().firmwareVersion, '1.2.0');
  transport.simulatePress('SHIFT_UP_R');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(core.getSnapshot().state, 'connected');
  assert.ok(core.getSnapshot().eventCount > 0);
  delete process.env.EXPO_PUBLIC_MOCK_FIRMWARE;
  delete process.env.EXPO_PUBLIC_MOCK_BATTERY;
  await core.disconnect();
  assert.equal(core.getSnapshot().handshakeOk, false);
  assert.equal(core.getSnapshot().firmwareVersion, null);
  assert.equal(core.getSnapshot().batteryLevel, null);
});

test('connection: rescan never clobbers a live trainer', async () => {
  const mock = new MockTrainerTransport();
  const core = new TrainerCore(mock, { ergKeepaliveMs: 0 });
  await core.connect(kickr);
  assert.equal(core.getSnapshot().state, 'controlling');
  await core.startScan(() => {});
  assert.equal(core.getSnapshot().state, 'controlling');
  core.stopScan();
  assert.equal(core.getSnapshot().state, 'controlling');
  await core.disconnect();
});

test('connection: scanning banner never shows for a connected device', () => {
  // Field screenshot Dec 26, 2026: "Scanning ride controller..."
  // banner while controller showed Connected + Firmware 1.3.0.
  assert.equal(visibleScanningKind('controller', true, true), null);
  assert.equal(visibleScanningKind('trainer', true, false), null);
  assert.equal(visibleScanningKind('controller', true, false), 'controller');
  assert.equal(visibleScanningKind('trainer', false, true), 'trainer');
  assert.equal(visibleScanningKind(null, true, true), null);
});
