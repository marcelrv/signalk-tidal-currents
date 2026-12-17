// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The S-111 sampling engine, GRIB part (src/s100Sample.ts). Synthetic fixtures
 * only; every written value is compared with the resolver (`/vector`).
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { ApiState, resolveVector } from '../dist/api.js';
import { BboxWrap, parseBboxWrap } from '../dist/bbox.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { S100BudgetError, S100RequestError, S100SampleCounters, S100_MAX_STEPS, sampleS111Grid } from '../dist/s100Sample.js';
import { S100Instance, S111Data, instanceNodes } from '../dist/s100Types.js';
import { createAnswerPool } from '../dist/s100Pool.js';
import { createUtcefSource } from '../dist/utcef.js';
import { EncodeField } from './grib2-testutil.js';
import { HOUR, T0, fld, gribDirOf, uvFields, writeUtcefDir } from './grid-testutil.js';

const box = (raw: string): BboxWrap => {
  const b = parseBboxWrap(raw);
  assert.ok(!('error' in b), raw);
  return b as BboxWrap;
};

/** Per-node u/v that differ from node to node, so a mis-indexed node shows. */
const ramp = (n: number, a: number, b: number): number[] =>
  Array.from({ length: n * n }, (_, k) => a + (k % n) * 0.05 + Math.floor(k / n) * b);

/** u/v fields for the given forecast hours of one n x n grid. */
function series(la1: number, lo1: number, d: number, n: number, hours: number[], u: number[], v: number[], refTime = T0) {
  return hours.flatMap((h) => uvFields(la1, lo1, d, n, { u, v, forecastHours: h, refTime }));
}

const hoursTo = (n: number): number[] => Array.from({ length: n }, (_, h) => h);

function stateOf(
  files: Record<string, ReturnType<typeof series>>,
  stack?: Array<{ id: string; files: string[] }>,
  extra: Partial<ApiState> = {},
) {
  const state: ApiState = {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(gribDirOf(files), 0),
    datasetRank: stack ? () => stack.map((e) => ({ ...e, type: 'grib2' as const })) : undefined,
    ...extra,
  };
  return state;
}

const newCounters = (): S100SampleCounters => ({ claims: 0, layerProbes: 0, samples: 0, nodes: 0, values: 0, claimPasses: 0 });

/** Node (lon, lat) of node n of an instance. */
function nodeAt(i: S100Instance, n: number): [number, number] {
  const g = i.grid!;
  return [g.origin[0] + (n % g.columns) * g.spacing[0], g.origin[1] + Math.floor(n / g.columns) * g.spacing[1]];
}

/** Every written value equals /vector at that node and time; returns how many were compared. */
function assertMatchesVector(state: ApiState, data: S111Data): number {
  let compared = 0;
  data.instances.forEach((inst, ii) => {
    const nodes = instanceNodes(inst);
    inst.times.forEach((t, ti) => {
      for (let n = 0; n < nodes; n++) {
        const sp = data.values[ii].speeds[ti][n];
        const dir = data.values[ii].directions[ti][n];
        if (Number.isNaN(sp)) {
          assert.ok(Number.isNaN(dir));
          continue;
        }
        const [lon, lat] = nodeAt(inst, n);
        const r = resolveVector(state, lat, lon, t);
        assert.ok(r && r.source === 'grib', `/vector at ${lat},${lon} t=${t}`);
        assert.ok(Math.abs(r.sample.speedKn - sp) <= 0.0051, `speed ${r.sample.speedKn} vs ${sp} at ${lat},${lon}`);
        if (sp > 0.01) {
          const dd = Math.abs(((r.sample.direction! - dir + 540) % 360) - 180);
          assert.ok(dd <= 0.051, `direction ${r.sample.direction} vs ${dir}`);
        }
        assert.ok(dir >= 0 && dir < 360 && sp >= 0);
        compared++;
      }
    });
  });
  return compared;
}

const W = box('4.9,52.9,5.5,53.5');
const WIN = { start: T0, end: T0 + 24 * HOUR };

test('single GRIB: nodes row by row from SW, values equal /vector, knots and degrees TOWARD', async () => {
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, 7, [0, 1, 2], ramp(7, 0.2, 0.03), ramp(7, -0.1, 0.02)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const out = await sampleS111Grid(state, { box: W, ...WIN });
  assert.equal(out.layout, 'grid');
  assert.equal(out.instances.length, 1);
  const inst = out.instances[0];
  assert.equal(inst.datasetId, 'dsA');
  assert.equal(inst.dataDynamicity, 5);
  assert.deepEqual(inst.times, [T0, T0 + HOUR, T0 + 2 * HOUR]);
  const g = inst.grid!;
  assert.equal(g.columns, 7);
  assert.equal(g.rows, 7);
  assert.ok(Math.abs(g.origin[0] - 4.9) < 1e-9 && Math.abs(g.origin[1] - 52.9) < 1e-9);
  assert.ok(Math.abs(g.spacing[0] - 0.1) < 1e-9 && Math.abs(g.spacing[1] - 0.1) < 1e-9);
  assert.equal(out.values[0].speeds.length, 3);
  // Node order: index 1 is one column east, index `columns` one row north.
  const [lon1, lat1] = nodeAt(inst, 1);
  assert.ok(Math.abs(lon1 - 5.0) < 1e-9 && Math.abs(lat1 - 52.9) < 1e-9);
  const [lon7, lat7] = nodeAt(inst, 7);
  assert.ok(Math.abs(lon7 - 4.9) < 1e-9 && Math.abs(lat7 - 53.0) < 1e-9);
  // Node 0: u=0.2, v=-0.1 m/s; knots = m/s / 0.514444, direction toward = atan2(u, v) in [0, 360).
  assert.ok(Math.abs(out.values[0].speeds[0][0] - Math.hypot(0.2, -0.1) / 0.514444) < 1e-3);
  assert.ok(Math.abs(out.values[0].directions[0][0] - (Math.atan2(0.2, -0.1) * 180) / Math.PI) < 1e-3);
  assert.equal(assertMatchesVector(state, out), 3 * 49);
});

test('two GRIB datasets with priority: owners match /vector, the lower one is FILL under the higher one', async () => {
  const files = {
    'fine.grb2': series(52.9, 4.9, 0.1, 7, [0, 1], ramp(7, 0.3, 0.02), ramp(7, 0.1, 0.01)),
    'coarse.grb2': series(52.0, 4.0, 0.5, 9, [0, 1], ramp(9, 1, 0.1), ramp(9, 0.5, 0.05)),
  };
  const state = stateOf(files, [
    { id: 'fine', files: ['fine.grb2'] },
    { id: 'coarse', files: ['coarse.grb2'] },
  ]);
  const out = await sampleS111Grid(state, { box: box('4,52,8,56'), ...WIN });
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['fine', 'coarse'],
  );
  assertMatchesVector(state, out);
  // Coarse nodes inside the fine grid (4.9..5.5 x 52.9..53.5) are FILL; the ones outside carry values.
  const ci = out.instances[1];
  let inside = 0;
  let outside = 0;
  for (let n = 0; n < instanceNodes(ci); n++) {
    const [lon, lat] = nodeAt(ci, n);
    const isIn = lon >= 4.9 - 1e-9 && lon <= 5.5 + 1e-9 && lat >= 52.9 - 1e-9 && lat <= 53.5 + 1e-9;
    const v = out.values[1].speeds[0][n];
    if (isIn) {
      inside++;
      assert.ok(Number.isNaN(v), `coarse node ${lat},${lon} sits under the fine grid`);
    } else {
      outside++;
      assert.ok(!Number.isNaN(v));
    }
  }
  assert.ok(inside > 0 && outside > 0);
  assert.equal(instanceNodes(out.instances[0]), 49);
  // Reversed priority: the coarse grid owns everything it covers, so the fine instance is dropped.
  const rev = stateOf(files, [
    { id: 'coarse', files: ['coarse.grb2'] },
    { id: 'fine', files: ['fine.grb2'] },
  ]);
  const out2 = await sampleS111Grid(rev, { box: box('4,52,8,56'), ...WIN });
  assert.deepEqual(
    out2.instances.map((i) => i.datasetId),
    ['coarse'],
  );
  assertMatchesVector(rev, out2);
});

