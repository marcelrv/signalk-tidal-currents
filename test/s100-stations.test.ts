// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The S-111 sampling engine, station part (src/s100SampleStations.ts).
 * Synthetic fixtures only; every written value is compared with `/vector`.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApiState, resolveVector } from '../dist/api.js';
import { BboxWrap, parseBboxWrap } from '../dist/bbox.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadHarmonicsDir } from '../dist/harmonics.js';
import { resolveBuildCounts } from '../dist/resolve.js';
import { S100BudgetError, S100RequestError, S100_MAX_STEPS } from '../dist/s100Sample.js';
import { sampleS111Grid } from '../dist/s100Sample.js';
import { S100StationCounters, sampleS111Stations } from '../dist/s100SampleStations.js';
import { createAnswerPool } from '../dist/s100Pool.js';
import { S111Data } from '../dist/s100Types.js';
import { createUtcefSource } from '../dist/utcef.js';
import { HOUR, T0, UtcefStationSpec, gribDirOf, rect, uvFields, writeUtcefDir } from './grid-testutil.js';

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

test('antimeridian box: both sides, a station on the antimeridian is written as 180, values equal /vector', async () => {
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
  assert.deepEqual(Array.from(st.longitude), [179.9, -179.9, 180]);
  for (const lon of st.longitude) assert.ok(lon >= -180 && lon <= 180);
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
  try {
    await sampleS111Stations(state, { box: bx, start: T0, end: T0 + HOUR, stepMs: HOUR }, { yieldMs: 20, now: () => (clock += 100) });
  } finally {
    running = false;
  }
  // 3025 stations x 2 steps: 2 forced yields + about 6000 / 2048 chunk yields
  assert.ok(ticks >= 4, `ticks ${ticks}`);
});

test('antimeridian station longitude: 180 inside a box ending at 180 or crossing, -180 inside a plain box starting at -180', async () => {
  for (const lon of [180, -180]) {
    const state = utcefState({ 'a.utcef': [['AM', 11, lon]] });
    const at = async (raw: string) => (await sampleS111Stations(state, { box: box(raw), ...WIN })).instances[0].stations!.longitude[0];
    assert.equal(await at('170,10,180,13'), 180, `plain box ending at 180, station ${lon}`);
    assert.equal(await at('-180,10,-170,13'), -180, `plain box starting at -180, station ${lon}`);
    assert.equal(await at('179,10,-179,13'), 180, `crossing box, station ${lon}`);
    assert.equal(await at('-180,10,180,13'), 180, `world box, station ${lon}`);
  }
});

test('a coastline (time-dependent) station is decided per step with claimAt', async () => {
  // 5x5 GRIB at 52.0/4.0: the 3x3 block around node 12 (52.2, 4.2) is NaN from hour 1 on; a UTCEF station sits on it.
  const n = 5;
  const hole = (h: number) =>
    Array.from({ length: n * n }, (_, k) => ([6, 7, 8, 11, 12, 13, 16, 17, 18].includes(k) && h >= 1 ? NaN : 0.4));
  const grib = createGribSource(
    gribDirOf({ 'g.grb2': [0, 1, 2, 3].flatMap((h) => uvFields(52.0, 4.0, 0.1, n, { u: hole(h), v: hole(h), forecastHours: h })) }),
    0,
  );
  const state = utcefState({ 'u.utcef': [['COAST', 52.2, 4.2]] }, { grib });
  state.datasetRank = () => [
    { id: 'G', type: 'grib2', files: ['g.grb2'] },
    { id: 'U', type: 'utcef', files: ['u.utcef'] },
  ];
  const counters = newCounters();
  const out = await sampleS111Stations(state, { box: box('4,52,4.5,52.5'), start: T0, end: T0 + 3 * HOUR, stepMs: HOUR }, { counters });
  assert.ok(counters.claims > 0, `claims ${counters.claims}`);
  const sp = out.values[0].speeds.map((a: Float32Array) => a[0]);
  assert.ok(Number.isNaN(sp[0]), 'GRIB still has a value there at hour 0');
  assert.ok(sp.slice(1).every((x: number) => !Number.isNaN(x)));
  for (let i = 0; i < 4; i++) assert.equal(resolveVector(state, 52.2, 4.2, T0 + i * HOUR)?.source, i === 0 ? 'grib' : 'utcef');
  assertMatchesVector(state, out, 'utcef');
});

