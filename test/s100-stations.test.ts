// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The S-111 sampling engine, station part (src/s100SampleStations.ts).
 * Synthetic fixtures only; every written value is compared with `/vector`.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApiState, resolveVector } from '../dist/api.js';
import { BboxWrap, parseBboxWrap } from '../dist/bbox.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadHarmonicsDir } from '../dist/harmonics.js';
import { S100BudgetError, S100RequestError } from '../dist/s100Sample.js';
import { S100StationCounters, sampleS111Stations } from '../dist/s100SampleStations.js';
import { S111Data } from '../dist/s100Types.js';
import { createUtcefSource } from '../dist/utcef.js';
import { HOUR, T0, UtcefStationSpec, gribDirOf, uvFields, writeUtcefDir } from './grid-testutil.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const legacyData = loadHarmonicsDir(FIXTURES);

const box = (raw: string): BboxWrap => {
  const b = parseBboxWrap(raw);
  assert.ok(!('error' in b), raw);
  return b as BboxWrap;
};
const newCounters = (): S100StationCounters => ({ predictions: 0, claims: 0, stations: 0, steps: 0, values: 0 });
const utcefState = (files: Record<string, UtcefStationSpec[]>, extra: Partial<ApiState> = {}): ApiState => ({
  data: null,
  error: null,
  preferGrib: true,
  utcef: createUtcefSource(writeUtcefDir(files), 0),
  ...extra,
});

/** Every written value equals /vector at the station and time; returns the count compared. */
function assertMatchesVector(state: ApiState, data: S111Data, source: string): number {
  let compared = 0;
  data.instances.forEach((inst, ii) => {
    inst.times.forEach((t, ti) => {
      inst.stations!.ids.forEach((id, n) => {
        const sp = data.values[ii].speeds[ti][n];
        const dir = data.values[ii].directions[ti][n];
        if (Number.isNaN(sp)) return;
        const r = resolveVector(state, inst.stations!.latitude[n], inst.stations!.longitude[n], t);
        assert.ok(r && r.source === source, `/vector at ${id} t=${t}: ${r?.source}`);
        assert.ok(Math.abs(Math.abs(r.sample.speedKn) - sp) <= 0.0051, `speed ${r.sample.speedKn} vs ${sp}`);
        assert.ok(Math.abs(r.sample.direction! - dir) <= 0.051, `direction ${r.sample.direction} vs ${dir}`);
        assert.ok(sp >= 0 && dir >= 0 && dir < 360);
        compared++;
      });
    });
  });
  return compared;
}

const WIN = { start: T0, end: T0 + 6 * HOUR, stepMs: HOUR };
const SPECS: UtcefStationSpec[] = [
  ['S1', 53.2, 5.2],
  ['S2', 53.4, 5.4],
  ['S3', 53.0, 5.3],
];

test('UTCEF stations: one instance per dataset, own positions, values equal /vector', async () => {
  const state = utcefState({ 'a.utcef': SPECS, 'b.utcef': [['B1', 54.6, 5.2]] });
  state.datasetRank = () => [
    { id: 'A', type: 'utcef', files: ['a.utcef'] },
    { id: 'B', type: 'utcef', files: ['b.utcef'] },
  ];
  const out = await sampleS111Stations(state, { box: box('5,53,5.5,55'), ...WIN });
  assert.equal(out.layout, 'stations');
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['A', 'B'],
  );
  const a = out.instances[0];
  assert.equal(a.dataDynamicity, 2);
  assert.deepEqual(a.stations!.ids, ['S1', 'S2', 'S3']);
  assert.deepEqual(Array.from(a.stations!.latitude), [53.2, 53.4, 53.0]);
  assert.equal(a.times.length, 7);
  assert.equal(a.times[1] - a.times[0], HOUR);
  assert.equal(assertMatchesVector(state, out, 'utcef'), 7 * 4);
});

test('a station shadowed by a higher-priority GRIB is FILL while it is in range, valued after horizon + slack', async () => {
  const hours = [0, 1, 2, 3];
  const grib = createGribSource(
    gribDirOf({ 'g.grb2': hours.flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.5, v: 0.2, forecastHours: h })) }),
    0,
  );
  const state = utcefState({ 'u.utcef': [...SPECS, ['FAR', 54.5, 8.0]] }, { grib });
  state.datasetRank = () => [
    { id: 'G', type: 'grib2', files: ['g.grb2'] },
    { id: 'U', type: 'utcef', files: ['u.utcef'] },
  ];
  const out = await sampleS111Stations(state, { box: box('4.5,52.5,8.5,55'), ...WIN });
  const inst = out.instances[0];
  const ids = inst.stations!.ids;
  assert.ok(ids.includes('S1') && ids.includes('FAR'));
  const s1 = ids.indexOf('S1');
  const far = ids.indexOf('FAR');
  inst.times.forEach((t, i) => {
    const h = (t - T0) / HOUR;
    assert.equal(Number.isNaN(out.values[0].speeds[i][s1]), h <= 3, `S1 at ${h} h`); // GRIB last slot 3 h, +30 min slack
    assert.ok(!Number.isNaN(out.values[0].speeds[i][far]), 'outside the GRIB: always valued');
  });
  assertMatchesVector(state, out, 'utcef');
  // An explicit source ignores the higher-priority GRIB.
  const forced = await sampleS111Stations(state, { box: box('4.5,52.5,8.5,55'), ...WIN, source: 'U' });
  assert.ok(!Number.isNaN(forced.values[0].speeds[0][forced.instances[0].stations!.ids.indexOf('S1')]));
  await assert.rejects(sampleS111Stations(state, { box: box('4.5,52.5,8.5,55'), ...WIN, source: 'G' }), S100RequestError);
  await assert.rejects(sampleS111Stations(state, { box: box('4.5,52.5,8.5,55'), ...WIN, source: 'nope' }), S100RequestError);
});