test('land stays FILL even with a UTCEF station within reach', async () => {
  const n = 7;
  const land = (base: number) =>
    Array.from({ length: n * n }, (_, k) => (Math.abs((k % n) - 3) <= 1 && Math.abs(Math.floor(k / n) - 3) <= 1 ? NaN : base));
  const dir = writeUtcefDir({ 's.utcef': [['S1', 53.2, 5.2]] });
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, n, [0, 1], land(0.5), land(0.2)) }, [{ id: 'dsA', files: ['a.grb2'] }], {
    utcef: createUtcefSource(dir, 0),
  });
  const out = await sampleS111Grid(state, { box: W, ...WIN });
  const centre = 3 * n + 3; // lat 53.2, lon 5.2: the station's own position, inside the NaN block
  assert.ok(Number.isNaN(out.values[0].speeds[0][centre]));
  assert.ok(Number.isNaN(out.values[0].directions[1][centre]));
  // The premise: the resolver does answer there (from the station); the sampler must not copy that.
  assert.equal(resolveVector(state, 53.2, 5.2, T0)?.source, 'utcef');
  assert.equal(out.values[0].speeds[0].filter((x: number) => !Number.isNaN(x)).length, 49 - 9);
  assertMatchesVector(state, out);
});

test('a 72 h GRIB in a 7-day window: instance times end with the GRIB (UTCEF is not an instance)', async () => {
  const dir = writeUtcefDir({ 's.utcef': [['S1', 53.2, 5.2]] });
  const state = stateOf(
    { 'a.grb2': series(52.9, 4.9, 0.1, 3, hoursTo(73), ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)) },
    [{ id: 'dsA', files: ['a.grb2'] }],
    {
      utcef: createUtcefSource(dir, 0),
    },
  );
  const out = await sampleS111Grid(state, { box: W, start: T0, end: T0 + 7 * 24 * HOUR });
  assert.equal(out.instances.length, 1);
  const t = out.instances[0].times;
  assert.equal(t.length, 73);
  assert.equal(t[t.length - 1], T0 + 72 * HOUR);
  assertMatchesVector(state, out);
});

test('a higher-priority GRIB with a shorter horizon hands over after its range + slack; never two owners', async () => {
  const state = stateOf(
    {
      'a.grb2': series(52.9, 4.9, 0.1, 4, hoursTo(25), ramp(4, 0.4, 0.1), ramp(4, 0.1, 0.1)),
      'b.grb2': series(52.9, 4.9, 0.1, 4, hoursTo(73), ramp(4, 0.9, 0.1), ramp(4, 0.3, 0.1)),
    },
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
  );
  const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.2,53.2'), start: T0, end: T0 + 7 * 24 * HOUR });
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['A', 'B'],
  );
  const [a, b] = out.instances;
  assert.equal(a.times[a.times.length - 1], T0 + 24 * HOUR);
  assert.equal(b.times[b.times.length - 1], T0 + 72 * HOUR);
  assert.equal(instanceNodes(a), instanceNodes(b));
  const nodes = instanceNodes(a);
  const aVals = new Map(a.times.map((t, i) => [t, out.values[0].speeds[i]]));
  b.times.forEach((t, i) => {
    const bv = out.values[1].speeds[i];
    const av = aVals.get(t);
    for (let n = 0; n < nodes; n++) {
      if (av) assert.ok(Number.isNaN(av[n]) || Number.isNaN(bv[n]), `two owners at node ${n}, t=${t}`);
    }
    // A (in range up to 24 h + 30 min slack) owns every node there; B only afterwards.
    if (t <= T0 + 24 * HOUR) assert.ok(Array.from(bv).every(Number.isNaN), `B must be FILL at ${(t - T0) / HOUR} h`);
    else
      assert.ok(
        Array.from(bv).every((x) => !Number.isNaN(x)),
        `B must own ${(t - T0) / HOUR} h`,
      );
  });
  assertMatchesVector(state, out);
});

test('antimeridian: a 0-360 grid crossing 180 and a crossing box give two instances, longitudes in range, values equal /vector', async () => {
  // Nodes at stored lon 178..182 (180 is node 2), lat 10..14.
  const state = stateOf({ 'a.grb2': series(10, 178, 1, 5, [0, 1], ramp(5, 0.3, 0.1), ramp(5, 0.2, 0.05)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const out = await sampleS111Grid(state, { box: box('177,10,-177,14'), start: T0, end: T0 + 2 * HOUR });
  assert.equal(out.instances.length, 2);
  const [east, west] = out.instances;
  assert.deepEqual([east.grid!.origin[0], east.grid!.columns], [178, 3]); // 178, 179, 180
  assert.deepEqual([west.grid!.origin[0], west.grid!.columns], [-179, 2]); // -179, -178
  for (const i of out.instances) {
    assert.equal(i.grid!.rows, 5);
    for (let n = 0; n < instanceNodes(i); n++) {
      const lon = nodeAt(i, n)[0];
      assert.ok(lon >= -180 && lon <= 180);
    }
  }
  assert.equal(assertMatchesVector(state, out), 2 * 25);
  // A plain box on the west side only: one instance, no wrap; the node on the antimeridian is -180 there.
  const one = await sampleS111Grid(state, { box: box('-180,10,-177,14'), start: T0, end: T0 + 2 * HOUR });
  assert.equal(one.instances.length, 1);
  assert.deepEqual([one.instances[0].grid!.origin[0], one.instances[0].grid!.columns], [-180, 3]);
});

test('stride keeps every stride-th node from the grid index 0 (nested lattices)', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 9, [0, 1], ramp(9, 0.3, 0.02), ramp(9, 0.1, 0.01)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const bx = box('4.15,52.15,4.75,52.75');
  const full = await sampleS111Grid(state, { box: bx, ...WIN });
  const byCoord = (o: S111Data, ti: number) => {
    const m = new Map<string, number>();
    const i = o.instances[0];
    for (let n = 0; n < instanceNodes(i); n++) {
      const [lon, lat] = nodeAt(i, n);
      m.set(`${lat.toFixed(4)},${lon.toFixed(4)}`, o.values[0].speeds[ti][n]);
    }
    return m;
  };
  const f = byCoord(full, 1);
  for (const s of [2, 4]) {
    const out = await sampleS111Grid(state, { box: bx, ...WIN, stride: s });
    const g = out.instances[0].grid!;
    assert.ok(Math.abs(g.spacing[0] - 0.1 * s) < 1e-9);
    const m = byCoord(out, 1);
    assert.ok(m.size > 0 && m.size < f.size);
    for (const [k, v] of m) {
      assert.ok(f.has(k), `${k} is a native node`);
      assert.equal(f.get(k), v);
      const [lat, lon] = k.split(',').map(Number);
      assert.equal(Math.round((lat - 52.0) / 0.1) % s, 0);
      assert.equal(Math.round((lon - 4.0) / 0.1) % s, 0);
    }
  }
  // Stride 4 nests in stride 2.
  const m2 = byCoord(await sampleS111Grid(state, { box: bx, ...WIN, stride: 2 }), 0);
  for (const k of byCoord(await sampleS111Grid(state, { box: bx, ...WIN, stride: 4 }), 0).keys()) assert.ok(m2.has(k));
  await assert.rejects(sampleS111Grid(state, { box: bx, ...WIN, stride: 0 }), S100RequestError);
});

test('budget: error before sampling with a suggestion that succeeds when applied', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 9, hoursTo(12), ramp(9, 0.3, 0.02), ramp(9, 0.1, 0.01)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const req = { box: box('4,52,4.8,52.8'), start: T0, end: T0 + 12 * HOUR };
  const budget = 300; // 81 nodes x 12 steps = 972
  const counters = newCounters();
  let err: S100BudgetError | undefined;
  try {
    await sampleS111Grid(state, req, { budget, counters });
  } catch (e) {
    err = e as S100BudgetError;
  }
  assert.ok(err instanceof S100BudgetError);
  assert.equal(err.values, 972);
  assert.equal(err.budget, budget);
  assert.equal(counters.claims, 0, 'nothing sampled');
  assert.equal(err.suggestion.stride, 2); // 5x5 = 25 nodes x 12 = 300
  assert.equal(err.suggestion.end, T0 + 2 * HOUR); // 81 x 3 steps = 243
  const ok1 = await sampleS111Grid(state, { ...req, stride: err.suggestion.stride }, { budget });
  assert.equal(ok1.instances[0].times.length, 12);
  const ok2 = await sampleS111Grid(state, { ...req, end: err.suggestion.end! }, { budget });
  assert.deepEqual(ok2.instances[0].times, [T0, T0 + HOUR, T0 + 2 * HOUR]);
  // A budget below one step has no window suggestion, and no stride gets the 12 steps of even one node under 10.
  await assert.rejects(
    sampleS111Grid(state, req, { budget: 10 }),
    (e: S100BudgetError) => e.suggestion.end === undefined && e.suggestion.stride === undefined,
  );
});

test('abort rejects with AbortError, before and during sampling', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 9, hoursTo(6), ramp(9, 0.3, 0.02), ramp(9, 0.1, 0.01)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(sampleS111Grid(state, { box: box('4,52,4.8,52.8'), ...WIN }, { signal: pre.signal }), { name: 'AbortError' });
  const ctl = new AbortController();
  const p = sampleS111Grid(state, { box: box('4,52,4.8,52.8'), ...WIN }, { signal: ctl.signal });
  ctl.abort();
  await assert.rejects(p, { name: 'AbortError' });
});