test('legacy stations behind a GRIB: FILL while the GRIB is in range, valued after horizon + slack', async () => {
  const grib = createGribSource(
    gribDirOf({ 'g.grb2': [0, 1, 2].flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.5, v: 0.2, forecastHours: h })) }),
    0,
  );
  const stack = [
    { id: 'G', type: 'grib2' as const, files: ['g.grb2'] },
    { id: 'H', type: 'harmonic' as const, files: [] },
  ];
  const state: ApiState = { data: legacyData, error: null, preferGrib: true, grib, datasetRank: () => stack };
  const out = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), ...WIN });
  out.instances[0].times.forEach((t, i) =>
    assert.equal(Number.isNaN(out.values[0].speeds[i][0]), (t - T0) / HOUR <= 2, `h=${(t - T0) / HOUR}`),
  );
  assertMatchesVector(state, out, 'station');
});

test('duplicate stations across datasets: the losing copy is FILL; an unowned file is labelled utcef:<file>', async () => {
  const files = {
    'a.utcef': [['X', 53.2, 5.2]] as UtcefStationSpec[],
    'b.utcef': [
      ['Y', 53.2, 5.2],
      ['Z', 54.6, 5.2],
    ] as UtcefStationSpec[],
  };
  const state = utcefState(files);
  const stack = [
    { id: 'A', type: 'utcef' as const, files: ['a.utcef'] },
    { id: 'B', type: 'utcef' as const, files: ['b.utcef'] },
  ];
  state.datasetRank = () => stack;
  const out = await sampleS111Stations(state, { box: box('5,53,5.5,55'), ...WIN });
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['A', 'B'],
  );
  const b = out.instances[1];
  const y = b.stations!.ids.indexOf('Y');
  const z = b.stations!.ids.indexOf('Z');
  assert.ok(out.values[1].speeds.every((a: Float32Array) => Number.isNaN(a[y]) && !Number.isNaN(a[z])));
  assertMatchesVector(state, out, 'utcef');
  // No stack entry owns the file: the label comes from the file name.
  const orphan = await sampleS111Stations(utcefState(files), { box: box('5,53,5.5,55'), ...WIN });
  assert.deepEqual(
    orphan.instances.map((i) => i.datasetId),
    ['utcef:a.utcef', 'utcef:b.utcef'],
  );
});

test("a station inside another station's representative_area loses its own position", async () => {
  const state = utcefState({
    'a.utcef': [
      ['P', 53.2, 5.2, rect(5.0, 53.0, 5.5, 53.5)],
      ['Q', 53.25, 5.25],
    ],
  });
  const out = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), ...WIN });
  const ids = out.instances[0].stations!.ids;
  assert.deepEqual(ids, ['P', 'Q']);
  assert.ok(out.values[0].speeds.every((a: Float32Array) => !Number.isNaN(a[0]) && Number.isNaN(a[1])));
  assertMatchesVector(state, out, 'utcef');
});

test('ownWin arrays are built once per kind and range key, not per step', async () => {
  const grib = createGribSource(
    gribDirOf({ 'g.grb2': [0, 1, 2, 3].flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.5, v: 0.2, forecastHours: h })) }),
    0,
  );
  const stack = [
    { id: 'G', type: 'grib2' as const, files: ['g.grb2'] },
    { id: 'U', type: 'utcef' as const, files: ['u.utcef'] },
    { id: 'H', type: 'harmonic' as const, files: [] },
  ];
  const state: ApiState = {
    data: legacyData,
    error: null,
    preferGrib: true,
    grib,
    utcef: createUtcefSource(
      writeUtcefDir({
        'u.utcef': [
          ['FAR', 54.5, 8.0],
          ['S1', 53.2, 5.2],
        ],
      }),
      0,
    ),
    datasetRank: () => stack, // memoised: one snapshot
  };
  const before = resolveBuildCounts.ownWin;
  const out = await sampleS111Stations(state, { box: box('4.5,52.5,8.5,55'), start: T0, end: T0 + 12 * HOUR, stepMs: 30 * 60_000 }, {});
  assert.equal(out.instances[0].times.length, 25);
  // 2 kinds (utcef, legacy) x 2 range keys (GRIB in range / past its horizon + slack) over 25 steps
  assert.ok(resolveBuildCounts.ownWin - before <= 4, `builds ${resolveBuildCounts.ownWin - before}`);
  assert.ok(resolveBuildCounts.ownWin - before >= 2);
});

test('step arrays are views on ONE shared buffer per quantity', async () => {
  const state = utcefState({ 'a.utcef': SPECS });
  const out = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), ...WIN });
  for (const arrs of [out.values[0].speeds, out.values[0].directions]) {
    assert.equal(arrs.length, 7);
    arrs.forEach((a, i) => {
      assert.equal(a.buffer, arrs[0].buffer);
      assert.equal(a.length, 3);
      assert.equal(a.byteOffset, i * 3 * 4);
    });
    assert.equal(arrs[0].buffer.byteLength, 7 * 3 * 4);
  }
  assertMatchesVector(state, out, 'utcef');
});

