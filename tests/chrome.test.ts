import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_CLIMB_ID,
  deviceStatusAccessibilityLabel,
  ergProgramsEntryVisible,
  statusDotColor,
} from '../src/logic/chrome';
import { DEFAULT_DIFFICULTY_PERCENT } from '../src/logic/routePhysics';
import { roadStartButtonLabel } from '../src/logic/timer';

// Canvas mockup changes approved Dec 27 2026. Structural assertions
// read App.tsx so a reintroduced top bar / ERG Programs button /
// duplicate route name fails the suite, not just a screenshot.
const appSource = readFileSync(join(__dirname, '..', '..', 'App.tsx'), 'utf8');

test('ERG program settings entry exists on ERG screen only', () => {
  assert.equal(ergProgramsEntryVisible('erg'), true);
  assert.equal(ergProgramsEntryVisible('free'), false);
  assert.equal(ergProgramsEntryVisible('road'), false);
  assert.equal(ergProgramsEntryVisible('builder'), false);
});

test('no ERG Programs button and no top bar in the chrome', () => {
  assert.ok(!appSource.includes('accessibilityLabel="ERG Programs"'),
    'ERG Programs button must not render (Free/Road/ERG chrome)');
  assert.ok(!appSource.includes('styles.topBar'), 'top bar style must be gone');
  assert.ok(!appSource.includes('styles.topWidget'), 'top widgets must be gone');
  // The programs sheet title remains, reachable via ERG program row.
  assert.ok(appSource.includes('accessibilityLabel="Change ERG program"'));
  assert.ok(appSource.includes('ergProgramsEntryVisible(uiMode)'));
});

test('compact top-right status dots + gear are present', () => {
  assert.ok(appSource.includes('styles.statusClusterRow'));
  assert.ok(appSource.includes("deviceStatusAccessibilityLabel('trainer', trainerPhase)"));
  assert.ok(appSource.includes("deviceStatusAccessibilityLabel('controller', controllerPhase)"));
  assert.ok(appSource.includes('accessibilityLabel="Settings"'));
  assert.ok(appSource.includes('styles.gearButton'));
});

test('status dot colours reflect connection phase', () => {
  assert.equal(statusDotColor('connected'), '#8fd18b');
  assert.equal(statusDotColor('searching'), '#f0b24a');
  assert.equal(statusDotColor('connecting'), '#f0b24a');
  assert.equal(statusDotColor('found'), '#f0b24a');
  assert.equal(statusDotColor('notfound'), '#e06c5a');
  assert.equal(statusDotColor('error'), '#e06c5a');
  assert.equal(deviceStatusAccessibilityLabel('trainer', 'connected'), 'Trainer: Connected');
  assert.equal(deviceStatusAccessibilityLabel('controller', 'searching'), 'Ride controller: Searching…');
  assert.equal(deviceStatusAccessibilityLabel('trainer', 'notfound'), 'Trainer: Not found');
});

test('Road route name renders once: list row, not preview overlay', () => {
  // Selected route name in the climb list row + ride banner only;
  // the elevation preview must not repeat route.name.
  const previewStart = appSource.indexOf('const elevationPreview');
  const previewEnd = appSource.indexOf('const powerChart', previewStart);
  const preview = appSource.slice(previewStart, previewEnd);
  assert.ok(!preview.includes('route.name'),
    'elevation preview must not duplicate the route name');
  assert.ok(appSource.includes('{route.name}'), 'climb list row shows the name');
});

test('Ride Select defaults: Redwood selected, difficulty 50%, plain Start', () => {
  assert.equal(DEFAULT_CLIMB_ID, 'redwood-road');
  assert.ok(appSource.includes('useState(DEFAULT_CLIMB_ID)'));
  assert.equal(DEFAULT_DIFFICULTY_PERCENT, 50);
  assert.equal(roadStartButtonLabel(), 'Start');
  assert.ok(appSource.includes('CLIMBS'), 'climb list header present');
});