test('yields to the event loop between steps', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 5, hoursTo(5), ramp(5, 0.3, 0.02), ramp(5, 0.1, 0.01)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  let ran = false;
  const p = sampleS111Grid(state, { box: box('4,52,4.4,52.4'), ...WIN });
  setImmediate(() => (ran = true));
  assert.equal(ran, false);
  await p;
  assert.ok(ran, 'a setImmediate queued after the call ran before the sampler finished');
});

test('cost: claims are nodes x range keys, not nodes x times', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 9, hoursTo(10), ramp(9, 0.3, 0.02), ramp(9, 0.1, 0.01)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const counters = newCounters();
  const out = await sampleS111Grid(state, { box: box('4,52,4.8,52.8'), ...WIN }, { counters });
  assert.equal(counters.nodes, 81);
  assert.equal(counters.values, 810);
  assert.equal(counters.samples, 810);
  assert.equal(counters.claimPasses, 1);
  assert.equal(counters.claims, 81);
  assert.equal(out.instances[0].times.length, 10);
});

test('cost: a new range key re-claims all nodes once; partially defined nodes are claimed per step', async () => {
  const n = 5;
  const partial = (v: number, h: number) => Array.from({ length: n * n }, (_, k) => (k === 12 && h >= 1 ? NaN : v));
  const state = stateOf(
    {
      'a.grb2': [0, 1, 2, 3].flatMap((h) => uvFields(52.0, 4.0, 0.1, n, { u: partial(0.4, h), v: partial(0.1, h), forecastHours: h })),
      'b.grb2': series(52.0, 4.0, 0.1, n, hoursTo(7), ramp(n, 0.9, 0.1), ramp(n, 0.3, 0.1)),
    },
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
  );
  const counters = newCounters();
  const out = await sampleS111Grid(state, { box: box('4,52,4.4,52.4'), ...WIN }, { counters });
  const [a, b] = out.instances;
  assert.equal(a.times.length, 4);
  assert.equal(b.times.length, 7);
  // The centre node is NaN in A from hour 1 (a coastline cell: time dependent); B owns it where A has no value.
  assert.ok(!Number.isNaN(out.values[0].speeds[0][12]));
  assert.ok(Number.isNaN(out.values[0].speeds[1][12]));
  assertMatchesVector(state, out);
  // A: one range key; B: two (A in range / out of range); the type-rank fallback layer's merged series is left out of the plan (its files belong to the stack layers).
  // Far below nodes x times (25 x 11 = 275), flagged nodes re-claimed per step.
  assert.equal(counters.claimPasses, 3);
  assert.ok(counters.claims < 275, `claims ${counters.claims}`);
  assert.ok(counters.claims > 3 * 25, `claims ${counters.claims}`);
});

test('source=<id> answers wherever that dataset has a value; request errors', async () => {
  const files = {
    'a.grb2': series(52.0, 4.0, 0.1, 5, [0, 1], ramp(5, 0.3, 0.02), ramp(5, 0.1, 0.01)),
    'b.grb2': series(52.0, 4.0, 0.1, 5, [0, 1], ramp(5, 0.9, 0.02), ramp(5, 0.5, 0.01)),
  };
  const dir = writeUtcefDir({ 's.utcef': [['S1', 52.2, 4.2]] });
  const state = stateOf(
    files,
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
    { utcef: createUtcefSource(dir, 0) },
  );
  const bx = box('4,52,4.4,52.4');
  const merged = await sampleS111Grid(state, { box: bx, ...WIN });
  assert.deepEqual(
    merged.instances.map((i) => i.datasetId),
    ['A'],
  ); // B is fully shadowed by A: dropped
  const b = await sampleS111Grid(state, { box: bx, ...WIN, source: 'B' });
  assert.deepEqual(
    b.instances.map((i) => i.datasetId),
    ['B'],
  );
  assert.ok(Math.abs(b.values[0].speeds[0][0] - Math.hypot(0.9, 0.5) / 0.514444) < 1e-3);
  await assert.rejects(sampleS111Grid(state, { box: bx, ...WIN, source: 'nope' }), S100RequestError);
  await assert.rejects(sampleS111Grid(state, { box: box('100,0,101,1'), ...WIN }), S100RequestError);
  await assert.rejects(sampleS111Grid(state, { box: bx, start: T0 + 99 * HOUR, end: T0 + 100 * HOUR }), S100RequestError);
  await assert.rejects(sampleS111Grid(state, { box: bx, start: T0 + HOUR, end: T0 }), S100RequestError);
  await assert.rejects(sampleS111Grid({ ...state, grib: null }, { box: bx, ...WIN }), S100RequestError);
});

const MIN = 60_000;

