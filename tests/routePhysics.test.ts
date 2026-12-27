import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_DIFFICULTY_PERCENT,
  DEFAULT_RIDER,
  MAX_SPEED_MPS,
  POINT_SPACING_M,
  RouteRide,
  gradeColor,
  routeSegmentsGeoJSON,
  speedForPower,
  trainerGradeForRoute,
  type BakedRoute,
  type RoutePoint,
} from '../src/logic/routePhysics';

const kmh = (mps: number) => mps * 3.6;
const near = (actual: number, expected: number, tolerance: number) =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `expected ${actual} to be within ${tolerance} of ${expected}`,
  );

/**
 * Synthetic eastbound route along the equator: `count` points at 10 m
 * spacing, elevation/grade from the callbacks. 0.00009° of longitude
 * is ~10 m at the equator.
 */
function syntheticRoute(
  count: number,
  eleAt: (index: number) => number,
  gradeAt: (index: number) => number,
): BakedRoute {
  const points: RoutePoint[] = [];
  let gainM = 0;
  let maxGradePercent = 0;
  for (let i = 0; i < count; i++) {
    points.push([i * 0.00009, 0, eleAt(i), gradeAt(i)]);
    if (i > 0) gainM += Math.max(0, eleAt(i) - eleAt(i - 1));
    maxGradePercent = Math.max(maxGradePercent, gradeAt(i));
  }
  return {
    id: 'synthetic',
    name: 'Synthetic',
    region: 'Test',
    distanceM: (count - 1) * POINT_SPACING_M,
    gainM,
    avgGradePercent: 0,
    maxGradePercent,
    points,
  };
}

/** 500 m flat at 100 m, then 500 m at 8% up to 140 m. */
const flatThenClimb = () =>
  syntheticRoute(
    101,
    (i) => (i <= 50 ? 100 : 100 + (i - 50) * 0.8),
    (i) => (i <= 50 ? 0 : 8),
  );

test('defaults match the design constants', () => {
  assert.deepEqual(DEFAULT_RIDER, {
    massKg: 80,
    cda: 0.32,
    crr: 0.004,
    eta: 0.97,
    airDensity: 1.225,
  });
  assert.equal(DEFAULT_DIFFICULTY_PERCENT, 50);
  assert.equal(POINT_SPACING_M, 10);
  near(kmh(MAX_SPEED_MPS), 70, 1e-9);
});

test('flat 200W is a brisk road speed', () => {
  const speed = kmh(speedForPower(200, 0));
  assert.ok(speed >= 32 && speed <= 36, `got ${speed} km/h`);
});

test('8% grade at 250W is climbing speed', () => {
  const speed = kmh(speedForPower(250, 8));
  assert.ok(speed >= 11 && speed <= 14, `got ${speed} km/h`);
});

test('0W on the flat (or uphill) is stopped', () => {
  assert.equal(speedForPower(0, 0), 0);
  assert.equal(speedForPower(0, 5), 0);
  assert.equal(speedForPower(-50, 0), 0);
});

test('0W on a -6% descent coasts fast, under the cap', () => {
  const speed = speedForPower(0, -6);
  assert.ok(kmh(speed) > 30, `got ${kmh(speed)} km/h`);
  assert.ok(speed <= MAX_SPEED_MPS);
});

test('steep descent is capped at 70 km/h even with power', () => {
  assert.equal(speedForPower(0, -15), MAX_SPEED_MPS);
  assert.equal(speedForPower(400, -15), MAX_SPEED_MPS);
  assert.equal(speedForPower(5000, 0), MAX_SPEED_MPS);
});

test('speed rises with power and falls with grade and mass', () => {
  assert.ok(speedForPower(300, 0) > speedForPower(200, 0));
  assert.ok(speedForPower(200, 4) < speedForPower(200, 0));
  assert.ok(
    speedForPower(250, 8, { ...DEFAULT_RIDER, massKg: 100 }) <
      speedForPower(250, 8),
  );
  // Partial rider params merge over the defaults.
  near(
    speedForPower(250, 8, { massKg: 100 }),
    speedForPower(250, 8, { ...DEFAULT_RIDER, massKg: 100 }),
    1e-9,
  );
});

