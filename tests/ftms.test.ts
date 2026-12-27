import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  base64ToBytes,
  bytesToBase64,
  decodeControlPointResponse,
  decodeIndoorBikeData,
  decodePowerRange,
  decodeResistanceRange,
  decodeTargetFeatures,
  encodeRequestControl,
  encodeSetSimulation,
  encodeSetTargetPower,
  encodeSetTargetResistance,
  encodeStartResume,
  encodeStopPause,
} from '../src/ftms';

const hex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');

test('request control / start / stop encodings', () => {
  assert.equal(hex(encodeRequestControl()), '00');
  assert.equal(hex(encodeStartResume()), '07');
  assert.equal(hex(encodeStopPause(true)), '08 01');
  assert.equal(hex(encodeStopPause(false)), '08 02');
});

test('ERG target power encoding (200W = 05 c8 00)', () => {
  assert.equal(hex(encodeSetTargetPower(200)), '05 c8 00');
  assert.equal(hex(encodeSetTargetPower(0)), '05 00 00');
  assert.equal(hex(encodeSetTargetPower(150)), '05 96 00');
  assert.equal(hex(encodeSetTargetPower(1000)), '05 e8 03');
});

test('ERG target clamps out-of-range input', () => {
  assert.equal(hex(encodeSetTargetPower(-50)), '05 00 00');
  assert.equal(hex(encodeSetTargetPower(99999)), hex(encodeSetTargetPower(2000)));
});

test('resistance encoding at 0.1 resolution (level 10 = 04 64 00)', () => {
  assert.equal(hex(encodeSetTargetResistance(10)), '04 64 00');
  assert.equal(hex(encodeSetTargetResistance(0)), '04 00 00');
  assert.equal(hex(encodeSetTargetResistance(25.5)), '04 ff 00');
  assert.equal(hex(encodeSetTargetResistance(100)), '04 e8 03');
});

test('simulation encoding: grade 5%, rolling/wind coefficients default 0', () => {
  // 11 | wind 0 | grade 500 = f4 01 | rolling 0 | coeff 0. Coefficients
  // must stay 0: Road Mode folds rolling+aero into the equivalent
  // grade, and a nonzero wind coeff is applied at flywheel speed
  // unscaled by difficulty (the Dec 23, 2026 Old La Honda bug).
  assert.equal(hex(encodeSetSimulation({ gradePercent: 5 })), '11 00 00 f4 01 00 00');
});

test('simulation encoding: negative grade -2.5%', () => {
  // grade -250 = 0xff06 -> 06 ff
  assert.equal(hex(encodeSetSimulation({ gradePercent: -2.5 })), '11 00 00 06 ff 00 00');
});

test('simulation encoding: headwind and custom coefficients', () => {
  // wind 5 m/s = 5000 = 88 13; grade 0; rolling 0.005*10000=50=32; coeff 0.4*100=40=28
  assert.equal(
    hex(
      encodeSetSimulation({
        gradePercent: 0,
        windSpeedMps: 5,
        rollingResistance: 0.005,
        windResistance: 0.4,
      }),
    ),
    '11 88 13 00 00 32 28',
  );
});

test('control point response parsing', () => {
  assert.deepEqual(decodeControlPointResponse(new Uint8Array([0x80, 0x00, 0x01])), {
    opcode: 0,
    result: 1,
    ok: true,
  });
  assert.deepEqual(decodeControlPointResponse(new Uint8Array([0x80, 0x05, 0x05])), {
    opcode: 5,
    result: 5,
    ok: false,
  });
  assert.equal(decodeControlPointResponse(new Uint8Array([0x05, 0x01])), null);
  assert.equal(decodeControlPointResponse(new Uint8Array([])), null);
  assert.equal(decodeControlPointResponse(new Uint8Array([0x80, 0x05])), null);
});

test('indoor bike data: speed + cadence + resistance + power', () => {
  // flags 0x0064 = cadence|resistance|power, speed present (bit0=0)
  const flags = 0x0004 | 0x0020 | 0x0040;
  const bytes = new Uint8Array([
    flags & 0xff, flags >> 8,
    0x18, 0x0b, // speed 2840 * 0.01 = 28.40 km/h
    0xb0, 0x00, // cadence 176 * 0.5 = 88 rpm
    10, 0, // resistance 10
    0xc8, 0x00, // power 200 W
  ]);
  const data = decodeIndoorBikeData(bytes);
  if (!data) throw new Error('expected parsed indoor bike data');
  assert.ok(Math.abs((data.speedKmh ?? 0) - 28.4) < 0.001);
  assert.equal(data.cadenceRpm, 88);
  assert.equal(data.resistanceLevel, 10);
  assert.equal(data.powerW, 200);
});