test('claim pass and sea pass yield inside a step (fake clock)', async () => {
  const n = 60; // 3600 nodes > one chunk
  const state = stateOf({ 'a.grb2': series(10, 4, 0.1, n, [0], ramp(n, 0.3, 0.001), ramp(n, 0.1, 0.001)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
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
    await sampleS111Grid(state, { box: box('4,10,10,16'), ...WIN }, { yieldMs: 20, now: () => (clock += 100) });
  } finally {
    running = false;
  }
  // sea pass 1 + claim pass 1 + step 1 + in-step chunk 1 (the claim pass used to run in one block)
  assert.ok(ticks >= 4, `ticks ${ticks}`);
});

test('a grid stored 0..360 / -180..180 inclusive keeps one column on the wrap meridian and stays one instance', async () => {
  const wide = (lo1: number): EncodeField[] =>
    [2, 3].map((param) => ({
      param,
      refTime: T0,
      forecastHours: 0,
      la1: 0,
      lo1,
      dLat: 10,
      dLon: 10,
      ni: 37,
      nj: 3,
      values: Array.from({ length: 37 * 3 }, (_, k) => 0.2 + (k % 37) * 0.01 + (param === 3 ? 0.1 : 0)),
    }));
  for (const lo1 of [0, -180]) {
    const state = stateOf({ 'w.grb2': wide(lo1) }, [{ id: 'W', files: ['w.grb2'] }]);
    const out = await sampleS111Grid(state, { box: box('-180,0,180,20'), start: T0, end: T0 });
    assert.equal(out.instances.length, 1, `lo1=${lo1}`);
    const g = out.instances[0].grid!;
    assert.equal(g.columns, 36);
    assert.equal(g.origin[0], -170);
    assert.equal(g.rows, 3);
    assert.equal(assertMatchesVector(state, out), 36 * 3);
  }
});

test('budget: a fallback layer repeating stack datasets of one geometry is not counted; shadowed stack datasets still are', async () => {
  const files = {
    'a.grb2': series(52.9, 4.9, 0.1, 4, [0, 1, 2], ramp(4, 0.4, 0.1), ramp(4, 0.1, 0.1)),
    'b.grb2': series(52.9, 4.9, 0.1, 4, [0, 1, 2], ramp(4, 0.9, 0.1), ramp(4, 0.3, 0.1)),
  };
  const state = stateOf(files, [
    { id: 'A', files: ['a.grb2'] },
    { id: 'B', files: ['b.grb2'] },
  ]);
  const counters = newCounters();
  const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.2,53.2'), ...WIN }, { budget: 96, counters });
  assert.equal(counters.values, 96); // A and B (16 nodes x 3 steps each); the merged fallback series is left out
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['A'],
  ); // B is fully shadowed: counted in the budget, dropped from the output
});

test('stride suggestion never points at a stride with no nodes', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 9, hoursTo(12), ramp(9, 0.3, 0.02), ramp(9, 0.1, 0.01)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const req = { box: box('4.3,52.3,4.5,52.5'), start: T0, end: T0 + 12 * HOUR }; // indices 3..5: 9 nodes
  await assert.rejects(
    sampleS111Grid(state, req, { budget: 5 }),
    (e: S100BudgetError) => e.values === 108 && e.suggestion.stride === undefined,
  );
  await assert.rejects(sampleS111Grid(state, req, { budget: 20 }), (e: S100BudgetError) => e.suggestion.stride === 2);
});

test('a fallback instance is labelled from its answering file, grib:<basename> when no stack entry owns it', async () => {
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, 3, [0, 1], ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)) });
  const out = await sampleS111Grid(state, { box: W, ...WIN });
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['grib:a.grb2'],
  );
  // A stack entry that owns the file names it even for the type-rank layer.
  const other = stateOf(
    {
      'a.grb2': series(52.9, 4.9, 0.1, 3, [0, 1], ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)),
      'z.grb2': series(10, 10, 0.1, 3, [0], ramp(3, 1, 0), ramp(3, 1, 0)),
    },
    [{ id: 'Z', files: ['z.grb2'] }],
  );
  const out2 = await sampleS111Grid(other, { box: W, ...WIN });
  assert.deepEqual(
    out2.instances.map((i) => i.datasetId),
    ['grib:a.grb2'],
  );
});

test('merged: unstacked files on one grid are separate instances, one grib:<file> id each, values equal the per-file samples', async () => {
  const fields = (hours: number[], a: number) => series(52.9, 4.9, 0.1, 3, hours, ramp(3, a, 0.1), ramp(3, 0.1, 0.1));
  const dir = gribDirOf({ 'a.grb2': fields([0, 1], 0.4), 'b.grb2': fields([2, 3], 0.9) });
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.renameSync(path.join(dir, 'b.grb2'), path.join(dir, 'sub', 'b.grb2'));
  const state: ApiState = { data: null, error: null, preferGrib: true, grib: createGribSource(dir, 0) };
  const req = { box: W, start: T0, end: T0 + 3 * HOUR };
  const merged = await sampleS111Grid(state, req);
  assert.deepEqual(
    merged.instances.map((i) => i.datasetId),
    ['grib:a.grb2', 'grib:sub/b.grb2'],
  );
  assert.deepEqual(merged.instances[0].times, [T0, T0 + HOUR]);
  assert.deepEqual(merged.instances[1].times, [T0 + 2 * HOUR, T0 + 3 * HOUR]);
  for (const [k, id] of ['grib:a.grb2', 'grib:sub/b.grb2'].entries()) {
    const own = await sampleS111Grid(state, { ...req, source: id });
    const times = merged.instances[k].times;
    const idx = times.map((t) => own.instances[0].times.indexOf(t));
    assert.ok(idx.every((i) => i >= 0));
    times.forEach((_, ti) => {
      assert.deepEqual(Array.from(merged.values[k].speeds[ti]), Array.from(own.values[0].speeds[idx[ti]]));
      assert.deepEqual(Array.from(merged.values[k].directions[ti]), Array.from(own.values[0].directions[idx[ti]]));
    });
  }
});

test('merged: a request between two unstacked files still brackets on the merged series, each time in its own file instance', async () => {
  const fields = (hours: number[], a: number) => series(52.9, 4.9, 0.1, 3, hours, ramp(3, a, 0.1), ramp(3, 0.1, 0.1));
  const dir = gribDirOf({ 'a.grb2': fields([0, 1], 0.4), 'b.grb2': fields([3, 4], 0.9) });
  const state: ApiState = { data: null, error: null, preferGrib: true, grib: createGribSource(dir, 0) };
  const out = await sampleS111Grid(state, { box: W, start: T0 + 2 * HOUR, end: T0 + 2 * HOUR });
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['grib:a.grb2', 'grib:b.grb2'],
  );
  assert.deepEqual(out.instances[0].times, [T0 + HOUR]);
  assert.deepEqual(out.instances[1].times, [T0 + 3 * HOUR]);
});

test('merged: claims do not scale with the slot count for one unstacked grid', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 9, hoursTo(10), ramp(9, 0.3, 0.02), ramp(9, 0.1, 0.01)) });
  const counters = newCounters();
  const out = await sampleS111Grid(state, { box: box('4,52,4.8,52.8'), ...WIN }, { counters });
  assert.equal(out.instances[0].times.length, 10);
  assert.equal(counters.claims, 81);
});

test('times include the bracketing slots when the window lies between slots', async () => {
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 4, hoursTo(4), ramp(4, 0.3, 0.02), ramp(4, 0.1, 0.01)) }, [
    { id: 'dsA', files: ['a.grb2'] },
  ]);
  const bx = box('4,52,4.3,52.3');
  const between = await sampleS111Grid(state, { box: bx, start: T0 + HOUR + 10 * MIN, end: T0 + HOUR + 50 * MIN });
  assert.deepEqual(between.instances[0].times, [T0 + HOUR, T0 + 2 * HOUR]);
  const exact = await sampleS111Grid(state, { box: bx, start: T0 + HOUR, end: T0 + 2 * HOUR });
  assert.deepEqual(exact.instances[0].times, [T0 + HOUR, T0 + 2 * HOUR]);
  const wide = await sampleS111Grid(state, { box: bx, start: T0 - 5 * HOUR, end: T0 + 10 * HOUR });
  assert.equal(wide.instances[0].times.length, 4);
});