test('trainer grade scales by difficulty, defaulting to 50% (the rider, Dec 23, 2026)', () => {
  assert.equal(trainerGradeForRoute(8, 50), 4);
  assert.equal(trainerGradeForRoute(8, 100), 8);
  assert.equal(trainerGradeForRoute(8, 10), 0.8);
  assert.equal(trainerGradeForRoute(8, 0), 0);
  assert.equal(trainerGradeForRoute(8), 4); // default 50%
  assert.equal(trainerGradeForRoute(-4, 50), -2);
});

test('trainer grade floors descents at -5 and clamps to KICKR range', () => {
  assert.equal(trainerGradeForRoute(-20, 50), -5);
  assert.equal(trainerGradeForRoute(-20, 100), -5);
  assert.equal(trainerGradeForRoute(20, 100), 16);
  assert.equal(trainerGradeForRoute(12, 100), 12);
});

test('trainer difficulty clamps to 0..100', () => {
  assert.equal(trainerGradeForRoute(8, 150), 8);
  assert.equal(trainerGradeForRoute(8, -10), 0);
});

test('gradeColor bands and boundaries', () => {
  assert.equal(gradeColor(-6), '#3e9be9');
  assert.equal(gradeColor(-1.01), '#3e9be9');
  assert.equal(gradeColor(-1), '#7bc47f');
  assert.equal(gradeColor(0), '#7bc47f');
  assert.equal(gradeColor(3), '#7bc47f');
  assert.equal(gradeColor(3.01), '#f5c542');
  assert.equal(gradeColor(6), '#f5c542');
  assert.equal(gradeColor(6.01), '#ff8a5c');
  assert.equal(gradeColor(9), '#ff8a5c');
  assert.equal(gradeColor(9.01), '#e5484d');
  assert.equal(gradeColor(15), '#e5484d');
});

test('RouteRide starts at the first point, eastbound', () => {
  const ride = new RouteRide(flatThenClimb());
  assert.equal(ride.distanceM, 0);
  assert.equal(ride.speedMps, 0);
  assert.equal(ride.gradePercent, 0);
  assert.equal(ride.eleM, 100);
  assert.equal(ride.lon, 0);
  assert.equal(ride.lat, 0);
  near(ride.bearingDeg, 90, 0.01);
  assert.equal(ride.finished, false);
  assert.equal(ride.elapsedSec, 0);
  assert.equal(ride.gainM, 0);
  assert.deepEqual(ride.state.distanceM, ride.distanceM);
});

test('RouteRide advances at the modeled speed on the flat', () => {
  const ride = new RouteRide(flatThenClimb());
  const expected = speedForPower(200, 0);
  ride.tick(10, 200);
  near(ride.distanceM, expected * 10, 0.5);
  near(ride.speedMps, expected, 0.01);
  assert.equal(ride.elapsedSec, 10);
  assert.equal(ride.gradePercent, 0);
  assert.equal(ride.gainM, 0);
});

test('RouteRide interpolates position, grade, and elevation', () => {
  // Grade ramps 0 -> 10 -> 20% across the first two segments.
  const route = syntheticRoute(
    11,
    (i) => 100 + i * i * 0.5,
    (i) => i * 10,
  );
  const ride = new RouteRide(route);
  // Ride exactly 5 m: halfway between point 0 and point 1. Power is
  // high enough to stay on the speed cap as grade ramps, so the
  // distance is exact.
  ride.tick(5 / MAX_SPEED_MPS, 5000);
  near(ride.distanceM, 5, 0.05);
  near(ride.lon, 0.000045, 1e-6);
  near(ride.gradePercent, 5, 0.1);
  near(ride.eleM, 100.25, 0.05);
  near(ride.bearingDeg, 90, 0.01);
});

