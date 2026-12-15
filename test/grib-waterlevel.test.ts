// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { loadGribDir, GRIB_TIME_SLACK_MS, GRIB_SINGLE_SLOT_SLACK_MS } from '../dist/gribcurrents.js';
import { isUsableWaterLevelField } from '../dist/grib2.js';
import { loadWaterLevelDir, levelSeriesInRange, waterLevelAt } from '../dist/gribwaterlevel.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { T0, HOUR, fld, gribDirOf, uvFields } from './grid-testutil.js';

/** A water-level field (discipline 10, category 3, parameter 1) on an n x n grid at 0.1 deg from (52.9, 4.9). */
function level(
  h: number,
  value: number | number[],
  opts: { n?: number; d?: number; refTime?: number; la1?: number; lo1?: number } = {},
): EncodeField {
  const n = opts.n ?? 5;
  const f = fld(1, 0, opts.la1 ?? 52.9, opts.lo1 ?? 4.9, opts.d ?? 0.1, n, h, opts.refTime ?? T0);
  return { ...f, category: 3, decScale: 3, values: Array.isArray(value) ? value : new Array(n * n).fill(value) };
}

test('loadWaterLevelDir: one slot per valid time on a grid, sampled bilinear in space and linear in time', () => {
  // Level rises along longitude (x = column index) and with time.
  const ramp = (base: number) => Array.from({ length: 25 }, (_, k) => base + 0.1 * (k % 5));
  const dir = gribDirOf({ 'wl.grb2': [level(0, ramp(1)), level(1, ramp(2)), level(2, ramp(3))] });
  const data = loadWaterLevelDir(dir)!;
  assert.equal(data.series.length, 1);
  assert.deepEqual(
    data.series[0].slots.map((s) => s.time),
    [T0, T0 + HOUR, T0 + 2 * HOUR],
  );
  assert.deepEqual(data.files, ['wl.grb2']);
  const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 2e-3, `${a} vs ${b}`);
  near(waterLevelAt(data, 52.9, 4.9, T0), 1.0); // a node
  near(waterLevelAt(data, 53.0, 5.05, T0), 1.15); // cell centre in x: base + 0.1 * 1.5
  near(waterLevelAt(data, 53.0, 5.05, T0 + HOUR / 2), 1.65); // half way between slots 0 and 1
  near(waterLevelAt(data, 53.0, 5.05, T0 + 1.25 * HOUR), 2.4);
  assert.equal(waterLevelAt(data, 60, 5, T0), null, 'outside the grid');
});

test('water-level sampling: NaN corners are dropped and the weights renormalised', () => {
  const values = new Array<number>(25).fill(2);
  values[0] = NaN; // node (0,0) is land
  const data = loadWaterLevelDir(gribDirOf({ 'wl.grb2': [level(0, values), level(1, values)] }))!;
  const v = waterLevelAt(data, 52.92, 4.92, T0)!; // next to the missing corner: the other three are all 2
  assert.ok(Math.abs(v - 2) < 2e-3, String(v));
  assert.equal(waterLevelAt(data, 52.9, 4.9, T0), null, 'exactly on the missing node, with no weight on the others');
});

test('water-level time slack: 30 min at the ends, 2 h for a single-slot series, null beyond', () => {
  const two = loadWaterLevelDir(gribDirOf({ 'a.grb2': [level(0, 1), level(1, 2)] }))!;
  assert.equal(waterLevelAt(two, 53, 5, T0 - GRIB_TIME_SLACK_MS)! > 0, true);
  assert.equal(waterLevelAt(two, 53, 5, T0 - GRIB_TIME_SLACK_MS - 1), null);
  assert.ok(Math.abs(waterLevelAt(two, 53, 5, T0 + HOUR + GRIB_TIME_SLACK_MS)! - 2) < 2e-3, 'clamped to the last field');
  assert.equal(levelSeriesInRange(two.series[0], T0 + HOUR + GRIB_TIME_SLACK_MS + 1), false);
  const one = loadWaterLevelDir(gribDirOf({ 'a.grb2': [level(0, 1)] }))!;
  assert.notEqual(waterLevelAt(one, 53, 5, T0 + GRIB_SINGLE_SLOT_SLACK_MS), null);
  assert.equal(waterLevelAt(one, 53, 5, T0 + GRIB_SINGLE_SLOT_SLACK_MS + 1), null);
});