test('handover with slot times off a common hour grid: horizon + 30 min slack', async () => {
  const mk = (offsetMin: number) =>
    stateOf(
      {
        'a.grb2': series(52.9, 4.9, 0.1, 3, hoursTo(25), ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)),
        'b.grb2': series(52.9, 4.9, 0.1, 3, hoursTo(30), ramp(3, 0.9, 0.1), ramp(3, 0.3, 0.1), T0 + offsetMin * MIN),
      },
      [
        { id: 'A', files: ['a.grb2'] },
        { id: 'B', files: ['b.grb2'] },
      ],
    );
  for (const [offset, bOwnsFirstAfter] of [
    [20, 25], // B slot at 24h20 is within A's last + 30 min: A still answers, B is FILL; B owns 25h20
    [31, 24], // B slot at 24h31 is past the slack: B owns it
  ]) {
    const state = mk(offset);
    const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.1,53.1'), start: T0, end: T0 + 40 * HOUR });
    const b = out.instances.find((i) => i.datasetId === 'B')!;
    b.times.forEach((t, i) => {
      const owned = !Number.isNaN(out.values[out.instances.indexOf(b)].speeds[i][0]);
      assert.equal(owned, t >= T0 + bOwnsFirstAfter * HOUR, `offset ${offset} min, t=${(t - T0) / MIN} min`);
    });
    assertMatchesVector(state, out);
  }
});

test('a single-slot series keeps its 2 h slack: the lower dataset is FILL until it ends', async () => {
  const state = stateOf(
    {
      'a.grb2': series(52.9, 4.9, 0.1, 3, [0], ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)),
      'b.grb2': series(52.9, 4.9, 0.1, 3, hoursTo(7), ramp(3, 0.9, 0.1), ramp(3, 0.3, 0.1)),
    },
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
  );
  const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.1,53.1'), ...WIN });
  const [a, b] = out.instances;
  assert.deepEqual(a.times, [T0]);
  b.times.forEach((t, i) => assert.equal(!Number.isNaN(out.values[1].speeds[i][0]), t > T0 + 2 * HOUR, `t=${(t - T0) / HOUR} h`));
  assertMatchesVector(state, out);
});

test('UTCEF ranked above GRIB (preferGrib false): the nodes it claims are FILL', async () => {
  const dir = writeUtcefDir({ 's.utcef': [['S1', 52.9, 4.9]] });
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, 8, [0, 1], ramp(8, 0.4, 0.05), ramp(8, 0.1, 0.05)) }, undefined, {
    utcef: createUtcefSource(dir, 0),
    preferGrib: false,
  });
  const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.6,53.6'), ...WIN });
  const sp = out.values[0].speeds[0];
  assert.ok(Number.isNaN(sp[0]), 'next to the station');
  assert.ok(!Number.isNaN(sp[sp.length - 1]), 'far corner is beyond the station reach');
  assert.equal(resolveVector(state, 52.9, 4.9, T0)?.source, 'utcef');
  assertMatchesVector(state, out);
});

test('budget: the end suggestion counts the bracketing slots, and applying it succeeds', async () => {
  // (a) slots 0/3/6 h, window 1..6 h: any end after start needs two slots (18 values) -> no suggestion at budget 10.
  const sparse = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, 3, [0, 3, 6], ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)) }, [
    { id: 'A', files: ['a.grb2'] },
  ]);
  const bx = box('4.9,52.9,5.1,53.1');
  const reqA = { box: bx, start: T0 + HOUR, end: T0 + 6 * HOUR };
  await assert.rejects(
    sampleS111Grid(sparse, reqA, { budget: 10 }),
    (e: S100BudgetError) => e.values === 27 && e.suggestion.end === undefined,
  );
  await assert.rejects(sampleS111Grid(sparse, reqA, { budget: 20 }), (e: S100BudgetError) => e.suggestion.end === T0 + 3 * HOUR);
  const okA = await sampleS111Grid(sparse, { ...reqA, end: T0 + 3 * HOUR }, { budget: 20 });
  assert.deepEqual(okA.instances[0].times, [T0, T0 + 3 * HOUR]);
  // (b) a fine hourly 3x3 plus a coarse 5x5 at 0/3/6 h: ending at 1 h needs 18 + 50 values, at 2 h 27 + 50.
  const both = stateOf(
    {
      'f.grb2': series(52.9, 4.9, 0.1, 3, hoursTo(7), ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)),
      'c.grb2': series(52.5, 4.5, 0.2, 5, [0, 3, 6], ramp(5, 0.9, 0.1), ramp(5, 0.3, 0.1)),
    },
    [
      { id: 'F', files: ['f.grb2'] },
      { id: 'C', files: ['c.grb2'] },
    ],
  );
  const reqB = { box: box('4.4,52.4,5.4,53.4'), start: T0, end: T0 + 6 * HOUR };
  await assert.rejects(sampleS111Grid(both, reqB, { budget: 60 }), (e: S100BudgetError) => e.values === 138 && e.suggestion.end === T0);
  let err: S100BudgetError | undefined;
  await sampleS111Grid(both, reqB, { budget: 80 }).catch((e) => (err = e));
  assert.equal(err?.suggestion.end, T0 + 2 * HOUR);
  const okB = await sampleS111Grid(both, { ...reqB, end: err!.suggestion.end! }, { budget: 80 });
  assert.ok(okB.instances.length > 0);
});

test('budget: a slot exactly at start counts as an end candidate', async () => {
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, 3, [0, 3, 6], ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)) }, [
    { id: 'A', files: ['a.grb2'] },
  ]);
  const req = { box: box('4.9,52.9,5.1,53.1'), start: T0 + 3 * HOUR, end: T0 + 6 * HOUR };
  let err: S100BudgetError | undefined;
  await sampleS111Grid(state, req, { budget: 9 }).catch((e) => (err = e));
  assert.equal(err?.values, 18);
  assert.equal(err?.suggestion.end, T0 + 3 * HOUR);
  const ok = await sampleS111Grid(state, { ...req, end: err!.suggestion.end! }, { budget: 9 });
  assert.deepEqual(ok.instances[0].times, [T0 + 3 * HOUR]);
});

test('step arrays are views on ONE shared buffer per quantity with unchanged values', async () => {
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, 3, hoursTo(4), ramp(3, 0.4, 0.1), ramp(3, 0.1, 0.1)) }, [
    { id: 'A', files: ['a.grb2'] },
  ]);
  const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.1,53.1'), ...WIN });
  for (const arrs of [out.values[0].speeds, out.values[0].directions]) {
    assert.equal(arrs.length, 4);
    arrs.forEach((a, i) => {
      assert.equal(a.buffer, arrs[0].buffer);
      assert.equal(a.length, 9);
      assert.equal(a.byteOffset, i * 9 * 4);
    });
    assert.equal(arrs[0].buffer.byteLength, 4 * 9 * 4);
  }
  assertMatchesVector(state, out);
});

test('directions stay in [0, 360): a value just below 360 is written as 0', async () => {
  const fine = (param: number, value: number): EncodeField => ({
    ...uvFields(52.9, 4.9, 0.1, 3)[0],
    param,
    decScale: 9,
    values: new Array(9).fill(value),
  });
  const state = stateOf({ 'a.grb2': [fine(2, -1e-8), fine(3, 1)] }, [{ id: 'A', files: ['a.grb2'] }]);
  const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.1,53.1'), ...WIN });
  const di = out.values[0].directions[0];
  assert.ok(di.length === 9 && Array.from(di).every((d) => d >= 0 && d < 360), Array.from(di).join());
  assert.ok(Array.from(out.values[0].speeds[0]).every((x) => Math.abs(x - 1 / 0.514444) < 1e-3));
});