test('RouteRide bearing follows the segment direction', () => {
  const north: BakedRoute = {
    id: 'north',
    name: 'North',
    region: 'Test',
    distanceM: 20,
    gainM: 0,
    avgGradePercent: 0,
    maxGradePercent: 0,
    points: [
      [0, 0, 0, 0],
      [0, 0.00009, 0, 0],
      [0, 0.00018, 0, 0],
    ],
  };
  near(new RouteRide(north).bearingDeg, 0, 0.01);
});

test('RouteRide picks up the climb grade and accumulates gain', () => {
  const ride = new RouteRide(flatThenClimb());
  // Long tick at high power: sub-stepping must sample the climb grade
  // rather than sailing through it at flat speed.
  ride.tick(120, 300);
  assert.ok(ride.distanceM > 500, `distance ${ride.distanceM}`);
  near(ride.gradePercent, 8, 0.01);
  near(ride.speedMps, speedForPower(300, 8), 0.05);
  near(ride.gainM, ride.eleM - 100, 0.5);
  assert.ok(ride.gainM > 0);
});

test('RouteRide remaining: distance to end, gain to summit', () => {
  const ride = new RouteRide(flatThenClimb());
  const atStart = ride.remaining();
  assert.equal(atStart.distanceM, 1000);
  near(atStart.gainM, 40, 1e-9);
  near(atStart.gainToSummitM, 40, 1e-9);
  near(atStart.distanceToSummitM, 1000, 1e-9);
  near(atStart.remainingGainM, 40, 1e-9);

  ride.tick(60, 300);
  const later = ride.remaining();
  near(later.distanceM, 1000 - ride.distanceM, 1e-9);
  near(later.gainM, 140 - ride.eleM, 0.5);
  near(later.remainingGainM, 140 - ride.eleM, 0.5);
});

test('RouteRide turns around at the end and loops back', () => {
  const ride = new RouteRide(flatThenClimb());
  ride.seek(990);
  assert.equal(ride.direction, 1);
  near(ride.gradePercent, 8, 0.01);
  const outBearing = ride.bearingDeg;
  ride.tick(10, 250); // crosses 1000m end, returns down the climb
  assert.equal(ride.finished, false);
  assert.equal(ride.direction, -1);
  assert.equal(ride.leg, 2);
  assert.ok(ride.distanceM < 1000, 'heading back toward start');
  assert.ok(ride.gradePercent < 0, `return grade reversed, got ${ride.gradePercent}`);
  near(Math.abs(((ride.bearingDeg - outBearing + 540) % 360) - 180), 180, 1);
  assert.ok(ride.traveledM > 10);
  const rem = ride.remaining();
  near(rem.distanceM, ride.distanceM, 1e-9);
});

test('RouteRide loops at the start too, legs keep counting', () => {
  const ride = new RouteRide(flatThenClimb());
  ride.tick(10000, 250); // many out-and-back legs, never finishes
  assert.equal(ride.finished, false);
  assert.ok(ride.leg > 2, `leg ${ride.leg}`);
  assert.ok(ride.distanceM >= 0 && ride.distanceM <= 1000);
  assert.ok(ride.traveledM > 1000);
  assert.ok(ride.gainM > 40, 'gain accumulates each climbing leg');
  near(ride.elapsedSec, 10000, 0.01);
});

test('RouteRide clock runs while stopped at 0W', () => {
  const ride = new RouteRide(flatThenClimb());
  ride.tick(30, 0);
  assert.equal(ride.distanceM, 0);
  assert.equal(ride.speedMps, 0);
  assert.equal(ride.elapsedSec, 30);
  assert.equal(ride.finished, false);
});

test('RouteRide coasts downhill at 0W', () => {
  const route = syntheticRoute(
    101,
    (i) => 200 - i * 0.6,
    () => -6,
  );
  const ride = new RouteRide(route);
  ride.tick(10, 0);
  assert.ok(kmh(ride.speedMps) > 30);
  assert.ok(ride.distanceM > 100);
  assert.equal(ride.gainM, 0);
});

