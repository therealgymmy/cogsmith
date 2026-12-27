import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actionForButton,
  ButtonEdgeDetector,
  decodeKeyPadStatus,
  encodeKeyPadStatus,
  applyGearShift,
  CASSETTE_COGS,
  CHAINRINGS,
  DEFAULT_GEAR,
  gearLabel,
  gearRatio,
  estimatedFreeWatts,
  FREE_MAX_WATTS_90,
  FREE_RESISTANCE_MAX,
  freeTargetWatts90,
  gearResistance,
  isCrossChained,
  classifyControllerAdvertisement,
  isRideLeft,
  isZwiftServiceUuid,
  resolveZwiftCharacteristics,
  parseManufacturerData,
  unknownPressedMask,
} from '../src/zwift';
import { ControllerCore, MockControllerTransport } from '../src/controllerCore';
import {
  clampFtp, expandWorkout, parseWorkoutText, roadGradientAt,
  serializeWorkout, targetWattsForStep, TEMPLATES, upcomingGradient,
  segmentSkipElapsed, workoutAt, workoutDurationSec, DEFAULT_ROUTE,
} from '../src/logic/training';
import { MockTrainerTransport, TrainerCore } from '../src/trainerCore';
import { estimatedRoadWatts, roadTrainerGrade } from '../src/logic/road';
import { resolveModeAction } from '../src/logic/modeActions';
import { OP } from '../src/ftms';
import {
  INITIAL_TIMER, pauseTimer, reconcileTimer, resetTimer, roadStartButtonLabel, seekTimer, startTimer,
  tickTimer, timerButtonLabel, timerForNewMode, toggleTimer,
} from '../src/logic/timer';

test('decodes makinolo example: left arrow pressed', () => {
  const hex = '2308feffffff0f12180a04080010000a04080110000a04080210000a0408031000';
  const bytes = new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  const event = decodeKeyPadStatus(bytes);
  assert.ok(event);
  assert.deepEqual(event.pressed, ['LEFT']);
  assert.equal(event.analog[0], 0);
  assert.equal(event.analog[1], 0);
});

test('round-trips shift buttons and analog levers', () => {
  const event = decodeKeyPadStatus(encodeKeyPadStatus(['SHIFT_UP_R'], { 0: -55, 1: 80 }));
  assert.ok(event);
  assert.deepEqual(event.pressed, ['SHIFT_UP_R']);
  assert.equal(event.analog[0], -55);
  assert.equal(event.analog[1], 80);
});

test('rejects non-keypad and malformed messages', () => {
  assert.equal(decodeKeyPadStatus(new Uint8Array([0x19, 0x08, 0x00])), null);
  assert.equal(decodeKeyPadStatus(new Uint8Array([0x23, 0x08, 0xff])), null);
  assert.equal(decodeKeyPadStatus(new Uint8Array([])), null);
});

test('manufacturer data identifies Ride Left (8) not Right (7)', () => {
  assert.deepEqual(parseManufacturerData(new Uint8Array([0x4a, 0x09, 8, 0x11, 0x22])), {
    manufacturerId: 0x094a,
    deviceId: 8,
  });
  assert.equal(isRideLeft(new Uint8Array([0x4a, 0x09, 8, 0, 0])), true);
  assert.equal(isRideLeft(new Uint8Array([0x4a, 0x09, 7, 0, 0])), false);
});

test('controller advertisement classifier: every shape Dec 27, 2026 could hide', () => {
  const mfr = (code: number, id = 0x094a) =>
    new Uint8Array([id & 0xff, (id >> 8) & 0xff, code, 0x11, 0x22]);
  const cases: Array<[string, Parameters<typeof classifyControllerAdvertisement>[0], boolean, string]> = [
    // Proven shape: Zwift SF2 + Ride Left code + FC82 advertised.
    ['sf2-left', { name: 'Zwift SF2', manufacturerData: mfr(8), serviceUUIDs: ['fc82'] }, true, 'mfr-ride-left'],
    // Right controller must never be connected directly.
    ['sf2-right', { name: 'Zwift SF2', manufacturerData: mfr(7), serviceUUIDs: ['fc82'] }, false, 'ride-right'],
    // Renamed advertisement, service hidden, no manufacturer data:
    // the old OS-level service filter never delivered this packet.
    ['ride-di-hidden', { name: 'Zwift Ride DI', manufacturerData: null, serviceUUIDs: null }, true, 'name-ride-di'],
    // Renamed + renumbered manufacturer code.
    ['ride-di-renumbered', { name: 'Zwift Ride DI', manufacturerData: mfr(9), serviceUUIDs: [] }, true, 'name-ride-di'],
    // Renamed combined advertisement carrying the legacy right code.
    ['ride-di-right-code', { name: 'Zwift Ride DI', manufacturerData: mfr(7), serviceUUIDs: [] }, true, 'name-ride-di'],
    // SF2 name with renumbered code, service hidden.
    ['sf2-renumbered', { name: 'Zwift SF2', manufacturerData: mfr(12), serviceUUIDs: [] }, true, 'name-zwift-mfr-renumbered'],
    // Name only (manufacturer data absent from this packet).
    ['sf2-name-only', { name: 'Zwift SF2', manufacturerData: null, serviceUUIDs: null }, true, 'name-zwift-no-mfr'],
    // No name in this packet, Left code present.
    ['left-no-name', { name: null, manufacturerData: mfr(8), serviceUUIDs: null }, true, 'mfr-ride-left'],
    // Zwift service + Zwift manufacturer, unknown code, no name yet.
    ['service-mfr', { name: null, manufacturerData: mfr(12), serviceUUIDs: ['0000fc82-0000-1000-8000-00805f9b34fb'] }, true, 'service-zwift-mfr'],
    // Foreign manufacturer borrowing the name, no Zwift service: reject.
    ['foreign-mfr', { name: 'Zwift SF2', manufacturerData: mfr(8, 0x004c), serviceUUIDs: [] }, false, 'foreign-mfr-no-service'],
    // Trainer and unrelated devices: reject.
    ['kickr', { name: 'KICKR CORE 1234', manufacturerData: null, serviceUUIDs: ['1826'] }, false, 'not-zwift-controller'],
    ['unnamed', { name: null, manufacturerData: null, serviceUUIDs: null }, false, 'not-zwift-controller'],
  ];
  for (const [label, adv, accept, reason] of cases) {
    const v = classifyControllerAdvertisement(adv);
    assert.equal(v.accept, accept, label);
    assert.equal(v.reason, reason, label);
  }
  const di = classifyControllerAdvertisement({ name: 'Zwift Ride DI' });
  assert.equal(di.nameClass, 'ride-di');
  assert.equal(di.hasZwiftService, false);
});