test('crossing box on a global 90 degree grid: columns from different parts are not joined into one run', async () => {
  const f = (param: number): EncodeField => ({
    param,
    refTime: T0,
    forecastHours: 0,
    la1: 0,
    lo1: 0,
    dLat: 10,
    dLon: 90,
    ni: 4,
    nj: 2,
    values: new Array(8).fill(param === 2 ? 0.5 : 0.2),
  });
  const state = stateOf({ 'g.grb2': [f(2), f(3)] }, [{ id: 'G', files: ['g.grb2'] }]);
  const out = await sampleS111Grid(state, { box: box('1,0,0,10'), start: T0, end: T0 });
  assert.deepEqual(
    out.instances.map((i) => [i.grid!.origin[0], i.grid!.columns]),
    [
      [90, 2], // 90, 180 (west part)
      [-90, 2], // -90, 0 (east part)
    ],
  );
});

test('a window over the step cap is refused with a window suggestion that works', async () => {
  const n = 2;
  const hours = hoursTo(S100_MAX_STEPS + 1);
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, n, hours, ramp(n, 0.4, 0.1), ramp(n, 0.1, 0.1)) }, [
    { id: 'A', files: ['a.grb2'] },
  ]);
  const req = { box: box('4.9,52.9,5.0,53.0'), start: T0, end: T0 + (S100_MAX_STEPS + 1) * HOUR };
  let err: S100BudgetError | undefined;
  await sampleS111Grid(state, req, { budget: 1e9 }).catch((e) => (err = e));
  assert.ok(err instanceof S100BudgetError);
  assert.equal(err.steps, S100_MAX_STEPS + 1);
  assert.match(err.message, /time steps/);
  assert.equal(err.suggestion.end, T0 + (S100_MAX_STEPS - 1) * HOUR);
  const ok = await sampleS111Grid(state, { ...req, end: err.suggestion.end! }, { budget: 1e9 });
  assert.equal(ok.instances[0].times.length, S100_MAX_STEPS);
});

/** Same as `series`, with a depth level (surface type 160) on every field. */
const atDepth = (fields: ReturnType<typeof series>, m: number) => fields.map((f) => ({ ...f, surfaceType: 160, surfaceValue: m }));

test('depth: subsurface fields at one depth set S111Data.depth, surface data leaves it unset', async () => {
  const f = (m?: number) => {
    const s = series(52.9, 4.9, 0.1, 7, [0, 1, 2], ramp(7, 0.2, 0.03), ramp(7, -0.1, 0.02));
    return m === undefined ? s : atDepth(s, m);
  };
  const deep = await sampleS111Grid(stateOf({ 'a.grb2': f(10) }), { box: W, ...WIN });
  assert.deepEqual(deep.depth, { kind: 'heightOrDepth', depth: 10, verticalDatum: 3 });
  assert.equal((await sampleS111Grid(stateOf({ 'a.grb2': f() }), { box: W, ...WIN })).depth, undefined);
  assert.equal((await sampleS111Grid(stateOf({ 'a.grb2': f(0) }), { box: W, ...WIN })).depth, undefined, 'a 0 m level is the surface');
});

test('depth: mixed depths within one series are refused', async () => {
  const mk = (h: number[], m: number) => atDepth(series(52.9, 4.9, 0.1, 7, h, ramp(7, 0.2, 0.03), ramp(7, -0.1, 0.02)), m);
  // Same file and grid, so ONE series whose slots 0-1 are at 10 m and slot 2 at 20 m.
  const state = stateOf({ 'a.grb2': [...mk([0, 1], 10), ...mk([2], 20)] });
  await assert.rejects(
    sampleS111Grid(state, { box: W, ...WIN }),
    (e: unknown) => e instanceof S100RequestError && /depth/.test(e.message) && /10, 20/.test(e.message),
  );
});

test('a one-row grid reports a positive latitude spacing and keeps its row', async () => {
  const row = (param: number, value: number) => ({ ...fld(param, value, 52.9, 4.9, 0.1, 3), nj: 1, values: [value, value, value] });
  const state = stateOf({ 'a.grb2': [row(2, 0.3), row(3, 0.1)] });
  const out = await sampleS111Grid(state, { box: W, ...WIN });
  const g = out.instances[0].grid!;
  assert.equal(g.rows, 1);
  assert.equal(g.columns, 3);
  assert.ok(Math.abs(g.origin[1] - 52.9) < 1e-9, 'the row is not moved');
  assert.ok(g.spacing[1] > 0, 'positive latitude spacing');
  assert.ok(Math.abs(g.spacing[0] - 0.1) < 1e-9);
});

test('depth: the same depth with decimal scale noise is one depth', async () => {
  // 0.30000000000000004 (raw 3, scale 1) vs 0.3 (raw 30, scale 2) differ as doubles but are one depth. The test
  // encoder writes integer depths only, so the slot depths are set after loading.
  const state = stateOf({ 'a.grb2': series(52.9, 4.9, 0.1, 7, [0, 1, 2], ramp(7, 0.2, 0.03), ramp(7, -0.1, 0.02)) });
  const slots = state.grib!.get()!.series[0].slots;
  slots[0].depth = 0.1 + 0.2;
  slots[1].depth = 0.3;
  slots[2].depth = 0.3;
  const out = await sampleS111Grid(state, { box: W, ...WIN });
  assert.equal((out.depth as { depth: number }).depth, 0.3);
});

test('depth: different depths in two series (files) are refused', async () => {
  const files = {
    'fine.grb2': atDepth(series(52.9, 4.9, 0.1, 7, [0, 1], ramp(7, 0.3, 0.02), ramp(7, 0.1, 0.01)), 10),
    'coarse.grb2': series(52.0, 4.0, 0.5, 9, [0, 1], ramp(9, 1, 0.1), ramp(9, 0.5, 0.05)),
  };
  const state = stateOf(files, [
    { id: 'fine', files: ['fine.grb2'] },
    { id: 'coarse', files: ['coarse.grb2'] },
  ]);
  await assert.rejects(
    sampleS111Grid(state, { box: box('4,52,8,56'), ...WIN }),
    (e: unknown) => e instanceof S100RequestError && /depth/.test(e.message),
  );
});

test('depth: a shadowed instance at another depth does not count', async () => {
  const files = {
    'fine.grb2': series(52.9, 4.9, 0.1, 11, [0, 1], ramp(11, 0.3, 0.02), ramp(11, 0.1, 0.01)),
    // Entirely inside the fine grid (4.9..5.9 x 52.9..53.9): every node is owned by the higher dataset.
    'coarse.grb2': atDepth(series(53.0, 5.0, 0.5, 2, [0, 1], ramp(2, 1, 0.1), ramp(2, 0.5, 0.05)), 10),
  };
  const state = stateOf(files, [
    { id: 'fine', files: ['fine.grb2'] },
    { id: 'coarse', files: ['coarse.grb2'] },
  ]);
  const out = await sampleS111Grid(state, { box: box('4.9,52.9,5.9,53.9'), ...WIN });
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['fine'],
    'the shadowed instance is dropped',
  );
  assert.equal(out.depth, undefined);
});