test('RouteRide handles an empty route without throwing', () => {
  const ride = new RouteRide({
    id: 'empty',
    name: 'Empty',
    region: 'Test',
    distanceM: 0,
    gainM: 0,
    avgGradePercent: 0,
    maxGradePercent: 0,
    points: [],
  });
  assert.equal(ride.finished, true);
  ride.tick(10, 200);
  assert.equal(ride.distanceM, 0);
  assert.deepEqual(ride.remaining(), {
    distanceM: 0,
    gainM: 0,
    distanceToSummitM: 0,
    gainToSummitM: 0,
    remainingGainM: 0,
  });
});

test('routeSegmentsGeoJSON merges consecutive same-color segments', () => {
  const grades = [0, 0, 0, 8, 8, 0];
  const route = syntheticRoute(grades.length, () => 100, (i) => grades[i]!);
  const geojson = routeSegmentsGeoJSON(route);
  assert.equal(geojson.type, 'FeatureCollection');
  assert.equal(geojson.features.length, 2);

  const [green, orange] = geojson.features;
  assert.equal(green!.properties.color, '#7bc47f');
  assert.equal(green!.geometry.type, 'LineString');
  // Segments 0-1, 1-2, 2-3 merge: 4 coordinates, [lon, lat] order.
  assert.equal(green!.geometry.coordinates.length, 4);
  assert.deepEqual(green!.geometry.coordinates[0], [0, 0]);
  assert.deepEqual(green!.geometry.coordinates[3], [3 * 0.00009, 0]);

  assert.equal(orange!.properties.color, '#ff8a5c');
  assert.equal(orange!.geometry.coordinates.length, 3);
  // Runs share the boundary point so the line has no gap.
  assert.deepEqual(
    orange!.geometry.coordinates[0],
    green!.geometry.coordinates[3],
  );
  assert.deepEqual(orange!.geometry.coordinates[2], [5 * 0.00009, 0]);
});

test('routeSegmentsGeoJSON splits on every color change', () => {
  const grades = [-5, 0, 5, 7, 12, 0];
  const route = syntheticRoute(grades.length, () => 100, (i) => grades[i]!);
  const geojson = routeSegmentsGeoJSON(route);
  assert.deepEqual(
    geojson.features.map((f) => f.properties.color),
    ['#3e9be9', '#7bc47f', '#f5c542', '#ff8a5c', '#e5484d'],
  );
  for (const feature of geojson.features) {
    assert.equal(feature.type, 'Feature');
    assert.equal(feature.geometry.coordinates.length, 2);
  }
});

test('routeSegmentsGeoJSON of a single point is empty', () => {
  const route = syntheticRoute(1, () => 100, () => 0);
  assert.deepEqual(routeSegmentsGeoJSON(route), {
    type: 'FeatureCollection',
    features: [],
  });
});

import {
  followEventForRegionChange,
  nextCameraFollow,
  pitchForGrade,
  zoomForSpeed,
} from '../src/logic/roadCamera';

test('drag pauses camera follow; recenter resumes; programmatic moves never pause', () => {
  assert.equal(nextCameraFollow('following', followEventForRegionChange(true)), 'free');
  assert.equal(nextCameraFollow('free', followEventForRegionChange(true)), 'free');
  assert.equal(nextCameraFollow('following', followEventForRegionChange(false)), 'following');
  assert.equal(nextCameraFollow('free', followEventForRegionChange(false)), 'free');
  assert.equal(nextCameraFollow('free', { type: 'recenter' }), 'following');
});

test('chase-cam zoom/pitch curves unchanged', () => {
  assert.equal(zoomForSpeed(0), 15.6);
  assert.equal(zoomForSpeed(80), 14.2);
  assert.equal(pitchForGrade(-6), 38);
  assert.equal(pitchForGrade(0), 50);
  assert.equal(pitchForGrade(8), 54);
});