test('water-level series: one per grid geometry (finest first); dedup per valid time by newest refTime, then later file name', () => {
  const dir = gribDirOf({
    'old.grb2': [level(6, 1, { refTime: T0 - 6 * HOUR }), level(7, 1, { refTime: T0 - 6 * HOUR })],
    'new.grb2': [level(0, 3, { refTime: T0 })], // newer cycle: wins at T0 only
    // Same cycle and valid time as old.grb2 at T0 + 1 h: the later file name wins.
    'z-tie.grb2': [level(7, 5, { refTime: T0 - 6 * HOUR })],
    // A coarser grid of its own.
    'coarse.grb2': [level(0, 9, { n: 5, d: 0.2 })],
  });
  const data = loadWaterLevelDir(dir)!;
  assert.equal(data.series.length, 2);
  assert.ok(data.series[0].grid.di < data.series[1].grid.di, 'finest first');
  const fine = data.series[0];
  assert.deepEqual(
    fine.slots.map((s) => [s.time - T0, s.file]),
    [
      [0, 'new.grb2'],
      [HOUR, 'z-tie.grb2'],
    ],
  );
  assert.deepEqual(fine.files, ['new.grb2', 'old.grb2', 'z-tie.grb2']);
  assert.ok(Math.abs(waterLevelAt(data, 53, 5, T0)! - 3) < 2e-3, 'the finest series answers where it has a value');
  // Outside the fine grid (north of it) the coarse series answers.
  assert.ok(Math.abs(waterLevelAt(data, 53.5, 5.1, T0)! - 9) < 2e-3);
});

test('water-level loader ignores current fields and reads only discipline 10 / category 3 / parameter 1', () => {
  const dir = gribDirOf({
    'cur.grb2': uvFields(52.9, 4.9, 0.1, 5),
    'mixed.grb2': [...uvFields(52.9, 4.9, 0.1, 5), level(0, 1.5)],
    'other.grb2': [{ ...level(0, 7), param: 2 }], // category 3, parameter 2: not water level
  });
  const data = loadWaterLevelDir(dir)!;
  assert.deepEqual(data.files, ['mixed.grb2']);
  assert.equal(loadWaterLevelDir(gribDirOf({ 'cur.grb2': uvFields(52.9, 4.9, 0.1, 5) })), null);
  assert.equal(loadWaterLevelDir('/nonexistent/sk-tc-dir'), null);
});

test('loadGribDir skips a water-level-only file silently; files with no usable field still warn', () => {
  const dir = gribDirOf({
    'cur.grb2': uvFields(52.9, 4.9, 0.1, 5),
    'wl.grb2': [level(0, 1), level(1, 2)],
    'other.grb2': [{ ...fld(7, 0, 52.9, 4.9, 0.1, 5), category: 5 }], // neither currents nor water level
  });
  const data = loadGribDir(dir)!;
  assert.deepEqual(data.files, ['cur.grb2']);
  assert.ok(!data.warnings.some((w) => w.startsWith('wl.grb2')), data.warnings.join('\n'));
  assert.ok(
    data.warnings.some((w) => w.startsWith('other.grb2') && w.includes('no ocean-current fields')),
    data.warnings.join('\n'),
  );
  // A directory of water-level files only: no series, no warning.
  const only = loadGribDir(gribDirOf({ 'wl.grb2': [level(0, 1)] }))!;
  assert.equal(only.series.length, 0);
  assert.deepEqual(only.warnings, []);
});

test('water level: surface type 160 at depth 0 is the surface; any other level is unusable and warns in both loaders', () => {
  const surface160 = loadWaterLevelDir(gribDirOf({ 'a.grb2': [{ ...level(0, 1.25), surfaceType: 160, surfaceValue: 0 }] }))!;
  assert.ok(Math.abs(waterLevelAt(surface160, 53, 5, T0)! - 1.25) < 2e-3);

  for (const bad of [
    { surfaceType: 160, surfaceValue: 10 },
    { surfaceType: 103, surfaceValue: 2 },
  ]) {
    const dir = gribDirOf({ 'bad.grb2': [{ ...level(0, 1), ...bad }] });
    const wl = loadWaterLevelDir(dir);
    assert.equal(wl, null);
    const cur = loadGribDir(dir)!;
    assert.ok(
      cur.warnings.some((w) => w.startsWith('bad.grb2') && w.includes('no ocean-current fields')),
      cur.warnings.join('\n'),
    );
  }
  // The water-level loader says why it found nothing (data object is null, so check via a second good file).
  const mixed = loadWaterLevelDir(
    gribDirOf({ 'bad.grb2': [{ ...level(0, 1), surfaceType: 160, surfaceValue: 10 }], 'ok.grb2': [level(0, 2)] }),
  )!;
  assert.deepEqual(mixed.files, ['ok.grb2']);
  assert.ok(
    mixed.warnings.some((w) => w.startsWith('bad.grb2') && w.includes('no usable water-level fields')),
    mixed.warnings.join('\n'),
  );
});