test('indoor bike data: bit0 set means NO speed field', () => {
  // flags: more-data bit0=1, power bit6. Payload starts directly with power.
  const flags = 0x0001 | 0x0040;
  const bytes = new Uint8Array([flags & 0xff, flags >> 8, 0x96, 0x00]);
  const data = decodeIndoorBikeData(bytes);
  if (!data) throw new Error('expected parsed indoor bike data');
  assert.equal(data.speedKmh, null);
  assert.equal(data.powerW, 150);
});

test('indoor bike data: full field set walks offsets correctly', () => {
  // speed, avg speed, cadence, avg cadence, distance, resistance, power,
  // avg power, energy(5), HR, MET, elapsed
  const flags =
    0x0002 | 0x0004 | 0x0008 | 0x0010 | 0x0020 | 0x0040 | 0x0080 | 0x0100 |
    0x0200 | 0x0400 | 0x0800;
  const bytes = new Uint8Array([
    flags & 0xff, (flags >> 8) & 0xff,
    0xe8, 0x03, // speed 1000 -> 10 km/h
    0xe8, 0x03, // avg speed
    0xc8, 0x00, // cadence 200*0.5=100
    0xc8, 0x00, // avg cadence
    0x40, 0x42, 0x0f, // distance 1,000,000 m
    0x14, 0x00, // resistance 20
    0x2c, 0x01, // power 300
    0x2c, 0x01, // avg power
    10, 0, 20, 0, 1, // energy block
    145, // heart rate
    85, // MET 8.5
    0x58, 0x02, // elapsed 600 s
  ]);
  const data = decodeIndoorBikeData(bytes);
  if (!data) throw new Error('expected parsed indoor bike data');
  assert.equal(data.speedKmh, 10);
  assert.equal(data.cadenceRpm, 100);
  assert.equal(data.totalDistanceM, 1000000);
  assert.equal(data.resistanceLevel, 20);
  assert.equal(data.powerW, 300);
  assert.equal(data.heartRateBpm, 145);
  assert.equal(data.elapsedSeconds, 600);
});

test('indoor bike data: negative power (coasting) decodes signed', () => {
  const flags = 0x0040;
  const bytes = new Uint8Array([
    flags & 0xff, flags >> 8,
    0x00, 0x00, // speed 0
    0xf6, 0xff, // power -10
  ]);
  assert.equal(decodeIndoorBikeData(bytes)?.powerW, -10);
});

test('indoor bike data: truncated payloads return null, never throw', () => {
  assert.equal(decodeIndoorBikeData(new Uint8Array([])), null);
  assert.equal(decodeIndoorBikeData(new Uint8Array([0x40])), null);
  // flags promise power but payload ends after speed
  assert.equal(
    decodeIndoorBikeData(new Uint8Array([0x40, 0x00, 0x00, 0x00])),
    null,
  );
  // flags promise energy block, only 2 bytes follow
  assert.equal(
    decodeIndoorBikeData(new Uint8Array([0x01, 0x01, 1, 2])),
    null,
  );
});

test('target features parsing', () => {
  const word = (1 << 2) | (1 << 3) | (1 << 13);
  const bytes = new Uint8Array([
    0, 0, 0, 0,
    word & 0xff, (word >> 8) & 0xff, (word >> 16) & 0xff, (word >> 24) & 0xff,
  ]);
  assert.deepEqual(decodeTargetFeatures(bytes), {
    inclination: false,
    resistance: true,
    power: true,
    simulation: true,
  });
  assert.equal(decodeTargetFeatures(new Uint8Array([1, 2, 3])), null);
});

test('power and resistance range parsing', () => {
  assert.deepEqual(decodePowerRange(new Uint8Array([0, 0, 0xd0, 0x07, 1, 0])), {
    min: 0,
    max: 2000,
    increment: 1,
  });
  assert.deepEqual(
    decodeResistanceRange(new Uint8Array([0, 0, 0xe8, 0x03, 1, 0])),
    { min: 0, max: 100, increment: 0.1 },
  );
  assert.equal(decodePowerRange(new Uint8Array([0, 0])), null);
});

test('base64 round-trips every length class', () => {
  for (const bytes of [
    new Uint8Array([]),
    new Uint8Array([0x00]),
    new Uint8Array([0x05, 0xc8]),
    new Uint8Array([0x05, 0xc8, 0x00]),
    new Uint8Array([0x11, 0x00, 0x00, 0xf4, 0x01, 0x28, 0x33]),
    new Uint8Array([255, 254, 253, 252, 251]),
  ]) {
    assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  }
  // Known vector: 05 c8 00 -> "BcgA"
  assert.equal(bytesToBase64(new Uint8Array([0x05, 0xc8, 0x00])), 'BcgA');
  assert.deepEqual(base64ToBytes('BcgA'), new Uint8Array([0x05, 0xc8, 0x00]));
});