test('controller scan is unfiltered and retrieves system-connected controllers', () => {
  // Structural regression (Dec 27, 2026): a service-UUID-filtered scan
  // cannot see a service-hidden/renamed advertisement, and a controller
  // held by Zwift on the same phone does not advertise at all.
  const src = readFileSync(join(__dirname, '..', '..', 'src', 'controller.ts'), 'utf8');
  assert.match(src, /startDeviceScan\(\s*null,/);
  assert.match(src, /allowDuplicates: true/);
  assert.match(src, /connectedDevices\(/);
  assert.match(src, /classifyControllerAdvertisement\(/);
  assert.doesNotMatch(src, /startDeviceScan\(\s*\[/);
});

test('held button is one press (edge detection)', () => {
  const edges = new ButtonEdgeDetector();
  const held = decodeKeyPadStatus(encodeKeyPadStatus(['SHIFT_UP_L']))!;
  assert.deepEqual(edges.update(held), ['SHIFT_UP_L']);
  assert.deepEqual(edges.update(held), []);
  const released = decodeKeyPadStatus(encodeKeyPadStatus([]))!;
  assert.deepEqual(edges.update(released), []);
  assert.deepEqual(edges.update(held), ['SHIFT_UP_L']);
});

test('regression: Shimano Claris 2x8 button mapping (reference bike, 2026-12-20)', () => {
  // Left side = front derailleur: big lever up to 50T, small lever down to 34T.
  assert.deepEqual(actionForButton('SHIFT_UP_L'), { type: 'front-shift', to: 1 });
  assert.deepEqual(actionForButton('SHIFT_DOWN_L'), { type: 'front-shift', to: 0 });
  // Right side = rear derailleur, FLIPPED Dec 21, 2026 ~7:14 PM PT
  // (the rider: top = easier on both sides, cassette movement): big lever
  // = harder (smaller cog, rearIndex -1), small lever = easier (+1).
  assert.deepEqual(actionForButton('SHIFT_UP_R'), { type: 'rear-shift', delta: -1 });
  assert.deepEqual(actionForButton('SHIFT_DOWN_R'), { type: 'rear-shift', delta: 1 });
  // Small levers as they actually decode on the reference Ride V2.
  assert.deepEqual(actionForButton('Z'), { type: 'front-shift', to: 0 });
  assert.deepEqual(actionForButton('ONOFF_L'), { type: 'rear-shift', delta: 1 });
  // LB/RB orange drop buttons: fallback easier-shift per side.
  assert.deepEqual(actionForButton('POWERUP_L'), { type: 'front-shift', to: 0 });
  assert.deepEqual(actionForButton('POWERUP_R'), { type: 'rear-shift', delta: 1 });
});

test('regression: raw physical frames decode to each shift direction (2026-12-20)', () => {
  // Hand-built 0x23 protobuf frames, inverse bitmap with exactly one
  // shift bit cleared — NOT produced by encodeKeyPadStatus, so a
  // mask/encode/decode collusion cannot hide a swapped direction.
  const frames: Array<[string, string, unknown]> = [
    ['2308fffbffff0f', 'SHIFT_UP_L', { type: 'front-shift', to: 1 }],
    ['2308fff7ffff0f', 'SHIFT_DOWN_L', { type: 'front-shift', to: 0 }],
    ['2308ffbfffff0f', 'SHIFT_UP_R', { type: 'rear-shift', delta: -1 }],
    ['2308fffffeff0f', 'SHIFT_DOWN_R', { type: 'rear-shift', delta: 1 }],
    ['2308ffefffff0f', 'POWERUP_L', { type: 'front-shift', to: 0 }],
    ['2308fffffbff0f', 'POWERUP_R', { type: 'rear-shift', delta: 1 }],
  ];
  for (const [hex, name, action] of frames) {
    const bytes = new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
    const event = decodeKeyPadStatus(bytes);
    assert.ok(event, hex);
    assert.deepEqual(event.pressed, [name], hex);
    assert.deepEqual(actionForButton(event.pressed[0]!), action, hex);
  }
});

test('regression: up+down chord in one event — down wins, up suppressed', async () => {
  const transport = new MockControllerTransport();
  const core = new ControllerCore(transport);
  const actions: unknown[] = [];
  core.onAction((a) => actions.push(a));
  await core.connect({ id: 'mock-zwift-left', name: 'Zwift SF2', rssi: -48 });
  await new Promise((r) => setTimeout(r, 30));
  transport.simulateButtons(['SHIFT_UP_L', 'SHIFT_DOWN_L']);
  await new Promise((r) => setTimeout(r, 50));
  transport.simulateButtons(['SHIFT_UP_R', 'SHIFT_DOWN_R']);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(actions, [
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: 1 },
  ]);
  assert.equal(core.getSnapshot().lastButton, 'SHIFT_DOWN_R');
  assert.ok(core.getSnapshot().lastButtonMap != null);
  await core.disconnect();
});

test('controller core: every shift button emits its direction, held = once', async () => {
  const transport = new MockControllerTransport();
  const core = new ControllerCore(transport);
  const actions: unknown[] = [];
  core.onAction((a) => actions.push(a));
  await core.connect({ id: 'mock-zwift-left', name: 'Zwift SF2', rssi: -48 });
  await new Promise((r) => setTimeout(r, 30));
  for (const b of ['SHIFT_UP_L', 'SHIFT_DOWN_L', 'SHIFT_UP_R', 'SHIFT_DOWN_R', 'POWERUP_L', 'POWERUP_R'] as const) {
    transport.simulatePress(b);
    // Beyond the 75ms chord window: separate intentional presses.
    await new Promise((r) => setTimeout(r, 110));
  }
  assert.deepEqual(actions, [
    { type: 'front-shift', to: 1 },
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: -1 },
    { type: 'rear-shift', delta: 1 },
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: 1 },
  ]);
  await core.disconnect();
});


// --- Raw-frame shift regression (the rider Dec 21, 2026) ---
// Hand-built 0x23 frames (inverse bitmap, one bit cleared), fed through
// ControllerCore exactly as BLE notifications arrive. NOT produced by
// encodeKeyPadStatus, so encode/decode collusion cannot hide a swap.
// Physical verification on the reference controller remains the real proof;
// these prove the software path for every bit/direction/chord shape.
const RAW_FRAMES = {
  idle: '2308ffffffff0f',
  SHIFT_UP_L: '2308fffbffff0f',
  SHIFT_DOWN_L: '2308fff7ffff0f',
  SHIFT_UP_R: '2308ffbfffff0f',
  SHIFT_DOWN_R: '2308fffffeff0f',
  chordL: '2308fff3ffff0f',
  chordR: '2308ffbffeff0f',
} as const;
const rawBytes = (hex: string) =>
  new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rawCore() {
  const transport = new MockControllerTransport();
  const core = new ControllerCore(transport);
  const actions: unknown[] = [];
  core.onAction((a) => actions.push(a));
  await core.connect({ id: 'mock-zwift-left', name: 'Zwift SF2', rssi: -48 });
  await sleep(30); // mock idle frame
  actions.length = 0;
  return { transport, core, actions };
}

test('raw frames: all four shift buttons emit both directions via core', async () => {
  const { transport, core, actions } = await rawCore();
  const sequence: Array<[keyof typeof RAW_FRAMES, unknown]> = [
    ['SHIFT_UP_L', { type: 'front-shift', to: 1 }],
    ['SHIFT_DOWN_L', { type: 'front-shift', to: 0 }],
    ['SHIFT_UP_R', { type: 'rear-shift', delta: -1 }],
    ['SHIFT_DOWN_R', { type: 'rear-shift', delta: 1 }],
  ];
  for (const [name] of sequence) {
    transport.simulateRawFrame(rawBytes(RAW_FRAMES[name]));
    // Diagnostic snapshot reflects the raw frame while held.
    assert.deepEqual(core.getSnapshot().pressed, [name], name);
    assert.equal(core.getSnapshot().lastButton, name, name);
    transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
    await sleep(110); // chord window for SHIFT_UP
  }
  assert.deepEqual(actions, sequence.map(([, action]) => action));
  // Seen checklist ticked all four; raw map + event count recorded.
  assert.deepEqual(
    [...core.getSnapshot().seenButtons].sort(),
    ['SHIFT_DOWN_L', 'SHIFT_DOWN_R', 'SHIFT_UP_L', 'SHIFT_UP_R'],
  );
  assert.equal(core.getSnapshot().lastButtonMap, 0xffffffff);
  assert.ok(core.getSnapshot().eventCount >= 8);
  core.resetButtonDiagnostics();
  assert.deepEqual(core.getSnapshot().seenButtons, []);
  assert.equal(core.getSnapshot().lastButton, null);
  await core.disconnect();
});

test('raw frames: sequential up-then-down emits both, no chord hold', async () => {
  const { transport, core, actions } = await rawCore();
  // Dec 21, 2026 ground truth: no chord frame ever arrives from
  // the reference controller (small lever = SHIFT_UP bit alone), so the
  // 75ms hold was removed. Up emits immediately; a later down in a
  // separate frame is its own press.
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.SHIFT_UP_L));
  assert.deepEqual(actions, [{ type: 'front-shift', to: 1 }]);
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.chordL));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.SHIFT_UP_R));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.chordR));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  assert.deepEqual(actions, [
    { type: 'front-shift', to: 1 },
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: -1 },
    { type: 'rear-shift', delta: 1 },
  ]);
  await core.disconnect();
});