test('the step cap refuses 1 s steps over a long window, whatever the value budget; the suggestions work', async () => {
  const state = utcefState({ 'a.utcef': [['S1', 53.2, 5.2]] });
  const req = { box: box('5,53,5.5,53.5'), start: T0, end: T0 + 30_000_000, stepMs: 1000 }; // 30,001 steps, 1 station
  let err: S100BudgetError | undefined;
  const counters = newCounters();
  await sampleS111Stations(state, req, { counters }).catch((e) => (err = e));
  assert.ok(err instanceof S100BudgetError);
  assert.equal(err.steps, 30_001);
  assert.equal(counters.predictions, 0);
  assert.equal(err.suggestion.stepMs, 2000);
  assert.equal(err.suggestion.end, T0 + (S100_MAX_STEPS - 1) * 1000);
  const a = await sampleS111Stations(state, { ...req, stepMs: err.suggestion.stepMs });
  assert.equal(a.instances[0].times.length, 15_001);
  const b = await sampleS111Stations(state, { ...req, end: err.suggestion.end! });
  assert.equal(b.instances[0].times.length, S100_MAX_STEPS);
});

test('directions stay in [0, 360): UTCEF just below 360 (rounds to 360) is written as 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-tc-dir-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'd.utcef'),
      JSON.stringify({
        metadata: { schema_version: '1.0.0' },
        dataset: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              id: 'N',
              geometry: { type: 'Point', coordinates: [5.2, 53.2] },
              properties: {
                prediction_method: 'harmonic_constituents_currents',
                data_unit_speed: 'meters_per_second',
                harmonic_constituents: { M2: { u_amplitude: 0, u_phase_g: 0, v_amplitude: 0, v_phase_g: 0 } },
                mean_offset: { u_residual: -1e-8, v_residual: 1 },
              },
            },
          ],
        },
      }),
    );
    const state: ApiState = { data: null, error: null, preferGrib: true, utcef: createUtcefSource(dir, 0) };
    const out = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), ...WIN });
    assert.ok(out.values[0].directions.every((a: Float32Array) => a[0] === 0));
    assert.equal(resolveVector(state, 53.2, 5.2, T0)?.sample.direction, 360, 'the resolver itself reports 360 here');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Legacy flood/ebb directions are normalised at parse time (360 reads as 0), so only the guard exists there.
});

test('an explicit source labels the instance with the requested id even when another entry owns the same file', async () => {
  const state = utcefState({ 'a.utcef': SPECS });
  state.datasetRank = () => [
    { id: 'A', type: 'utcef', files: ['a.utcef'] },
    { id: 'B', type: 'utcef', files: ['a.utcef'] },
  ];
  const merged = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), ...WIN });
  assert.equal(merged.instances[0].datasetId, 'A');
  const b = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), ...WIN, source: 'B' });
  assert.deepEqual(
    b.instances.map((i) => i.datasetId),
    ['B'],
  );
  // Two harmonic entries: the legacy stations are named by the first one only (the id /coverage lists); a later one is unknown.
  const legacy: ApiState = {
    data: legacyData,
    error: null,
    preferGrib: true,
    datasetRank: () => [
      { id: 'H1', type: 'harmonic', files: [] },
      { id: 'H2', type: 'harmonic', files: [] },
    ],
  };
  const lb = await sampleS111Stations(legacy, { box: box('5,53,5.5,53.5'), ...WIN, source: 'H1' });
  assert.equal(lb.instances[0].datasetId, 'H1');
  await assert.rejects(sampleS111Stations(legacy, { box: box('5,53,5.5,53.5'), ...WIN, source: 'H2' }), /unknown source/);
  const lm = await sampleS111Stations(legacy, { box: box('5,53,5.5,53.5'), ...WIN });
  assert.equal(lm.instances[0].datasetId, 'H1');
});

test('start and end beyond the Date range are refused (stations and grid)', async () => {
  const state = utcefState({ 'a.utcef': SPECS });
  const bx = box('5,53,5.5,53.5');
  await assert.rejects(sampleS111Stations(state, { box: bx, start: 8_640_000_000_001_000, end: 8_640_000_000_002_000 }), S100RequestError);
  await assert.rejects(sampleS111Stations(state, { box: bx, start: T0, end: 8_640_000_000_001_000 }), S100RequestError);
  await assert.rejects(sampleS111Grid(state, { box: bx, start: T0, end: 8_640_000_000_001_000 }), S100RequestError);
});