test('depth selector: interleaved 5 m / 20 m / 5 m slots are rejected without depth, selected with it', async () => {
  const mk = (h: number, m: number, u0: number) => atDepth(series(52.9, 4.9, 0.1, 7, [h], ramp(7, u0, 0.03), ramp(7, -0.1, 0.02)), m);
  const files = { 'a.grb2': [...mk(0, 5, 0.2), ...mk(1, 20, 0.6), ...mk(2, 5, 0.3)] };
  const state = stateOf(files, [{ id: 'A', files: ['a.grb2'] }]);
  const win = { box: W, start: T0, end: T0 + 2 * HOUR };
  for (const source of [undefined, 'A']) {
    await assert.rejects(
      sampleS111Grid(state, { ...win, source }),
      (e: unknown) => e instanceof S100RequestError && /mix current depths/.test(e.message) && /depth=/.test(e.message),
    );
    const shallow = await sampleS111Grid(state, { ...win, source, depth: 5 });
    assert.deepEqual(shallow.depth, { kind: 'heightOrDepth', depth: 5, verticalDatum: 3 });
    assert.deepEqual(shallow.instances[0].times, [T0, T0 + 2 * HOUR]);
    const deep = await sampleS111Grid(state, { ...win, source, depth: 20 });
    assert.deepEqual(deep.depth, { kind: 'heightOrDepth', depth: 20, verticalDatum: 3 });
    assert.deepEqual(deep.instances[0].times, [T0 + HOUR]);
    // A window between the 5 m slots, holding only the 20 m one: depth filtering happens before bracketing, so the
    // 5 m slots on both sides are used (not the 20 m slot inside the window).
    const between = await sampleS111Grid(state, { ...win, source, start: T0 + 45 * MIN, end: T0 + 75 * MIN, depth: 5 });
    assert.deepEqual(between.instances[0].times, [T0, T0 + 2 * HOUR]);
    // Without the depth the same window holds the 20 m slot (01:00) and its 5 m brackets: refused as a mix.
    await assert.rejects(sampleS111Grid(state, { ...win, source, start: T0 + 45 * MIN, end: T0 + 75 * MIN }), /mix current depths/);
  }
  // Values at the selected depth are the slot values: the 20 m slot at hour 1 against a window of that hour alone.
  const alone = await sampleS111Grid(stateOf({ 'a.grb2': mk(1, 20, 0.6) }), { box: W, start: T0 + HOUR, end: T0 + HOUR });
  const picked = await sampleS111Grid(state, { box: W, start: T0, end: T0 + 2 * HOUR, depth: 20 });
  assert.deepEqual(picked.values[0].speeds[0], alone.values[0].speeds[0]);
  assert.deepEqual(picked.values[0].directions[0], alone.values[0].directions[0]);
  // A depth nothing has, and a bad depth.
  await assert.rejects(sampleS111Grid(state, { ...win, depth: 7 }), /at depth 7 m/);
  await assert.rejects(sampleS111Grid(state, { ...win, depth: -1 }), S100RequestError);
});

test('depth selector: another geometry at another depth is not pulled in by bracketing', async () => {
  const files = {
    'fine.grb2': atDepth(series(52.9, 4.9, 0.1, 7, [0, 2], ramp(7, 0.2, 0.03), ramp(7, -0.1, 0.02)), 5),
    // Coarser grid at 20 m, with a slot between the 5 m ones.
    'coarse.grb2': atDepth(series(52.0, 4.0, 0.5, 9, [1], ramp(9, 1, 0.1), ramp(9, 0.5, 0.05)), 20),
  };
  const state = stateOf(files, [
    { id: 'fine', files: ['fine.grb2'] },
    { id: 'coarse', files: ['coarse.grb2'] },
  ]);
  const req = { box: box('4,52,8,56'), start: T0, end: T0 + 2 * HOUR };
  await assert.rejects(sampleS111Grid(state, req), /mix current depths/);
  const out = await sampleS111Grid(state, { ...req, depth: 5 });
  assert.deepEqual(
    out.instances.map((i) => i.datasetId),
    ['fine'],
  );
  assert.deepEqual(out.depth, { kind: 'heightOrDepth', depth: 5, verticalDatum: 3 });
  // A window between the 5 m slots, where only the other geometry's 20 m slot lies: the 5 m slots bracket it.
  const between = await sampleS111Grid(state, { ...req, start: T0 + 45 * MIN, end: T0 + 75 * MIN, depth: 5 });
  assert.deepEqual(
    between.instances.map((i) => [i.datasetId, i.times]),
    [['fine', [T0, T0 + 2 * HOUR]]],
  );
  // The budget counts only the selected depth's slots.
  const counters = newCounters();
  await sampleS111Grid(state, { ...req, depth: 20 }, { counters });
  assert.equal(counters.values, counters.nodes * 1);
});

/** Per time, the dataset ids that emit a finite value at a node (merged output must give each node one owner). */
function ownersByTime(out: S111Data): Map<number, string[]> {
  const owners = new Map<number, string[]>();
  out.instances.forEach((inst, i) => {
    inst.times.forEach((t, k) => {
      if (Array.from(out.values[i].speeds[k]).some((sp) => Number.isFinite(sp))) owners.set(t, [...(owners.get(t) ?? []), inst.datasetId]);
    });
  });
  return owners;
}

test('a node two non-global grids both hold near the western edge has exactly one owner, the higher priority one', async () => {
  // A (priority, lon0 359.8) and B (lon0 359.5) both store the node at -0.2, lat 0.
  const state = stateOf(
    {
      'a.grb2': series(-0.2, 359.8, 0.1, 5, [0, 1, 2], ramp(5, 1, 0.1), ramp(5, 0.5, 0.1)),
      'b.grb2': series(-0.2, 359.5, 0.1, 8, [0, 1, 2], ramp(8, 3, 0.1), ramp(8, 2, 0.1)),
    },
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
  );
  const out = await sampleS111Grid(state, { box: box('-0.21,-0.01,-0.19,0.01'), start: T0, end: T0 + 2 * HOUR });
  const owners = ownersByTime(out);
  assert.equal(owners.size, 3);
  for (const [t, who] of owners) assert.deepEqual(who, ['A'], `time ${t}`);
  assert.ok(assertMatchesVector(state, out) >= 3);
  const r = resolveVector(state, 0, -0.2, T0);
  assert.ok(r && r.source === 'grib' && r.series?.grid.ni === 5);
});

test("coastline: a sea node of B on A's land column is emitted by B with the value /vector gives", async () => {
  const nan = Number.NaN;
  const state = stateOf(
    {
      'a.grb2': series(52.0, 4.0, 0.25, 3, [0, 1], [1, nan, 1, 1, nan, 1, 1, nan, 1], [0.5, nan, 0.5, 0.5, nan, 0.5, 0.5, nan, 0.5]),
      'b.grb2': series(52.0, 3.75, 0.25, 5, [0, 1], ramp(5, 2, 0.2), ramp(5, 1, 0.1)),
    },
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
  );
  const out = await sampleS111Grid(state, { box: box('4.2,52.2,4.3,52.3'), start: T0, end: T0 + HOUR });
  const owners = ownersByTime(out);
  assert.ok(owners.size > 0);
  for (const [t, who] of owners) assert.deepEqual(who, ['B'], `time ${t}`);
  assert.ok(assertMatchesVector(state, out) >= 1);
  const r = resolveVector(state, 52.25, 4.25, T0);
  assert.ok(r && r.source === 'grib' && r.series?.grid.ni === 5);
});

test('fine grid east edge: a coincident node of a coarser lower-priority grid is FILL, A owns it like /vector', async () => {
  const lo0 = 5.1237;
  const east = lo0 + 5 * 0.001;
  const state = stateOf(
    {
      'a.grb2': series(52.3, lo0, 0.001, 6, [0, 1], ramp(6, 1, 0.1), ramp(6, 0.5, 0.1)),
      'b.grb2': series(52.29, east - 0.01, 0.005, 4, [0, 1], ramp(4, 3, 0.1), ramp(4, 2, 0.1)),
    },
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
  );
  const out = await sampleS111Grid(state, { box: box(`${east - 0.0004},52.2995,${east + 0.0004},52.3005`), start: T0, end: T0 + HOUR });
  const owners = ownersByTime(out);
  assert.ok(owners.size > 0);
  for (const [t, who] of owners) assert.deepEqual(who, ['A'], `time ${t}`);
  assert.ok(assertMatchesVector(state, out) >= 1);
  const r = resolveVector(state, 52.3, east, T0);
  assert.ok(r && r.source === 'grib' && r.series?.grid.ni === 6);
});