test('raw frames: sequential chord down-then-up emits down only', async () => {
  const { transport, core, actions } = await rawCore();
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.SHIFT_DOWN_L));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.chordL));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  await sleep(110);
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.SHIFT_DOWN_R));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.chordR));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  await sleep(110);
  assert.deepEqual(actions, [
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: 1 },
  ]);
  await core.disconnect();
});

test('raw frames: held shift buttons emit once, re-press emits again', async () => {
  const { transport, core, actions } = await rawCore();
  // Held SHIFT_UP_R: repeated identical frames, one action.
  for (let i = 0; i < 3; i++) transport.simulateRawFrame(rawBytes(RAW_FRAMES.SHIFT_UP_R));
  await sleep(110);
  assert.deepEqual(actions, [{ type: 'rear-shift', delta: -1 }]);
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  // Held SHIFT_DOWN_R likewise.
  for (let i = 0; i < 3; i++) transport.simulateRawFrame(rawBytes(RAW_FRAMES.SHIFT_DOWN_R));
  await sleep(20);
  assert.deepEqual(actions, [
    { type: 'rear-shift', delta: -1 },
    { type: 'rear-shift', delta: 1 },
  ]);
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  // Release + press again is a new shift.
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.SHIFT_DOWN_R));
  await sleep(20);
  assert.equal(actions.length, 3);
  await core.disconnect();
});

test('raw frames: same-event chord via raw bytes emits down only', async () => {
  const { transport, core, actions } = await rawCore();
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.chordL));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.chordR));
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  await sleep(110);
  assert.deepEqual(actions, [
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: 1 },
  ]);
  await core.disconnect();
});

test('raw frames: LB/RB and Z/ONOFF_L easier-shifts emit (right flipped)', async () => {
  const { transport, core, actions } = await rawCore();
  // field diagnostic Dec 21, 2026 7:05 PM PT: LEFT small lever
  // decodes as Z (0x100) -> front 34T; RIGHT small lever decodes as
  // ONOFF_L (0x1000) -> rear easier (right paddle flipped Dec 21
  // ~7:14 PM PT: top = easier both sides). Telemetry: Z 24x, ONOFF_L 26x.
  transport.simulateRawFrame(rawBytes('2308ffefffff0f')); // POWERUP_L
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  transport.simulateRawFrame(rawBytes('2308fffffbff0f')); // POWERUP_R
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  transport.simulateRawFrame(rawBytes('2308fffdffff0f')); // Z = L small
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  transport.simulateRawFrame(rawBytes('2308ffdfffff0f')); // ONOFF_L = R small
  transport.simulateRawFrame(rawBytes(RAW_FRAMES.idle));
  assert.deepEqual(actions, [
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: 1 },
    { type: 'front-shift', to: 0 },
    { type: 'rear-shift', delta: 1 },
  ]);
  await core.disconnect();
});

test('unknown pressed bits are detectable (0x80 unassigned in Ride mask)', () => {
  assert.equal(unknownPressedMask(0xffffffff), 0);
  assert.equal(unknownPressedMask(0xffffff7f), 0x80);
  assert.equal(unknownPressedMask(0xfffffbff), 0); // SHIFT_UP_L known
});

test('button actions: arrows step, A pause', () => {
  assert.deepEqual(actionForButton('UP'), { type: 'target-step', delta: 1 });
  assert.deepEqual(actionForButton('A'), { type: 'pause-toggle' });
  assert.deepEqual(actionForButton('Y'), { type: 'none' });
});

test('Claris 2x8: front toggle, rear sweep, end stops no wrap', () => {
  assert.deepEqual([...CHAINRINGS], [34, 50]);
  assert.deepEqual([...CASSETTE_COGS], [11, 13, 15, 18, 21, 24, 28, 34]);
  assert.equal(gearLabel(DEFAULT_GEAR), '34×18');
  let g = applyGearShift(DEFAULT_GEAR, { type: 'front-shift', to: 1 });
  assert.equal(gearLabel(g), '50×18');
  g = applyGearShift(g, { type: 'front-shift', to: 1 }); // already big ring
  assert.equal(gearLabel(g), '50×18');
  g = applyGearShift(g, { type: 'front-shift', to: 0 });
  assert.equal(gearLabel(g), '34×18');
  // Rear sweep easier to the 34T stop, then harder to the 11T stop.
  for (let i = 0; i < 10; i++) g = applyGearShift(g, { type: 'rear-shift', delta: 1 });
  assert.equal(gearLabel(g), '34×34');
  assert.equal(g.rearIndex, 7);
  for (let i = 0; i < 10; i++) g = applyGearShift(g, { type: 'rear-shift', delta: -1 });
  assert.equal(gearLabel(g), '34×11');
  assert.equal(g.rearIndex, 0);
});