test('legacy stations: only vector-capable ones, magnitude and the /grid direction', async () => {
  const state: ApiState = {
    data: legacyData,
    error: null,
    preferGrib: true,
    datasetRank: () => [{ id: 'H', type: 'harmonic', files: [] }],
  };
  const out = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), ...WIN });
  assert.equal(out.instances.length, 1);
  assert.equal(out.instances[0].datasetId, 'H');
  assert.deepEqual(out.instances[0].stations!.ids, ['test-sub-courants']); // the two reference stations have no axis
  assert.equal(assertMatchesVector(state, out, 'station'), 7);
});

test('antimeridian box: stations normalised to [-180, 180), both sides, values equal /vector', async () => {
  const state = utcefState({
    'a.utcef': [
      ['E', 11, 179.9],
      ['W', 12, -179.9],
      ['MID', 11.5, 0],
      ['ON', 11.2, 180],
    ],
  });
  const out = await sampleS111Stations(state, { box: box('179,10,-179,13'), ...WIN });
  const st = out.instances[0].stations!;
  assert.deepEqual(st.ids, ['E', 'W', 'ON']);
  assert.deepEqual(Array.from(st.longitude), [179.9, -179.9, -180]);
  for (const lon of st.longitude) assert.ok(lon >= -180 && lon < 180);
  assertMatchesVector(state, out, 'utcef');
});

test('cost: one prediction per owned station per step; budget error with a suggestion that works', async () => {
  const state = utcefState({ 'a.utcef': SPECS });
  const counters = newCounters();
  const bx = box('5,53,5.5,53.5');
  await sampleS111Stations(state, { box: bx, ...WIN }, { counters });
  assert.deepEqual(counters, { predictions: 21, claims: 0, stations: 3, steps: 7, values: 21 });
  // Default step is 30 min.
  const def = await sampleS111Stations(state, { box: bx, start: T0, end: T0 + 6 * HOUR });
  assert.equal(def.instances[0].times.length, 13);

  const req = { box: bx, start: T0, end: T0 + 6 * HOUR, stepMs: 600_000 }; // 37 steps x 3 = 111
  let err: S100BudgetError | undefined;
  const fresh = newCounters();
  await sampleS111Stations(state, req, { budget: 30, counters: fresh }).catch((e) => (err = e));
  assert.ok(err instanceof S100BudgetError);
  assert.equal(err.values, 111);
  assert.equal(fresh.predictions, 0, 'nothing predicted');
  assert.equal(err.suggestion.stepMs, 2_400_000); // 4 x 10 min: 10 steps x 3 = 30
  for (const sg of [{ stepMs: err.suggestion.stepMs }, { end: err.suggestion.end }]) {
    const ok = await sampleS111Stations(state, { ...req, ...sg } as typeof req, { budget: 30 });
    assert.ok(ok.instances[0].times.length * 3 <= 30);
  }
  // Fewer stations than one step: no suggestion at all.
  await assert.rejects(
    sampleS111Stations(state, req, { budget: 2 }),
    (e: S100BudgetError) => e.suggestion.end === undefined && e.suggestion.stepMs === undefined,
  );
});

test('request errors: bad step, no stations, no values', async () => {
  const state = utcefState({ 'a.utcef': SPECS });
  const bx = box('5,53,5.5,53.5');
  await assert.rejects(sampleS111Stations(state, { box: bx, ...WIN, stepMs: 1500 }), S100RequestError);
  await assert.rejects(sampleS111Stations(state, { box: bx, ...WIN, stepMs: 0 }), S100RequestError);
  await assert.rejects(sampleS111Stations(state, { box: bx, start: T0 + 1, end: T0 + HOUR }), S100RequestError);
  await assert.rejects(sampleS111Stations(state, { box: bx, start: T0 + HOUR, end: T0 }), S100RequestError);
  await assert.rejects(sampleS111Stations(state, { box: box('100,0,101,1'), ...WIN }), S100RequestError);
});

test('abort rejects with AbortError; large station sets yield inside a step', async () => {
  const many: UtcefStationSpec[] = [];
  for (let i = 0; i < 55; i++) for (let j = 0; j < 55; j++) many.push([`M${i}-${j}`, 53 + i * 0.005, 5 + j * 0.005]);
  const state = utcefState({ 'm.utcef': many });
  const bx = box('5,53,5.3,53.3');
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(sampleS111Stations(state, { box: bx, ...WIN }, { signal: pre.signal }), { name: 'AbortError' });
  const ctl = new AbortController();
  const p = sampleS111Stations(state, { box: bx, ...WIN }, { signal: ctl.signal });
  ctl.abort();
  await assert.rejects(p, { name: 'AbortError' });

  let ticks = 0;
  let running = true;
  const tick = () => {
    if (!running) return;
    ticks++;
    setImmediate(tick);
  };
  setImmediate(tick);
  let clock = 0;
  await sampleS111Stations(state, { box: bx, start: T0, end: T0 + HOUR, stepMs: HOUR }, { yieldMs: 20, now: () => (clock += 100) });
  running = false;
  // 3025 stations x 2 steps: 2 forced yields + about 6000 / 2048 chunk yields
  assert.ok(ticks >= 4, `ticks ${ticks}`);
});