// ── 413 suggestions are verified with a probe: a retry that would hold no value is a `bound`, not a suggestion ──

/** The 413 of a request. */
async function budgetErrorOf(state: ApiState, req: Parameters<typeof sampleS111Grid>[1], budget: number): Promise<S100BudgetError> {
  try {
    await sampleS111Grid(state, req, { budget });
  } catch (e) {
    assert.ok(e instanceof S100BudgetError, String(e));
    return e;
  }
  assert.fail('expected a budget error');
}

/** Higher-priority A (10 m deep, so not planned at depth 0) owns the nodes of surface grid B up to `aHours` + slack. */
const shadowedState = (aHours: number) =>
  stateOf(
    {
      'a.grb2': atDepth(series(52.9, 4.9, 0.1, 4, hoursTo(aHours + 1), ramp(4, 0.4, 0.1), ramp(4, 0.1, 0.1)), 10),
      'b.grb2': series(52.9, 4.9, 0.1, 4, hoursTo(101), ramp(4, 0.9, 0.1), ramp(4, 0.3, 0.1)),
    },
    [
      { id: 'A', files: ['a.grb2'] },
      { id: 'B', files: ['b.grb2'] },
    ],
  );

test('budget: a shorter end whose times are all owned by a higher-priority source is a bound, not a suggestion', async () => {
  const state = shadowedState(60);
  const req = { box: box('4.9,52.9,5.2,53.2'), start: T0, end: T0 + 100 * HOUR, depth: 0 };
  const err = await budgetErrorOf(state, req, 700); // B: 16 nodes x 101 steps; 43 steps fit
  assert.equal(err.bound?.end, T0 + 42 * HOUR);
  assert.equal(err.suggestion.end, undefined);
  assert.match(err.message, /fits the budget but was not verified as a usable retry/);
  assert.doesNotMatch(err.message, /or end=/);
  // The bound really is empty, and nothing else was offered that would be.
  await assert.rejects(sampleS111Grid(state, { ...req, end: err.bound!.end! }, { budget: 700 }), S100RequestError);
});

test('budget: a shorter end that reaches values of the lower source stays a suggestion and succeeds when applied', async () => {
  const state = shadowedState(20);
  const req = { box: box('4.9,52.9,5.2,53.2'), start: T0, end: T0 + 100 * HOUR, depth: 0 };
  const err = await budgetErrorOf(state, req, 700);
  assert.equal(err.suggestion.end, T0 + 42 * HOUR);
  assert.equal(err.bound, undefined);
  assert.match(err.message, /or end=/);
  const ok = await sampleS111Grid(state, { ...req, end: err.suggestion.end! }, { budget: 700 });
  assert.ok(ok.instances.length >= 1 && ok.values[0].speeds.some((s) => Array.from(s).some((x) => !Number.isNaN(x))));
});

test('budget: a coarser stride that lands only on nodes without a value is a bound, not a suggestion', async () => {
  // 5 x 5 nodes, no value (land) on the nodes of even row and even column, i.e. on every node a stride of 2 or 4 keeps.
  const land = (a: number) => Array.from({ length: 25 }, (_, k) => ((k % 5) % 2 === 0 && Math.floor(k / 5) % 2 === 0 ? NaN : a + k * 0.01));
  const state = stateOf({ 'a.grb2': series(52.0, 4.0, 0.1, 5, [0, 1, 2], land(0.3), land(0.1)) }, [{ id: 'dsA', files: ['a.grb2'] }]);
  const req = { box: box('4,52,4.4,52.4'), start: T0, end: T0 + 2 * HOUR };
  const err = await budgetErrorOf(state, req, 30); // 25 x 3 = 75; stride 2: 9 x 3 = 27
  assert.equal(err.bound?.stride, 2);
  assert.equal(err.suggestion.stride, undefined);
  assert.equal(err.suggestion.end, T0, 'one step at the requested stride still holds values (odd nodes)');
  assert.match(err.message, /stride=2 fits the budget but was not verified as a usable retry/);
  assert.doesNotMatch(err.message, /try stride/);
  await assert.rejects(sampleS111Grid(state, { ...req, stride: 2 }, { budget: 30 }), S100RequestError);
  const ok = await sampleS111Grid(state, { ...req, end: err.suggestion.end! }, { budget: 30 });
  assert.equal(ok.instances[0].times.length, 1);
});

test('budget: a retry the real run refuses for mixing depths is a bound; with a depth selector the suggestion stays', async () => {
  const state = shadowedState(20);
  const bx = box('4.9,52.9,5.2,53.2');
  const err = await budgetErrorOf(state, { box: bx, start: T0, end: T0 + 100 * HOUR }, 700);
  assert.deepEqual(err.suggestion, {});
  assert.equal(err.bound?.stride, 2);
  assert.equal(err.bound?.end, T0 + 21 * HOUR);
  await assert.rejects(sampleS111Grid(state, { box: bx, start: T0, end: err.bound!.end! }, { budget: 700 }), /mix current depths/);
  assert.match(
    err.message,
    /stride=2 fits the budget but was not verified as a usable retry \(no values, or mixed depths\); end=.* fits the budget but was not verified as a usable retry/,
  );
  const withDepth = await budgetErrorOf(state, { box: bx, start: T0, end: T0 + 100 * HOUR, depth: 0 }, 700);
  assert.equal(withDepth.suggestion.end, T0 + 42 * HOUR);
  assert.equal(withDepth.bound, undefined);
});

test('budget: an abort that arrives while a suggestion is verified rejects with AbortError', async () => {
  const state = shadowedState(60);
  const ac = new AbortController();
  // `now` is first read by the probe's own run (a budget error is thrown before the sampler reads it), so this aborts inside verification.
  const now = () => {
    ac.abort();
    return 0;
  };
  await assert.rejects(
    sampleS111Grid(
      state,
      { box: box('4.9,52.9,5.2,53.2'), start: T0, end: T0 + 100 * HOUR, depth: 0 },
      { budget: 700, signal: ac.signal, now },
    ),
    (e: Error) => e.name === 'AbortError',
  );
});

test('alloc from an answer pool: output identical to the default (NaN positions included), no standalone allocs', async () => {
  const files = {
    'fine.grb2': series(52.9, 4.9, 0.1, 7, [0, 1, 2], ramp(7, 0.3, 0.02), ramp(7, 0.1, 0.01)),
    'coarse.grb2': series(52.0, 4.0, 0.5, 9, [0, 1, 2], ramp(9, 1, 0.1), ramp(9, 0.5, 0.05)),
  };
  const state = stateOf(files, [
    { id: 'fine', files: ['fine.grb2'] },
    { id: 'coarse', files: ['coarse.grb2'] },
  ]);
  const req = { box: box('4,52,8,56'), ...WIN };
  const plain = await sampleS111Grid(state, req);
  const pool = createAnswerPool({ slabFloats: 1 << 16, schedule: () => ({ cancel() {} }) });
  for (let round = 0; round < 2; round++) {
    const lease = pool.lease();
    const pooled = await sampleS111Grid(state, req, { alloc: lease.alloc });
    assert.deepEqual({ ...pooled, issued: 0 }, { ...plain, issued: 0 });
    assert.equal(pool.stats().standaloneAllocs, 0, `round ${round}: the lazily allocated slab serves every answer array`);
    lease.release();
  }
  assert.ok(pool.stats().capacity > 0);
  const before = pool.stats().standaloneAllocs;
  const lease = pool.lease();
  assert.deepEqual({ ...(await sampleS111Grid(state, req, { alloc: lease.alloc })), issued: 0 }, { ...plain, issued: 0 });
  assert.equal(pool.stats().standaloneAllocs, before, 'a big enough slab serves every answer array');
  lease.release();
});