// ---- Baked route data invariants (gentle rolling routes, the rider
// Dec 23 2026). Lives here, not a new test file: adding the file to
// package.json's test script changes packageJson:scripts, which is
// an Expo fingerprint source — the OTA runtime would no longer
// match the installed build.
const routesDir = join(process.cwd(), 'src', 'routes');
const indexTs = readFileSync(join(routesDir, 'index.ts'), 'utf8');
const orderedIds = [...indexTs.matchAll(/from '\.\/([a-z0-9-]+)\.json'/g)].map((m) => m[1]!);
const routes: BakedRoute[] = orderedIds.map(
  (id) => JSON.parse(readFileSync(join(routesDir, `${id}.json`), 'utf8')) as BakedRoute,
);

const ROLLING_IDS = ['lucas-valley', 'pinehurst-road', 'redwood-road', 'grizzly-peak'];

test('ten baked routes, gentle rollers first, avg grade ascending', () => {
  assert.equal(routes.length, 10);
  assert.deepEqual(orderedIds.slice(0, 4), ROLLING_IDS);
  for (let i = 1; i < routes.length; i++) {
    assert.ok(
      routes[i]!.avgGradePercent >= routes[i - 1]!.avgGradePercent,
      `${routes[i]!.id} avg ${routes[i]!.avgGradePercent} < ${routes[i - 1]!.id} ${routes[i - 1]!.avgGradePercent}`,
    );
  }
});

test('avgGradePercent is gain/distance for every route (not net)', () => {
  for (const r of routes) {
    const expected = (r.gainM / r.distanceM) * 100;
    assert.ok(
      Math.abs(r.avgGradePercent - expected) < 0.02,
      `${r.id}: avg ${r.avgGradePercent} vs gain/dist ${expected.toFixed(2)}`,
    );
  }
});

test('rolling routes: gentle avg, moderate max, real descents and flats, net climbing', () => {
  for (const id of ROLLING_IDS) {
    const r = routes.find((x) => x.id === id)!;
    assert.ok(r.avgGradePercent >= 1 && r.avgGradePercent <= 3, `${id} avg ${r.avgGradePercent}`);
    assert.ok(r.maxGradePercent <= 12, `${id} max ${r.maxGradePercent}`);
    assert.ok(r.distanceM >= 7000 && r.distanceM <= 20000, `${id} distance ${r.distanceM}`);
    const grades = r.points.map((p) => p[3]);
    const descShare = grades.filter((g) => g < -1).length / grades.length;
    const flatShare = grades.filter((g) => Math.abs(g) < 1).length / grades.length;
    assert.ok(descShare > 0.2, `${id} descending share ${(descShare * 100).toFixed(0)}%`);
    assert.ok(flatShare > 0.08, `${id} flat share ${(flatShare * 100).toFixed(0)}%`);
    const net = r.points[r.points.length - 1]![2] - r.points[0]![2];
    assert.ok(net > 40, `${id} net gain ${net.toFixed(0)}m`);
    assert.ok(r.gainM > net * 1.8, `${id} gain ${r.gainM} should far exceed net ${net.toFixed(0)} (rollers)`);
  }
});

test('rolling descent grade reaches the trainer negative, difficulty-scaled', () => {
  const redwood = routes.find((x) => x.id === 'redwood-road')!;
  // ~1.4 km in: the baked profile descends at about -6%.
  const descentGrade = redwood.points[140]![3];
  assert.ok(descentGrade < -4, `redwood grade at 1.4km ${descentGrade}`);
  assert.ok(trainerGradeForRoute(descentGrade, 100) <= -4);
  const at50 = trainerGradeForRoute(descentGrade, 50);
  assert.ok(at50 < 0 && at50 > trainerGradeForRoute(descentGrade, 100));
  assert.equal(trainerGradeForRoute(0, 50), 0);
});