test('budget: a step or end whose times leave every station shadowed is a bound; one that reaches a value stays a suggestion', async () => {
  // A GRIB (hours 0..3, +30 min slack) owns all three stations up to 3.5 h; the UTCEF stations are valued after that.
  const hours = [0, 1, 2, 3];
  const grib = createGribSource(
    gribDirOf({ 'g.grb2': hours.flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.5, v: 0.2, forecastHours: h })) }),
    0,
  );
  const state = utcefState({ 'u.utcef': SPECS }, { grib });
  state.datasetRank = () => [
    { id: 'G', type: 'grib2', files: ['g.grb2'] },
    { id: 'U', type: 'utcef', files: ['u.utcef'] },
  ];
  const bx = box('4.9,52.9,5.5,53.5');
  const errOf = async (req: Parameters<typeof sampleS111Stations>[1], budget: number): Promise<S100BudgetError> => {
    const e = await sampleS111Stations(state, req, { budget }).then(
      () => undefined,
      (x: unknown) => x,
    );
    assert.ok(e instanceof S100BudgetError, String(e));
    return e;
  };
  // 37 steps x 3 = 111 > 30. End at 90 min: all shadowed. Step 40 min reaches 4 h: valued.
  const wide = await errOf({ box: bx, start: T0, end: T0 + 6 * HOUR, stepMs: 600_000 }, 30);
  assert.equal(wide.suggestion.stepMs, 2_400_000);
  assert.equal(wide.bound?.end, T0 + 90 * 60_000);
  assert.equal(wide.suggestion.end, undefined);
  assert.match(wide.message, /fits the budget but was not verified as a usable retry/);
  const ok = await sampleS111Stations(state, { box: bx, start: T0, end: T0 + 6 * HOUR, stepMs: wide.suggestion.stepMs }, { budget: 30 });
  assert.ok(ok.values[0].speeds.some((s) => Array.from(s).some((x) => !Number.isNaN(x))));
  await assert.rejects(
    sampleS111Stations(state, { box: bx, start: T0, end: wide.bound!.end!, stepMs: 600_000 }, { budget: 30 }),
    S100RequestError,
  );
  // A window inside the shadow: both the coarser step and the earlier end hold no values.
  const inside = await errOf({ box: bx, start: T0, end: T0 + 3 * HOUR, stepMs: 600_000 }, 20);
  assert.equal(inside.suggestion.stepMs, undefined);
  assert.equal(inside.bound?.stepMs, 2_400_000);
  assert.equal(inside.bound?.end, T0 + 50 * 60_000);
});

test('budget: an abort that arrives while a suggestion is verified rejects with AbortError', async () => {
  const state = utcefState({ 'a.utcef': SPECS });
  const ac = new AbortController();
  const now = () => {
    ac.abort(); // first read happens in the probe's own run, after the budget check
    return 0;
  };
  await assert.rejects(
    sampleS111Stations(
      state,
      { box: box('5,53,5.5,53.5'), start: T0, end: T0 + 6 * HOUR, stepMs: 600_000 },
      { budget: 30, signal: ac.signal, now },
    ),
    (e: Error) => e.name === 'AbortError',
  );
});

test('alloc from an answer pool: station output identical to the default, no standalone allocs on a reused slab', async () => {
  const state = utcefState({ 'a.utcef': SPECS, 'b.utcef': [['B1', 54.6, 5.2]] });
  state.datasetRank = () => [
    { id: 'A', type: 'utcef', files: ['a.utcef'] },
    { id: 'B', type: 'utcef', files: ['b.utcef'] },
  ];
  const req = { box: box('5,53,5.5,55'), ...WIN };
  const plain = await sampleS111Stations(state, req);
  const pool = createAnswerPool({ slabFloats: 1 << 16, schedule: () => ({ cancel() {} }) });
  let lease = pool.lease();
  assert.deepEqual({ ...(await sampleS111Stations(state, req, { alloc: lease.alloc })), issued: 0 }, { ...plain, issued: 0 });
  lease.release();
  const before = pool.stats().standaloneAllocs;
  assert.equal(before, 0);
  assert.ok(pool.stats().capacity > 0);
  lease = pool.lease();
  assert.deepEqual({ ...(await sampleS111Stations(state, req, { alloc: lease.alloc })), issued: 0 }, { ...plain, issued: 0 });
  assert.equal(pool.stats().standaloneAllocs, before);
  lease.release();
});
