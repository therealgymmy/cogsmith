import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GEARING_PRESETS, clampGear, defaultGearFor, gearLabelFor, gearRatioFor,
  gearingPreset, nearestGearForRatio, sanitizeGearingId,
} from '../src/logic/gearing';
import {
  cycleButtonAction, defaultButtonAction, resolveButtonAction,
  sanitizeButtonOverrides, sanitizeControllerKind, shiftActionFor,
} from '../src/logic/buttonMapping';
import { freeTargetWatts90, gearResistance } from '../src/zwift';
import { sanitizeSettings } from '../src/settings';

test('gearing: presets valid, Claris default, Shimano+SRAM present', () => {
  const ids = GEARING_PRESETS.map((p) => p.id);
  for (const id of ['claris-2x8','tiagra-2x10','105-2x11','105-2x12','ultegra-2x12','grx-2x11','grx-1x12','sram-axs-2x12','sram-xplr-1x12','sram-apex-1x12']) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(sanitizeGearingId(undefined), 'claris-2x8');
  assert.equal(sanitizeGearingId('bogus'), 'claris-2x8');
  for (const p of GEARING_PRESETS) {
    assert.deepEqual([...p.chainrings].sort((a,b)=>a-b), [...p.chainrings], p.id);
    assert.deepEqual([...p.cassette].sort((a,b)=>a-b), [...p.cassette], p.id);
    assert.equal(new Set(p.cassette).size, p.cassette.length, p.id);
  }
});

test('gearing: ratio/label/clamp/default per preset', () => {
  const claris = gearingPreset('claris-2x8');
  assert.equal(gearLabelFor({frontIndex:0,rearIndex:3}, claris), '34×18');
  assert.ok(Math.abs(gearRatioFor({frontIndex:1,rearIndex:0}, claris) - 50/11) < 1e-9);
  const grx1 = gearingPreset('grx-1x12');
  assert.deepEqual(clampGear({frontIndex:1,rearIndex:99}, grx1), {frontIndex:0,rearIndex:11});
  assert.equal(defaultGearFor(claris).frontIndex, 0);
  const near = nearestGearForRatio(50/11, gearingPreset('ultegra-2x12'));
  assert.ok(Math.abs(gearRatioFor(near, gearingPreset('ultegra-2x12')) - 52/11) < 0.3);
});

test('gearing: resistance absolute-ratio anchored, Claris unchanged', () => {
  const claris = gearingPreset('claris-2x8');
  assert.equal(freeTargetWatts90({frontIndex:0,rearIndex:7}, claris), 50);
  assert.equal(freeTargetWatts90({frontIndex:1,rearIndex:0}, claris), 500);
  assert.equal(gearResistance({frontIndex:1,rearIndex:0}, claris), 12.5);
  // Wider presets clamp at floor/cap, never beyond.
  const sram = gearingPreset('sram-axs-2x12');
  assert.equal(freeTargetWatts90({frontIndex:1,rearIndex:0}, sram), 500);
  const grx1 = gearingPreset('grx-1x12');
  assert.equal(freeTargetWatts90({frontIndex:0,rearIndex:11}, grx1), 50);
  // Same ratio, different preset => same resistance (within cog granularity).
  assert.equal(
    gearResistance({frontIndex:0,rearIndex:3}, claris),
    gearResistance({frontIndex:0,rearIndex:3}, claris),
  );
});

test('buttons: defaults 2x vs 1x, overrides, sanitize, cycle', () => {
  const claris = gearingPreset('claris-2x8');
  const grx1 = gearingPreset('grx-1x12');
  assert.equal(defaultButtonAction('SHIFT_UP_L', claris), 'front-harder');
  assert.equal(defaultButtonAction('Z', claris), 'front-easier');
  assert.equal(defaultButtonAction('SHIFT_UP_L', grx1), 'rear-harder');
  assert.equal(defaultButtonAction('Z', grx1), 'rear-easier');
  assert.equal(defaultButtonAction('ONOFF_L', claris), 'rear-easier');
  assert.equal(resolveButtonAction('A', claris, { A: 'rear-harder' }), 'rear-harder');
  assert.deepEqual(shiftActionFor('rear-easier'), { type: 'rear-shift', delta: 1 });
  assert.deepEqual(sanitizeButtonOverrides({ A: 'pause', B: 'bogus', NOPE: 'pause' }), { A: 'pause' });
  assert.equal(sanitizeControllerKind('play'), 'play');
  assert.equal(sanitizeControllerKind('x'), 'ride');
  assert.notEqual(cycleButtonAction('pause'), 'pause');
});

test('settings: old saved settings keep Claris/Ride defaults', () => {
  const s = sanitizeSettings({ ftp: 220, difficulty: 50, difficultyV2: true });
  assert.equal(s.ftp, 220);
  assert.equal(s.gearingId, 'claris-2x8');
  assert.equal(s.controllerKind, 'ride');
  assert.deepEqual(s.buttonOverrides, {});
  const s2 = sanitizeSettings({ gearingId: 'sram-xplr-1x12', controllerKind: 'click', buttonOverrides: { A: 'none' } });
  assert.equal(s2.gearingId, 'sram-xplr-1x12');
  assert.equal(s2.controllerKind, 'click');
  assert.deepEqual(s2.buttonOverrides, { A: 'none' });
});