test('water level: the same (time, grid, cycle) twice in one file keeps the later message', () => {
  const data = loadWaterLevelDir(gribDirOf({ 'dup.grb2': [level(0, 1), level(0, 4)] }))!;
  assert.equal(data.series[0].slots.length, 1);
  assert.ok(Math.abs(waterLevelAt(data, 53, 5, T0)! - 4) < 2e-3);
});

test('water-level sampling: where one bracketing slot is missing the other answers (a ?? b), no blend', () => {
  const holey = new Array<number>(25).fill(1);
  for (let j = 0; j < 5; j++) holey[j * 5] = NaN; // column 0 missing at T0
  const data = loadWaterLevelDir(gribDirOf({ 'wl.grb2': [level(0, holey), level(1, 3)] }))!;
  assert.ok(Math.abs(waterLevelAt(data, 53.0, 4.9, T0 + HOUR / 4)! - 3) < 2e-3, 'only the later slot has a value');
  assert.ok(Math.abs(waterLevelAt(data, 53.0, 5.2, T0 + HOUR / 2)! - 2) < 2e-3, 'both: linear in time');
});

test('water level: skipped messages of a truncated file warn even though it yields no field; a clean current file stays silent', () => {
  const dir = gribDirOf({ 'ok.grb2': [level(0, 2)], 'cur.grb2': uvFields(52.9, 4.9, 0.1, 5) });
  const bytes = encodeGrib2File([level(0, 3)]);
  fs.writeFileSync(path.join(dir, 'trunc.grb2'), bytes.subarray(0, bytes.length - 20));
  const data = loadWaterLevelDir(dir)!;
  assert.deepEqual(data.files, ['ok.grb2']);
  assert.ok(
    data.warnings.some((w) => w.startsWith('trunc.grb2') && w.includes('truncated')),
    data.warnings.join('\n'),
  );
  assert.ok(!data.warnings.some((w) => w.startsWith('cur.grb2')), data.warnings.join('\n'));
});

test('water level: a current file whose parser skipped an unsupported message does not repeat that warning here', () => {
  const dir = gribDirOf({ 'ok.grb2': [level(0, 2)], 'cur.grb2': uvFields(52.9, 4.9, 0.1, 5) });
  // An edition-1 message appended to a valid current file: the parser skips it with a reason.
  const extra = Buffer.alloc(16);
  extra.write('GRIB', 0, 'latin1');
  extra[6] = 10;
  extra[7] = 1;
  extra.writeBigUInt64BE(16n, 8);
  fs.appendFileSync(path.join(dir, 'cur.grb2'), extra);
  const cur = loadGribDir(dir)!;
  assert.ok(
    cur.warnings.some((w) => w.startsWith('cur.grb2') && w.includes('edition')),
    `premise: ${cur.warnings.join('\n')}`,
  );
  const data = loadWaterLevelDir(dir)!;
  assert.ok(!data.warnings.some((w) => w.startsWith('cur.grb2')), data.warnings.join('\n'));
});

test('water level: an empty GRIB file warns; decoded current-only files stay silent', () => {
  const dir = gribDirOf({ 'ok.grb2': [level(0, 2)], 'cur.grb2': uvFields(52.9, 4.9, 0.1, 5) });
  fs.writeFileSync(path.join(dir, 'empty.grb2'), '');
  const data = loadWaterLevelDir(dir)!;
  assert.ok(
    data.warnings.some((w) => w.startsWith('empty.grb2')),
    data.warnings.join('\n'),
  );
  assert.ok(!data.warnings.some((w) => w.startsWith('cur.grb2')));
});

test('isUsableWaterLevelField: type 160 needs an explicit depth of 0 (a missing depth is not the surface)', () => {
  const f = (surfaceType: number | null, surfaceValue: number | null) =>
    ({ discipline: 10, paramCategory: 3, paramNumber: 1, surfaceType, surfaceValue }) as Parameters<typeof isUsableWaterLevelField>[0];
  assert.equal(isUsableWaterLevelField(f(null, null)), true);
  assert.equal(isUsableWaterLevelField(f(1, null)), true);
  assert.equal(isUsableWaterLevelField(f(160, 0)), true);
  assert.equal(isUsableWaterLevelField(f(160, null)), false);
  assert.equal(isUsableWaterLevelField(f(160, 10)), false);
});