test('Claris Free gearing: ratio-spaced, hardest capped 500W @90rpm (the rider Dec 23, 2026)', () => {
  assert.ok(Math.abs(gearRatio({ frontIndex: 1, rearIndex: 2 }) - 50 / 15) < 1e-9);
  assert.ok(Math.abs(gearRatio({ frontIndex: 0, rearIndex: 7 }) - 1) < 1e-9);
  assert.ok(Math.abs(gearRatio({ frontIndex: 1, rearIndex: 0 }) - 50 / 11) < 1e-9);
  // Target watts linear in actual gear ratio: 50W floor at 34x34,
  // 500W cap at 50x11, default 34x18 in between.
  assert.equal(FREE_MAX_WATTS_90, 500);
  assert.equal(freeTargetWatts90({ frontIndex: 0, rearIndex: 7 }), 50);
  assert.equal(freeTargetWatts90({ frontIndex: 1, rearIndex: 0 }), 500);
  assert.ok(Math.abs(freeTargetWatts90(DEFAULT_GEAR) - 163) < 1);
  // Equal ratio steps give equal watt steps (linear-in-ratio spacing).
  const stepA =
    freeTargetWatts90({ frontIndex: 1, rearIndex: 0 }) -
    freeTargetWatts90({ frontIndex: 1, rearIndex: 1 });
  const stepB =
    freeTargetWatts90({ frontIndex: 0, rearIndex: 0 }) -
    freeTargetWatts90({ frontIndex: 0, rearIndex: 1 });
  assert.ok(Math.abs(stepA / (50 / 11 - 50 / 13) - stepB / (34 / 11 - 34 / 13)) < 1e-9);
  // Brake levels: easiest floor-only, hardest 12.5 (below the old
  // 14.0 max — a little easier), default much easier than old 5.9.
  assert.equal(gearResistance({ frontIndex: 0, rearIndex: 7 }), 0);
  assert.equal(gearResistance({ frontIndex: 1, rearIndex: 0 }), FREE_RESISTANCE_MAX);
  assert.equal(FREE_RESISTANCE_MAX, 12.5);
  assert.equal(gearResistance(DEFAULT_GEAR), 3.1);
  // Modeled watts: hardest never above 500 @90rpm, easiest floor.
  assert.equal(estimatedFreeWatts({ frontIndex: 0, rearIndex: 7 }, 90), 50);
  assert.ok(estimatedFreeWatts({ frontIndex: 1, rearIndex: 0 }, 90) <= 500);
  assert.equal(estimatedFreeWatts({ frontIndex: 1, rearIndex: 0 }, 90), 500);
  assert.ok(estimatedFreeWatts(DEFAULT_GEAR, 70) < estimatedFreeWatts(DEFAULT_GEAR, 90));
  // Whole 2x8 table: strictly monotonic in ratio, distinct levels,
  // and no gear modeled above its ratio target or the 500W cap.
  const all = [0, 1].flatMap((frontIndex) =>
    CASSETTE_COGS.map((_, rearIndex) => ({ frontIndex, rearIndex })),
  ).sort((a, b) => gearRatio(a) - gearRatio(b));
  for (const gear of all) {
    assert.ok(estimatedFreeWatts(gear, 90) <= 500, `${gearLabel(gear)} <= 500W @90`);
    assert.ok(
      estimatedFreeWatts(gear, 90) <= Math.ceil(freeTargetWatts90(gear)),
      `${gearLabel(gear)} at/below ratio target`,
    );
    // Every gear easier than (or equal to) the old log-span level.
    const oldLevel = 14 * (Math.log(gearRatio(gear)) / Math.log(50 / 11));
    assert.ok(gearResistance(gear) <= oldLevel + 1e-9, `${gearLabel(gear)} easier than old span`);
  }
  for (let i = 1; i < all.length; i++) {
    assert.ok(gearResistance(all[i]!) > gearResistance(all[i - 1]!), 'strictly monotonic in ratio');
    assert.ok(
      estimatedFreeWatts(all[i]!, 90) > estimatedFreeWatts(all[i - 1]!, 90),
      'modeled watts strictly monotonic in ratio',
    );
  }
  assert.equal(isCrossChained({ frontIndex: 1, rearIndex: 7 }), true);
  assert.equal(isCrossChained({ frontIndex: 0, rearIndex: 0 }), true);
  assert.equal(isCrossChained(DEFAULT_GEAR), false);
});

