import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OP } from '../src/ftms';
import { MockTrainerTransport, TrainerCore } from '../src/trainerCore';
// Telemetry client tests register via this import: package.json scripts
// are an Expo fingerprint source, so the test script cannot gain a file
// mid-runtime without orphaning OTA from the installed build.
import './telemetryTests';
import './connectionTests';

const device = { id: 'mock-kickr', name: 'KICKR CORE (mock)', rssi: -52 };
const opcodes = (mock: MockTrainerTransport) => mock.writes.map((w) => w[0]);

function makeCore(mock: MockTrainerTransport, extra = {}) {
  return new TrainerCore(mock, { ergKeepaliveMs: 0, ...extra });
}

test('connect sequence: request control, start, apply ERG target', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  assert.equal(core.getSnapshot().state, 'controlling');
  assert.deepEqual(opcodes(mock), [
    OP.REQUEST_CONTROL,
    OP.START_RESUME,
    OP.SET_TARGET_POWER,
  ]);
  // Default target 150 W reached the trainer.
  assert.equal(mock.targetWatts, 150);
  // Feature/range reads populated the snapshot.
  const snap = core.getSnapshot();
  assert.equal(snap.features?.power, true);
  assert.equal(snap.features?.simulation, true);
  assert.equal(snap.powerRange?.max, 2000);
  assert.equal(snap.resistanceRange?.max, 100);
  await core.disconnect();
});

test('ERG stepper sends clamped watts', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  await core.setTargetWatts(200);
  assert.equal(mock.targetWatts, 200);
  await core.setTargetWatts(5000); // clamps to range max 2000
  assert.equal(core.getSnapshot().targetWatts, 2000);
  assert.equal(mock.targetWatts, 2000);
  await core.disconnect();
});

test('mode switch applies that mode target immediately', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  await core.setMode('resistance');
  assert.equal(opcodes(mock).at(-1), OP.SET_TARGET_RESISTANCE);
  await core.setTargetResistance(25);
  assert.deepEqual([...(mock.writes.at(-1) ?? [])], [0x04, 250, 0]);
  await core.setMode('grade');
  assert.equal(opcodes(mock).at(-1), OP.SET_SIMULATION);
  await core.setTargetGrade(6);
  // grade 600 = 0x0258 -> 58 02 at bytes 3..4
  const write = mock.writes.at(-1) ?? new Uint8Array();
  assert.deepEqual([write[3], write[4]], [0x58, 0x02]);
  await core.disconnect();
});

test('gear tap in ERG records shared gear state, sends nothing; gears mode sends resistance', async () => {
  // the rider, Dec 23 2026: gear widget clickable in all 3 screens.
  // ERG target watts still rule — selection persists for Free/Road
  // but must not write to the trainer while in ERG.
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device); // default mode: erg, controlling
  const writesBefore = mock.writes.length;
  await core.setGear({ frontIndex: 1, rearIndex: 2 }); // 50x15
  assert.deepEqual(core.getSnapshot().gear, { frontIndex: 1, rearIndex: 2 });
  assert.equal(mock.writes.length, writesBefore, 'no trainer write in ERG');
  assert.equal(mock.targetWatts, 150, 'ERG target untouched');
  await core.setMode('gears');
  assert.equal(opcodes(mock).at(-1), OP.SET_TARGET_RESISTANCE);
  await core.setGear({ frontIndex: 0, rearIndex: 6 }); // 34x28
  assert.deepEqual(core.getSnapshot().gear, { frontIndex: 0, rearIndex: 6 });
  assert.equal(opcodes(mock).at(-1), OP.SET_TARGET_RESISTANCE);
  await core.disconnect();
});

test('targets set while disconnected do not write, apply on connect', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.setTargetWatts(180);
  assert.equal(mock.writes.length, 0);
  await core.connect(device);
  assert.equal(mock.targetWatts, 180);
  await core.disconnect();
});

test('CONTROL_NOT_PERMITTED triggers re-request and one retry', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  mock.denyControlTimes = 1;
  await core.setTargetWatts(220);
  assert.equal(mock.targetWatts, 220);
  // Sequence after connect: set-power (denied), request-control, set-power.
  assert.deepEqual(opcodes(mock).slice(3), [
    OP.SET_TARGET_POWER,
    OP.REQUEST_CONTROL,
    OP.SET_TARGET_POWER,
  ]);
  await core.disconnect();
});

test('silent trainer: command times out instead of hanging', async () => {
  const mock = new MockTrainerTransport();
  mock.silent = true;
  const core = makeCore(mock, { commandTimeoutMs: 60 });
  await assert.rejects(core.connect(device), /did not answer/);
  assert.equal(core.getSnapshot().state, 'error');
  await core.disconnect();
});

test('rapid stepper taps serialize: one outstanding command at a time', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  const before = mock.writes.length;
  await Promise.all([
    core.setTargetWatts(160),
    core.setTargetWatts(170),
    core.setTargetWatts(180),
    core.setTargetWatts(190),
    core.setTargetWatts(200),
  ]);
  assert.equal(mock.writes.length, before + 5);
  assert.equal(mock.targetWatts, 200);
  await core.disconnect();
});

test('indoor bike data stream updates snapshot', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  await new Promise((resolve) => setTimeout(resolve, 700));
  const data = core.getSnapshot().data;
  if (!data) throw new Error('expected indoor bike data in snapshot');
  assert.ok(data.powerW != null && Math.abs(data.powerW - 150) <= 10);
  assert.ok(data.cadenceRpm != null && data.cadenceRpm > 70);
  assert.ok(Math.abs((data.speedKmh ?? 0) - 28.4) < 0.001);
  await core.disconnect();
});

test('trainer-initiated disconnect resets state and stops keepalive', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  mock.simulateDisconnect();
  const snap = core.getSnapshot();
  assert.equal(snap.state, 'idle');
  assert.equal(snap.deviceName, null);
  assert.match(snap.lastError ?? '', /disconnected/i);
});

test('ERG keepalive re-sends target on interval', async () => {
  const mock = new MockTrainerTransport();
  const core = new TrainerCore(mock, { ergKeepaliveMs: 40 });
  await core.connect(device);
  const before = mock.writes.length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(mock.writes.length >= before + 2, 'keepalive fired');
  await core.disconnect();
  const afterDisconnect = mock.writes.length;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(mock.writes.length, afterDisconnect, 'keepalive stopped');
});

test('pause and resume send stop/start and re-apply target', async () => {
  const mock = new MockTrainerTransport();
  const core = makeCore(mock);
  await core.connect(device);
  await core.pause();
  assert.deepEqual([...(mock.writes.at(-1) ?? [])], [OP.STOP_PAUSE, 0x02]);
  await core.resume();
  assert.deepEqual(opcodes(mock).slice(-2), [
    OP.START_RESUME,
    OP.SET_TARGET_POWER,
  ]);
  await core.disconnect();
});