test('controller core: handshake, press emits shift action once', async () => {
  const transport = new MockControllerTransport();
  const core = new ControllerCore(transport);
  const actions: string[] = [];
  core.onAction((a) => actions.push(a.type));
  await core.connect({ id: 'mock-zwift-left', name: 'Zwift SF2', rssi: -48 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(core.getSnapshot().handshakeOk, true);
  assert.equal(new TextDecoder().decode(transport.writes[0]), 'RideOn');
  transport.simulatePress('SHIFT_UP_R');
  await new Promise((r) => setTimeout(r, 110)); // release + chord window
  transport.simulatePress('SHIFT_UP_R');
  await new Promise((r) => setTimeout(r, 110));
  assert.deepEqual(actions, ['rear-shift', 'rear-shift']);
  assert.equal(core.getSnapshot().lastButton, 'SHIFT_UP_R');
  await core.disconnect();
});

test('trainer gears mode: Claris shift sends ratio resistance, end stops hold', async () => {
  const transport = new MockTrainerTransport();
  const core = new TrainerCore(transport, { ergKeepaliveMs: 0 });
  await core.connect({ id: 'mock-kickr', name: 'KICKR', rssi: -50 });
  await core.setMode('gears');
  await core.shiftRear(-1); // 34x18 -> 34x15 (harder)
  assert.equal(core.getSnapshot().mode, 'gears');
  assert.equal(gearLabel(core.getSnapshot().gear), '34×15');
  const last = transport.writes[transport.writes.length - 1]!;
  assert.equal(last[0], OP.SET_TARGET_RESISTANCE);
  const level = ((last[1]! | (last[2]! << 8)) / 10);
  assert.equal(level, gearResistance(core.getSnapshot().gear));
  await core.shiftFront(1);
  assert.equal(gearLabel(core.getSnapshot().gear), '50×15');
  for (let i = 0; i < 10; i++) await core.shiftRear(-1);
  assert.equal(gearLabel(core.getSnapshot().gear), '50×11');
  await core.shiftRear(-1);
  assert.equal(gearLabel(core.getSnapshot().gear), '50×11');
  await core.disconnect();
});

test('regression: expanded FC82 service UUID from field screenshot matches', () => {
  const saw = [
    '0000180a-0000-1000-8000-00805f9b34fb',
    '0000fc82-0000-1000-8000-00805f9b34fb',
    '0000180f-0000-1000-8000-00805f9b34fb',
  ];
  assert.deepEqual(saw.filter(isZwiftServiceUuid), [saw[1]]);
  assert.equal(isZwiftServiceUuid('fc82'), true);
  assert.equal(isZwiftServiceUuid('FC82'), true);
  assert.equal(isZwiftServiceUuid('00000001-19ca-4651-86e5-fa29dcdd09d1'), true);
  assert.equal(isZwiftServiceUuid('0000180a-0000-1000-8000-00805f9b34fb'), false);
});

test('resolves 19ca characteristics under FC82 service', () => {
  const resolved = resolveZwiftCharacteristics([
    { uuid: '00000002-19ca-4651-86e5-fa29dcdd09d1', isNotifiable: true },
    { uuid: '00000003-19ca-4651-86e5-fa29dcdd09d1', isWritableWithResponse: true, isWritableWithoutResponse: true },
    { uuid: '00000004-19ca-4651-86e5-fa29dcdd09d1', isIndicatable: true },
  ]);
  assert.equal(resolved?.measurement, '00000002-19ca-4651-86e5-fa29dcdd09d1');
  assert.equal(resolved?.control, '00000003-19ca-4651-86e5-fa29dcdd09d1');
  assert.equal(resolved?.response, '00000004-19ca-4651-86e5-fa29dcdd09d1');
  assert.equal(resolved?.controlWritableWithResponse, true);
  assert.equal(resolveZwiftCharacteristics([{ uuid: 'x', isNotifiable: true }]), null);
});
test('builder parse: text lines, repeats, cadence, ramps of %FTP', () => {
  const steps = parseWorkoutText('- 5m 55%\n\n6x\n- 3m 105% 95rpm\n- 2m 55%\n\n- 5m 50%');
  assert.equal(steps.length, 1 + 12 + 1);
  assert.equal(steps[0]!.durationSec, 300);
  assert.equal(steps[1]!.percentFtp, 105);
  assert.equal(steps[1]!.cadenceRpm, 95);
  assert.equal(workoutDurationSec(steps), 300 + 6 * 300 + 300);
  assert.equal(parseWorkoutText('garbage\n- 0m 90%\n- 2m 999%').length, 0);
  assert.equal(parseWorkoutText('- 90s 120%')[0]!.durationSec, 90);
  assert.equal(parseWorkoutText('- 1:30 120%')[0]!.durationSec, 90);
});

test('builder serialize round-trips expanded steps', () => {
  const steps = parseWorkoutText('- 5m 55%\n- 12m 88% 90rpm');
  assert.deepEqual(parseWorkoutText(serializeWorkout(steps)), steps);
});

test('FTP rescale: %FTP targets scale with custom FTP and intensity', () => {
  const step = { durationSec: 600, percentFtp: 90 };
  assert.equal(targetWattsForStep(step, 200, 100), 180);
  assert.equal(targetWattsForStep(step, 260, 100), 234);
  assert.equal(targetWattsForStep(step, 260, 95), 222);
  assert.equal(clampFtp(10), 50);
  assert.equal(clampFtp(9999), 500);
  assert.equal(clampFtp(247.6), 248);
});

test('ERG interval progression: index, remaining, next, finish', () => {
  const steps = expandWorkout(TEMPLATES[0]!.steps);
  const total = workoutDurationSec(steps);
  const start = workoutAt(steps, 0);
  assert.equal(start.index, 0);
  assert.equal(start.remainingSec, steps[0]!.durationSec);
  const mid = workoutAt(steps, steps[0]!.durationSec + 10);
  assert.equal(mid.index, 1);
  assert.equal(mid.elapsedInStepSec, 10);
  assert.ok(mid.next);
  const done = workoutAt(steps, total + 60);
  assert.equal(done.finished, true);
  assert.equal(done.remainingSec, 0);
});

test('ERG segment skip: next/prev boundaries, first/last', () => {
  const steps = parseWorkoutText('- 5m 55%\n- 3m 75%\n- 12m 90%');
  const total = workoutDurationSec(steps); // 300 + 180 + 720
  // Next: mid-segment -> next start; exact boundary -> following start.
  assert.equal(segmentSkipElapsed(steps, 0, 1), 300);
  assert.equal(segmentSkipElapsed(steps, 299, 1), 300);
  assert.equal(segmentSkipElapsed(steps, 300, 1), 480);
  assert.equal(segmentSkipElapsed(steps, 481, 1), total);
  // Next in last segment / finished stays at end.
  assert.equal(segmentSkipElapsed(steps, total - 1, 1), total);
  assert.equal(segmentSkipElapsed(steps, total, 1), total);
  assert.equal(segmentSkipElapsed(steps, total + 60, 1), total);
  // Prev: mid-segment -> previous segment start.
  assert.equal(segmentSkipElapsed(steps, 350, -1), 0);
  assert.equal(segmentSkipElapsed(steps, 500, -1), 300);
  // Prev at exact boundary -> segment before it.
  assert.equal(segmentSkipElapsed(steps, 480, -1), 300);
  assert.equal(segmentSkipElapsed(steps, 300, -1), 0);
  // Prev in first segment / at 0 -> 0.
  assert.equal(segmentSkipElapsed(steps, 120, -1), 0);
  assert.equal(segmentSkipElapsed(steps, 0, -1), 0);
  // Prev when finished -> start of last segment.
  assert.equal(segmentSkipElapsed(steps, total, -1), 480);
});

test('tap-to-select exact gear via setGear, clamped', async () => {
  const core = new TrainerCore(new MockTrainerTransport());
  await core.setGear({ frontIndex: 1, rearIndex: 0 }); // 50x11 hardest
  assert.deepEqual(core.getSnapshot().gear, { frontIndex: 1, rearIndex: 0 });
  await core.setGear({ frontIndex: 0, rearIndex: 7 }); // 34x34 easiest
  assert.deepEqual(core.getSnapshot().gear, { frontIndex: 0, rearIndex: 7 });
  await core.setGear({ frontIndex: 9 as never, rearIndex: 99 });
  const g = core.getSnapshot().gear;
  assert.ok(g.frontIndex === 0 || g.frontIndex === 1);
  assert.ok(g.rearIndex >= 0 && g.rearIndex <= 7);
});

test('templates are valid programs with %FTP steps', () => {
  assert.ok(TEMPLATES.length >= 3);
  for (const t of TEMPLATES) {
    assert.ok(workoutDurationSec(t.steps) >= 20 * 60, t.name);
    for (const s of t.steps) assert.ok(s.percentFtp >= 40 && s.percentFtp <= 150);
  }
});

test('road gradient progression and upcoming shift hint', () => {
  assert.equal(roadGradientAt(DEFAULT_ROUTE, 0), DEFAULT_ROUTE[0]!.gradientPercent);
  const first = DEFAULT_ROUTE[0]!;
  assert.equal(roadGradientAt(DEFAULT_ROUTE, first.durationSec + 1), DEFAULT_ROUTE[1]!.gradientPercent);
  const up = upcomingGradient(DEFAULT_ROUTE, first.durationSec - 20);
  assert.equal(up.gradientPercent, DEFAULT_ROUTE[1]!.gradientPercent);
  assert.equal(up.inSec, 20);
});

test('road physics: trainer grade scales with gradient, difficulty, gear', () => {
  const ctx = (gradientPercent: number, difficultyPercent = 100) => ({
    gradientPercent, difficultyPercent, cadenceRpm: 85,
  });
  const flat = roadTrainerGrade(ctx(0), DEFAULT_GEAR);
  const climb = roadTrainerGrade(ctx(6), DEFAULT_GEAR);
  const descent = roadTrainerGrade(ctx(-4), DEFAULT_GEAR);
  assert.ok(climb > flat && flat > descent, `${descent} < ${flat} < ${climb}`);
  // Difficulty scales gradient feel (Zwift trainer-difficulty semantics).
  assert.ok(roadTrainerGrade(ctx(6, 50), DEFAULT_GEAR) < climb);
  assert.ok(roadTrainerGrade(ctx(6, 0), DEFAULT_GEAR) < roadTrainerGrade(ctx(6, 50), DEFAULT_GEAR));
  // Gearing matters on a climb: hardest gear steepens, easiest flattens.
  const hardest = roadTrainerGrade(ctx(6), { frontIndex: 1, rearIndex: 0 });
  const easiest = roadTrainerGrade(ctx(6), { frontIndex: 0, rearIndex: 7 });
  assert.ok(hardest > climb && climb > easiest, `${easiest} < ${climb} < ${hardest}`);
  assert.ok(easiest < 3, '34x34 turns a 6% climb gentle');
  // Near-neutral gear (34x11, ratio 3.09 vs real 3.0) at 85 rpm is
  // 33 km/h outdoors, so folded-in aero pushes the equivalent grade
  // above the 6% gradient (~8.7%) — that is the real power cost.
  const neutral = roadTrainerGrade(ctx(6), { frontIndex: 0, rearIndex: 0 });
  assert.ok(Math.abs(neutral - 8.7) < 0.3, `neutral grade ${neutral} ~ 8.7`);
  // Clamped to KICKR CORE 2 grade range.
  assert.ok(roadTrainerGrade(ctx(20), { frontIndex: 1, rearIndex: 0 }) <= 16);
  assert.ok(roadTrainerGrade(ctx(-15), { frontIndex: 0, rearIndex: 7 }) >= -10);
  // Estimated watts rise with gradient and gear hardness.
  assert.ok(estimatedRoadWatts(ctx(6), DEFAULT_GEAR, 85) > estimatedRoadWatts(ctx(0), DEFAULT_GEAR, 85));
  assert.ok(
    estimatedRoadWatts(ctx(6), { frontIndex: 1, rearIndex: 0 }, 85) >
      estimatedRoadWatts(ctx(6), { frontIndex: 0, rearIndex: 7 }, 85),
  );
});

test('mode semantics: ERG/Builder gear buttons inert, Free/Road shift', () => {
  const front = { type: 'front-shift', to: 1 } as const;
  const rear = { type: 'rear-shift', delta: -1 } as const;
  for (const mode of ['free', 'road'] as const) {
    assert.deepEqual(resolveModeAction(mode, front), { kind: 'front-shift', to: 1 });
    assert.deepEqual(resolveModeAction(mode, rear), { kind: 'rear-shift', delta: -1 });
  }
  for (const mode of ['erg', 'builder'] as const) {
    assert.deepEqual(resolveModeAction(mode, front), { kind: 'none' });
    assert.deepEqual(resolveModeAction(mode, rear), { kind: 'none' });
  }
  // Arrows: ERG intensity, Road difficulty, Free cog, Builder nothing.
  const up = { type: 'target-step', delta: 1 } as const;
  assert.deepEqual(resolveModeAction('erg', up), { kind: 'intensity-step', percent: 5 });
  assert.deepEqual(resolveModeAction('road', up), { kind: 'difficulty-step', percent: 5 });
  assert.deepEqual(resolveModeAction('free', up), { kind: 'rear-shift', delta: -1 });
  assert.deepEqual(resolveModeAction('builder', up), { kind: 'none' });
  assert.deepEqual(resolveModeAction('erg', { type: 'pause-toggle' }), { kind: 'pause-toggle' });
});

test('road difficulty regression: 10% on 8% grade sends small grade, zero coefficients', async () => {
  // the rider, Dec 23, 2026: Old La Honda at 10% difficulty felt no
  // easier. Root cause was FTMS wind coeff 0.51 applied at flywheel
  // speed on top of the equivalent grade. The sent simulation frame
  // must now carry rolling=0, wind=0, and a grade that actually
  // scales with difficulty.
  const easiest = { frontIndex: 0, rearIndex: 7 }; // 34x34
  const ctx = (difficultyPercent: number) => ({
    gradientPercent: 8, difficultyPercent, cadenceRpm: 85,
  });
  assert.ok(Math.abs(roadTrainerGrade(ctx(100), easiest) - 2.9) < 0.15);
  assert.ok(Math.abs(roadTrainerGrade(ctx(50), easiest) - 1.5) < 0.15);
  assert.ok(Math.abs(roadTrainerGrade(ctx(10), easiest) - 0.5) < 0.15);
  // Default gear 34x18: 100% ~5.8% equivalent, 10% ~1.2%.
  assert.ok(Math.abs(roadTrainerGrade(ctx(100), DEFAULT_GEAR) - 5.8) < 0.15);
  assert.ok(Math.abs(roadTrainerGrade(ctx(10), DEFAULT_GEAR) - 1.2) < 0.15);

  const transport = new MockTrainerTransport();
  const core = new TrainerCore(transport, { ergKeepaliveMs: 0 });
  await core.connect({ id: 'mock-kickr', name: 'KICKR', rssi: -50 });
  await core.setMode('grade');
  await core.setGear(easiest);
  await core.setRoadContext(ctx(100));
  const full = transport.writes.at(-1)!;
  assert.equal(full[0], OP.SET_SIMULATION);
  assert.equal(full[5], 0, 'rolling coefficient byte must be 0');
  assert.equal(full[6], 0, 'wind coefficient byte must be 0');
  const gradeOf = (w: Uint8Array) => {
    const raw = w[3]! | (w[4]! << 8);
    return (raw > 0x7fff ? raw - 0x10000 : raw) / 100;
  };
  assert.ok(Math.abs(gradeOf(full) - 2.9) < 0.15, `100% grade ${gradeOf(full)}`);
  await core.setRoadContext(ctx(10));
  const easy = transport.writes.at(-1)!;
  assert.equal(easy[5], 0);
  assert.equal(easy[6], 0);
  assert.ok(Math.abs(gradeOf(easy) - 0.5) < 0.15, `10% grade ${gradeOf(easy)}`);
  await core.disconnect();
});

test('trainer core: ERG shifts send nothing, Road shifts send simulation grade', async () => {
  const transport = new MockTrainerTransport();
  const core = new TrainerCore(transport, { ergKeepaliveMs: 0 });
  await core.connect({ id: 'mock-kickr', name: 'KICKR', rssi: -50 });
  assert.equal(core.getSnapshot().mode, 'erg');
  const writesBefore = transport.writes.length;
  await core.shiftFront(1);
  await core.shiftRear(-1);
  assert.equal(transport.writes.length, writesBefore, 'ERG: no trainer command from gearing');
  assert.equal(core.getSnapshot().mode, 'erg', 'shift never forces gears mode');
  // Road: entering grade mode + context sends simulation; shifting
  // resends a different simulation grade, never resistance.
  await core.setMode('grade');
  await core.setRoadContext({ gradientPercent: 6, difficultyPercent: 100, cadenceRpm: 85 });
  assert.equal(transport.writes.at(-1)![0], OP.SET_SIMULATION);
  const gradeBefore = core.getSnapshot().targetGrade;
  await core.shiftFront(0);
  await core.shiftRear(1);
  await core.shiftRear(1);
  assert.equal(transport.writes.at(-1)![0], OP.SET_SIMULATION);
  assert.ok(core.getSnapshot().targetGrade < gradeBefore, 'easier gear flattens trainer grade');
  await core.disconnect();
});

// --- Layout gate (the rider Dec 20, 2026): no scrolling within tabs ---
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const app = readFileSync(join(__dirname, '..', '..', 'App.tsx'), 'utf8');

test('ScrollView only in settings sheet + climb list (page never scrolls)', () => {
  // the rider, Dec 23 2026: "The list itself can scroll to accommodate
  // more climbs" — the climb list region scrolls internally; the
  // elevation preview and the rest of the page stay pinned.
  const start = app.indexOf('SETTINGS SHEET START');
  const end = app.indexOf('SETTINGS SHEET END');
  assert.ok(start > 0 && end > start, 'settings sheet markers present');
  const uses = [...app.matchAll(/<ScrollView[\s>]/g)].map((m) => m.index ?? -1);
  assert.equal(uses.length, 2, `expected exactly 2 ScrollViews, found ${uses.length}`);
  const inSheet = uses.filter((i) => i > start && i < end);
  assert.equal(inSheet.length, 1, 'one ScrollView inside the settings sheet');
  const climb = uses.find((i) => !(i > start && i < end))!;
  assert.ok(app.slice(climb, climb + 220).includes('climbListRef'),
    'the other ScrollView is the climb list');
  assert.ok(app.includes('height: CLIMB_LIST_H'), 'climb list region is fixed-height');
  assert.ok(app.includes('CLIMB_ROW_H * 5 + CLIMB_PEEK_H'),
    'list shows 5 rows + peek so scrollability is obvious');
  // a field screenshot Dec 23 2026: border/fade overlapped row text.
  // Peek must clear the title line (pad 6 + title 19 + gap), and edge
  // fades render only where content is cut off — never a solid band
  // over the first row at scroll-top or the last row at scroll-end.
  assert.ok(app.includes('const CLIMB_PEEK_H = 26;'),
    'peek cut lands below the peek row title glyphs');
  assert.ok(app.includes("climbFade.top ? <ClimbListFade edge=\"top\" />"),
    'top fade hidden at scroll-top');
  assert.ok(app.includes("climbFade.bottom ? <ClimbListFade edge=\"bottom\" />"),
    'bottom fade hidden at scroll-end');
  assert.ok(!app.includes("backgroundColor: 'rgba(11,11,18,0.34)'"),
    'no solid fade band over row text');
  assert.ok(app.includes("bannerScanningKind ? 'Stop scan'"),
    'status dots tap stops an in-progress scan');
  // the rider, Dec 23 2026: gear widget clickable in all 3 screens,
  // ERG not dimmed/disabled; ERG buttons above the gear widget so
  // it pins to the bottom like Free.
  assert.ok(!app.includes('cassetteInert'), 'ERG gear widget never dimmed');
  assert.ok(!app.includes('disabled: inert'), 'gear discs never disabled');
  assert.ok(!app.includes("const inert = uiMode === 'erg'"),
    'no ERG inert gear state');
  const startBtn = app.indexOf('accessibilityLabel="Start pause resume"');
  const gearCard = app.indexOf('{gearingCard()}');
  assert.ok(startBtn > 0 && gearCard > startBtn,
    'ERG Start/buttons render above the gear widget (gear at bottom, like Free)');
  assert.ok(app.includes("alignSelf: 'flex-start', marginTop: 7"),
    'climb grade aligns with title so peek row grade is not clipped');
});

test('no FlatList/SectionList anywhere (no scrollable main tabs)', () => {
  assert.ok(!/<FlatList|<SectionList/.test(app));
});

test('settings is a sliding sheet, not inline expansion', () => {
  assert.ok(app.includes('sheetAnim'), 'sheet animation value');
  assert.ok(app.includes('translateY'), 'sheet slides in vertically');
  assert.ok(app.includes('grabber'), 'grabber handle');
  assert.ok(app.includes('sheetPan'), 'drag-to-dismiss pan handler');
  assert.ok(!app.includes('showSettings ? ('), 'no inline settings expansion');
});

test('main page is fixed-height flex (fits one screen)', () => {
  assert.ok(/page: \{ flex: 1,/.test(app), 'page style flexes to screen height');
  assert.ok(/builderBody: \{ flex: 1[,}]/.test(app), 'plan builder body flexes instead of scrolling');
  // Design A (the rider, Dec 23, 2026): source selector, no dock, no
  // decorative blobs. Canvas mockup (approved Dec 27, 2026): no top
  // bar; compact status dots + settings gear top-right; ERG
  // Programs entry only on the ERG screen.
  assert.ok(app.includes('styles.selector'), 'Free/ERG/Road source selector');
  assert.ok(app.includes('styles.statusClusterRow'), 'compact status dots + gear top-right');
  assert.ok(!app.includes('styles.topBar'), 'no top bar');
  assert.ok(!app.includes('>Cogsmith</Text>'), 'no Cogsmith title header');
  assert.ok(!app.includes('accessibilityLabel="ERG Programs"'), 'no ERG Programs button in chrome');
  assert.ok(app.includes('Connect trainer and controller'), 'status dots connect both');
  assert.ok(app.includes('Build custom program'), 'custom builder inside Programs sheet');
  assert.ok(!app.includes('[...TEMPLATES, ...programs].slice(0, 3)'), 'all programs listed, none sliced away');
  assert.ok(app.includes('const maxH = onMap ? 62 : 82;'),
    'Free and ERG gear widgets exactly the same size');
  assert.ok(!app.includes('styles.dock'), 'no bottom dock');
  assert.ok(!app.includes('glowCoral') && !app.includes('glowViolet'), 'decorative blobs deleted');
  assert.ok(app.includes('elevationPreview(selectedClimb)'),
    'elevation preview widget below the climb list');
  assert.ok(app.includes('gradeColor(gradeSum / n)'),
    'preview profile bars colored by segment grade');
  assert.ok(!app.includes('sparkline'), 'per-row sparklines replaced by preview');
});

// --- Ride clock (the rider Dec 20, 2026): no auto-count, explicit Start, Reset ---
test('timer starts stopped at 0:00 and does not tick until Start', () => {
  assert.deepEqual(INITIAL_TIMER, { elapsedSec: 0, running: false });
  assert.deepEqual(tickTimer(INITIAL_TIMER), INITIAL_TIMER);
  assert.equal(timerButtonLabel(INITIAL_TIMER), '▶ Start');
  const started = startTimer(INITIAL_TIMER);
  assert.equal(tickTimer(started).elapsedSec, 1);
  assert.equal(timerButtonLabel(started), '❚❚ Pause');
});

test('timer pause/resume/reset and mode switch return to scratch stopped', () => {
  const running = { elapsedSec: 95, running: true };
  const paused = pauseTimer(running);
  assert.deepEqual(tickTimer(paused), paused);
  assert.equal(timerButtonLabel(paused), '▶ Resume');
  assert.equal(toggleTimer(paused).running, true);
  assert.equal(toggleTimer(paused).elapsedSec, 95);
  assert.deepEqual(resetTimer(), { elapsedSec: 0, running: false });
  assert.deepEqual(timerForNewMode(), { elapsedSec: 0, running: false });
});

test('road start button says just "Start" whatever route is selected', () => {
  // the rider Dec 24, 2026: appending the route title shrank the font.
  for (const selectedRouteName of [
    'Lucas Valley Rd',
    'Mt. Tam Panoramic Hwy',
    'A Very Long Route Name That Would Never Fit In The Button',
  ]) {
    assert.ok(selectedRouteName.length > 0);
    assert.equal(roadStartButtonLabel(), 'Start');
  }
  assert.ok(app.includes('{roadStartButtonLabel()}'),
    'road start button uses the fixed label');
  assert.ok(!app.includes('▶ Start ${selectedClimb.name'),
    'route title not appended to the visible start label');
  assert.ok(!app.includes('Start w/o trainer'),
    'no alternate long start label');
  assert.ok(app.includes('accessibilityLabel={`Start ${selectedClimb.name}`}'),
    'route name kept in accessibility label');
});

test('floating widget boxes are translucent glass (the rider Dec 24, 2026)', () => {
  assert.ok(app.includes("const GLASS = 'rgba(255,255,255,0.045)';"),
    'card/widget fill halved from 0.08');
  assert.ok(app.includes("glassOnMap: { backgroundColor: 'rgba(10,12,20,0.55)' }"),
    'on-map boxes let terrain show through (was 0.92)');
  assert.ok(!app.includes('rgba(10,12,20,0.92)'), 'no near-opaque map boxes left');
  assert.ok(app.includes("backgroundColor: 'rgba(22,22,34,0.88)'"),
    'floating sheet translucent (was opaque #161622)');
  assert.ok(app.includes("container: { flex: 1, backgroundColor: '#0B0B12' }"),
    'page background stays opaque');
});

test('app wires timer default/reset (no auto-running state)', () => {
  assert.ok(app.includes('useState<RideTimer>(INITIAL_TIMER)'), 'timer initial state stopped');
  assert.ok(!app.includes('useState(true)'), 'no auto-running boolean');
  assert.ok(app.includes('accessibilityLabel="Reset clock"'), 'visible reset control');
  assert.ok(app.includes('timerButtonLabel(timer)'), 'Start/Pause/Resume label');
  assert.ok(!app.includes('setRunning(true)'), 'mode switch never auto-starts');
});

test('keyboard dismisses on tap-outside, tab switch, sheet, save, return key', () => {
  assert.ok(app.includes('onPress={() => Keyboard.dismiss()}'), 'tap-outside dismiss');
  assert.ok((app.match(/Keyboard\.dismiss\(\)/g) ?? []).length >= 6, 'dismiss wired in multiple paths');
  assert.ok(app.includes('accessibilityLabel="Close programs"'), 'programs sheet dismiss affordance');
  assert.ok(app.includes('!keyboardOpen ?'), 'builder compacts while keyboard open');
  assert.ok(app.includes("behavior={Platform.OS === 'ios' ? 'padding' : undefined}"), 'keyboard avoiding');
});

test('no dock: bottom controls sit in page flow (Design A)', () => {
  const m = app.match(/page: \{ flex: 1,[^}]*paddingBottom: (\d+)/);
  assert.ok(m, 'page bottom padding present');
  assert.ok(Number(m![1]) >= 16 && Number(m![1]) <= 28, 'bottom row in flow, no dock clearance needed');
  assert.ok(app.includes('styles.bottomRow'), 'stepper + start bottom row');
});


test('timer derives elapsed from monotonic anchor, no tick drift', () => {
  const t0 = startTimer(INITIAL_TIMER, 100_000);
  // 65s of suspension with zero ticks: one reconcile catches up fully.
  assert.equal(reconcileTimer(t0, 165_000).elapsedSec, 65);
  // Repeated reconciles are idempotent, never double-count.
  const once = reconcileTimer(t0, 165_000);
  assert.equal(reconcileTimer(once, 165_000).elapsedSec, 65);
  assert.equal(tickTimer(once, 166_400).elapsedSec, 66);
  // Pause freezes at derived value; resume re-anchors.
  const paused = pauseTimer(t0, 130_000);
  assert.equal(paused.elapsedSec, 30);
  assert.equal(reconcileTimer(paused, 999_000).elapsedSec, 30);
  const resumed = startTimer(paused, 200_000);
  assert.equal(reconcileTimer(resumed, 210_000).elapsedSec, 40);
  // Seek re-anchors.
  const sought = seekTimer(resumed, 600, 210_000);
  assert.equal(reconcileTimer(sought, 215_000).elapsedSec, 605);
});

test('road ride tick advances by real dt, not 1s per 250ms interval', () => {
  // Regression Dec 27, 2026: ride.tick(1, ...) inside a 250ms
  // setInterval ran the road clock/distance at 4x speed.
  assert.ok(!app.includes('ride.tick(1,'), 'no fixed 1s road tick');
  assert.ok(app.includes('ride.tick(dtSec,'), 'road tick uses real dt');
  assert.ok(app.includes('(nowMs - lastTickMs) / 1000'), 'dt from monotonic clock');
  // Same 4x trap in the ride clock: running without anchor + 250ms
  // ticks must re-anchor, not +1 per tick.
  const unanchored = { elapsedSec: 10, running: true };
  assert.equal(tickTimer(unanchored, 500_000).elapsedSec, 10);
  assert.equal(tickTimer(tickTimer(unanchored, 500_000), 500_250).elapsedSec, 10);
  assert.equal(tickTimer(tickTimer(unanchored, 500_000), 501_000).elapsedSec, 11);
});
