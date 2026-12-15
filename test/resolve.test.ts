// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The single resolver (src/resolve.ts): claimAt / resolveAt share one layer
 * loop; /vector, /timeline and the published deltas all go through it.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveVector, stationReachKm, UTCEF_DATASET_FALLBACK_MAX_KM, ApiState } from '../dist/api.js';
import { distanceKm } from '../dist/geoindex.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadHarmonicsDir } from '../dist/harmonics.js';
import { Layer, claimAt, createResolveCtx, datasetIdOfClaim, orderedLayers, resolveAt } from '../dist/resolve.js';
import { createUtcefSource } from '../dist/utcef.js';
import { T0, HOUR, gridTime, gribDirOf, makeApi, rng, uvFields, writeUtcefDir, rect } from './grid-testutil.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const legacyData = loadHarmonicsDir(FIXTURES);

const uvDir = gribDirOf({ 'currents.grb2': uvFields(52.9, 4.9, 0.1, 7, { u: 1, v: 0 }) });

test('resolveVector honours a dataset stack mixing grib2, utcef and harmonic entries', () => {
  const dir = writeUtcefDir({ 'g.utcef': [['G', 53.2, 5.2]] });
  const base = { data: legacyData, error: null, grib: createGribSource(uvDir, 0), utcef: createUtcefSource(dir, 0), preferGrib: true };
  const at = (stack: any[] | undefined) => resolveVector({ ...base, datasetRank: stack ? () => stack : undefined }, 53.2, 5.2, T0);
  const G = { id: 'g', type: 'grib2', files: ['currents.grb2'] };
  const U = { id: 'u', type: 'utcef', files: ['g.utcef'] };
  const H = { id: 'h', type: 'harmonic', files: [] };
  assert.equal(at([G, U, H])?.source, 'grib');
  assert.equal(at([U, G, H])?.source, 'utcef');
  assert.equal(at([H, G, U])?.source, 'station');
  // A stack entry with a non-matching file list falls through to the type rank.
  assert.equal(at([{ id: 'x', type: 'utcef', files: ['nope.utcef'] }])?.source, 'grib');
  assert.equal(at(undefined)?.source, 'grib');
});

test('orderedLayers is cached per stack snapshot: same list and same file Sets across calls', () => {
  const stack = [
    { id: 'g', type: 'grib2' as const, files: ['a.grb2'] },
    { id: 'u', type: 'utcef' as const, files: ['b.utcef'] },
  ];
  const state: ApiState = { data: null, error: null, preferGrib: true, datasetRank: () => stack };
  const l1 = orderedLayers(state, 50);
  const l2 = orderedLayers(state, 50);
  assert.equal(l1, l2);
  assert.equal(l1[0].files, l2[0].files);
  assert.deepEqual(
    l1.map((l: Layer) => [l.type, l.stack, l.utcefMaxKm]),
    [
      ['grib2', true, 50],
      ['utcef', true, 50],
      ['grib2', false, 50],
      ['utcef', false, 50],
      ['harmonic', false, 50],
    ],
  );
  // The stack clamp applies only to stack layers.
  assert.deepEqual(
    orderedLayers(state, 500)
      .filter((l: Layer) => l.type === 'utcef')
      .map((l: Layer) => l.utcefMaxKm),
    [50, 500],
  );
  // No datasetRank at all is cached too.
  const bare: ApiState = { data: null, error: null, preferGrib: false };
  assert.equal(orderedLayers(bare, 50), orderedLayers(bare, 50));
  assert.deepEqual(
    orderedLayers(bare, 50).map((l: Layer) => l.type),
    ['utcef', 'harmonic', 'grib2'],
  );
});

test('claimAt and resolveAt share one loop: same winner everywhere, claimAt samples nothing', () => {
  const rand = rng(99);
  const grib = createGribSource(
    gribDirOf({
      'a.grb2': uvFields(52.9, 4.9, 0.1, 7, { u: Array.from({ length: 49 }, (_, k) => (k % 5 === 2 ? NaN : 1)) }),
      'b.grb2': uvFields(53.3, 5.3, 0.05, 9, { u: 2 }),
    }),
    0,
  );
  const utcef = createUtcefSource(
    writeUtcefDir({
      'u.utcef': [
        ['A', 53.0, 5.0, rect(4.9, 52.9, 5.15, 53.1)],
        ['B', 53.4, 5.6],
      ],
    }),
    0,
  );
  for (const preferGrib of [true, false]) {
    const state: ApiState = { data: legacyData, error: null, grib, utcef, preferGrib };
    const ctx = createResolveCtx(state);
    let claimed = 0;
    for (let n = 0; n < 400; n++) {
      const lat = 52.7 + rand() * 1.0;
      const lon = 4.7 + rand() * 1.1;
      const t = T0 + Math.floor(rand() * 20) * HOUR - 4 * HOUR;
      const claim = claimAt(ctx, lat, lon, t);
      const r = resolveAt(ctx, lat, lon, t);
      assert.equal(!!claim, !!r, `${lat},${lon}`);
      if (!claim || !r) continue;
      claimed++;
      assert.equal(claim.source, r.source);
      if (claim.source === 'utcef') assert.equal(claim.station, r.utcefStation);
      if (claim.source === 'station') assert.equal(claim.station, r.station);
      if (claim.source === 'grib') assert.equal(claim.series, r.series);
      assert.deepEqual(resolveVector(state, lat, lon, t, ctx.maxStationKm)?.sample, r.sample);
    }
    assert.ok(claimed > 100);
    assert.equal(ctx.counters.claims, 400);
    assert.equal(ctx.counters.resolves, 400);
    assert.equal(ctx.counters.samples, claimed, 'only resolveAt samples');
  }
});

test('/timeline equals /vector at every step, across the GRIB horizon and source changes', () => {
  const grib = createGribSource(
    gribDirOf({ 'g.grb2': [0, 6].flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 1 + h / 6, forecastHours: h })) }),
    0,
  );
  const utcef = createUtcefSource(writeUtcefDir({ 'u.utcef': [['U', 53.2, 5.2]] }), 0);
  for (const [lat, lon] of [
    [53.2, 5.2],
    [53.2, 5.6],
    [53.4, 5.5],
  ]) {
    const state: ApiState = { data: legacyData, error: null, grib, utcef, preferGrib: true };
    const call = makeApi(state);
    const tl = call('/timeline', {
      latitude: String(lat),
      longitude: String(lon),
      start: gridTime,
      end: new Date(T0 + 24 * HOUR).toISOString(),
      step: '60',
    });
    assert.ok(tl.timeline.length > 0);
    const seen = new Set<string>();
    for (const s of tl.timeline) {
      const rv = resolveVector(state, lat, lon, Date.parse(s.time))!;
      assert.equal(s.source, rv.source);
      assert.equal(s.u, rv.sample.u);
      assert.equal(s.v, rv.sample.v);
      seen.add(s.source);
    }
    if (lat === 53.2 && lon === 5.2) assert.ok(seen.has('grib') && seen.has('utcef'), `degrades past the horizon: ${[...seen]}`);
  }
});

test('/timeline UTCEF fallback honours representative_area like /vector', () => {
  const area = [
    [
      [4.95, 52.95],
      [5.1, 52.95],
      [5.1, 53.1],
      [4.95, 53.1],
      [4.95, 52.95],
    ],
  ];
  const dir = writeUtcefDir({
    'a.utcef': [
      ['A', 53.0, 5.0],
      ['B', 53.3, 5.3, area],
    ],
  });
  const call = makeApi({ data: null, error: null, grib: null, utcef: createUtcefSource(dir, 0), preferGrib: true });
  const q = { latitude: '53.02', longitude: '5.02', time: gridTime, hours: '2', step: '60' };
  assert.equal(call('/vector', q).station.id, 'B');
  assert.equal(call('/timeline', q).utcefStation.id, 'B');
});

test('a context built with a bbox drops layers that cannot reach it; legacy:false drops harmonic layers', () => {
  const utcef = createUtcefSource(writeUtcefDir({ 'near.utcef': [['N', 53.2, 5.2]], 'far.utcef': [['F', -40, 150]] }), 0);
  const grib = createGribSource(gribDirOf({ 'near.grb2': uvFields(52.9, 4.9, 0.1, 7), 'far.grb2': uvFields(-41, 149, 0.1, 7) }), 0);
  const stack = [
    { id: 'fg', type: 'grib2' as const, files: ['far.grb2'] },
    { id: 'fu', type: 'utcef' as const, files: ['far.utcef'] },
    { id: 'ng', type: 'grib2' as const, files: ['near.grb2'] },
  ];
  const state: ApiState = { data: legacyData, error: null, grib, utcef, preferGrib: true, datasetRank: () => stack };
  const all = createResolveCtx(state);
  const view = { west: 4.5, south: 52.5, east: 5.8, north: 53.8 };
  const near = createResolveCtx(state, 50, { bbox: view });
  assert.ok(all.layers.length > near.layers.length);
  assert.deepEqual(
    near.layers.filter((l) => l.stack).map((l) => [...l.files!]),
    [['near.grb2']],
  );
  // Type-rank layers reach the view (they hold the near data too).
  assert.deepEqual(
    near.layers.filter((l) => !l.stack).map((l) => l.type),
    ['grib2', 'utcef', 'harmonic'],
  );
  // Resolution inside the view is unchanged by the pre-filter.
  for (const [lat, lon] of [
    [53.2, 5.2],
    [53.0, 5.0],
    [53.5, 5.6],
  ]) {
    assert.deepEqual(resolveAt(near, lat, lon, T0)?.sample, resolveAt(all, lat, lon, T0)?.sample);
  }
  // Probes: a hit in the first near layer costs one probe; far layers are never touched.
  const before = near.counters.layerProbes;
  resolveAt(near, 53.2, 5.2, T0);
  assert.equal(near.counters.layerProbes - before, 1);
  const noLegacy = createResolveCtx(state, 50, { legacy: false });
  assert.ok(!noLegacy.layers.some((l) => l.type === 'harmonic'));
  assert.ok(all.layers.some((l) => l.type === 'harmonic'));
});

test('a stacked UTCEF layer reaches only stationReachKm: past it a lower-ranked GRIB answers (REST, /grid, deltas agree)', () => {
  // A dense coastal dataset ranked above a coarse GRIB that covers the same water.
  const utcef = createUtcefSource(writeUtcefDir({ 'coast.utcef': [['C', 53.2, 4.95]] }), 0);
  const grib = createGribSource(gribDirOf({ 'sea.grb2': uvFields(52.9, 4.9, 0.1, 7) }), 0);
  const stack = [
    { id: 'coast', type: 'utcef' as const, files: ['coast.utcef'] },
    { id: 'sea', type: 'grib2' as const, files: ['sea.grb2'] },
  ];
  const mk = (maxStationKm?: number): ApiState => ({
    data: null,
    error: null,
    grib,
    utcef,
    preferGrib: true,
    datasetRank: () => stack,
    maxStationKm,
  });
  const offshore = { latitude: 53.2, longitude: 5.4 }; // ~30 km from C, inside the GRIB grid
  const nearby = { latitude: 53.21, longitude: 4.97 }; // ~1.8 km from C

  assert.equal(stationReachKm(mk(15)), 15);
  assert.equal(stationReachKm(mk(500)), UTCEF_DATASET_FALLBACK_MAX_KM); // 50 km stays the ceiling
  assert.equal(stationReachKm(mk(undefined)), UTCEF_DATASET_FALLBACK_MAX_KM);

  const state = mk(15);
  const api = makeApi(state);
  // /vector + resolveVector (the delta path): GRIB offshore, the UTCEF station near its own position.
  assert.equal(api('/vector', { ...offshore, time: gridTime }).source, 'grib');
  assert.equal(resolveVector(state, offshore.latitude, offshore.longitude, T0)?.source, 'grib');
  const near = api('/vector', { ...nearby, time: gridTime });
  assert.equal(near.source, 'utcef');
  assert.equal(resolveVector(state, nearby.latitude, nearby.longitude, T0)?.source, 'utcef');
  // /timeline: every sample agrees.
  const tl = (p: typeof offshore) => api('/timeline', { ...p, start: gridTime, end: new Date(T0 + HOUR).toISOString(), step: 30 });
  assert.ok(tl(offshore).timeline.length > 0 && tl(offshore).timeline.every((s: { source: string }) => s.source === 'grib'));
  assert.ok(tl(nearby).timeline.length > 0 && tl(nearby).timeline.every((s: { source: string }) => s.source === 'utcef'));
  // /grid: no lattice node beyond the reach is painted with the station's vector.
  const grid = api('/grid', { bbox: '4.9,52.9,5.5,53.5', time: gridTime, maxPoints: 5000 }).points;
  const km = (p: { latitude: number; longitude: number }) => distanceKm(p.latitude, p.longitude, 53.2, 4.95);
  assert.ok(grid.some((p: { source: string }) => p.source === 'utcef'));
  for (const p of grid) if (p.source === 'utcef') assert.ok(km(p) <= 15, `station fill at ${km(p).toFixed(1)} km`);
  assert.ok(grid.some((p: { source: string; latitude: number; longitude: number }) => p.source === 'grib' && km(p) > 15));

  // Without a configured reach the 50 km ceiling applies: the station claims the offshore spot.
  assert.equal(makeApi(mk(undefined))('/vector', { ...offshore, time: gridTime }).source, 'utcef');
});

test('Layer.datasetId: stack layers carry the stack entry id (installs and orphans), fallback layers none', () => {
  const stack = [
    { id: 'inst-1', type: 'grib2' as const, files: ['a.grb2'] },
    { id: 'orphan:utcef:o.utcef', type: 'utcef' as const, files: ['o.utcef'] },
  ];
  const layers = orderedLayers({ data: null, error: null, preferGrib: true, datasetRank: () => stack }, 50);
  assert.deepEqual(
    layers.filter((l) => l.stack).map((l) => l.datasetId),
    ['inst-1', 'orphan:utcef:o.utcef'],
  );
  assert.ok(layers.filter((l) => !l.stack).every((l) => l.datasetId === undefined));
  assert.ok(orderedLayers({ data: null, error: null, preferGrib: true }, 50).every((l) => l.datasetId === undefined));
});

test('datasetIdOfClaim: stack winner, UTCEF/GRIB fallback by answering file, legacy station, unowned', () => {
  const grib = createGribSource(
    gribDirOf({
      'a.grb2': uvFields(52.9, 4.9, 0.1, 7, { forecastHours: 0 }),
      'b.grb2': uvFields(52.9, 4.9, 0.1, 7, { forecastHours: 10 }),
    }),
    0,
  );
  const utcef = createUtcefSource(writeUtcefDir({ 'x.utcef': [['X', 53.2, 5.2]], 'y.utcef': [['Y', 54.5, 8.0]] }), 0);
  const stack = [
    { id: 'ia', type: 'grib2' as const, files: ['a.grb2'] },
    { id: 'ib', type: 'grib2' as const, files: ['b.grb2'] },
    { id: 'iu', type: 'utcef' as const, files: ['x.utcef'] },
    { id: 'ih', type: 'harmonic' as const, files: [] },
  ];
  const base = { data: legacyData, error: null, grib, utcef, preferGrib: true };
  const withStack: ApiState = { ...base, datasetRank: () => stack };
  const ctx = createResolveCtx(withStack, 50);

  // Stack winners.
  assert.equal(datasetIdOfClaim(ctx, claimAt(ctx, 53.2, 5.2, T0)!, 53.2, 5.2, T0), 'ia');
  assert.equal(datasetIdOfClaim(ctx, claimAt(ctx, 53.2, 5.2, T0 + 10 * HOUR)!, 53.2, 5.2, T0 + 10 * HOUR), 'ib');

  // Fallback winners: claims taken without a stack, mapped through the stack.
  const bare = createResolveCtx(base, 50);
  const g0 = claimAt(bare, 53.2, 5.2, T0)!;
  assert.equal(g0.layer.stack, false);
  assert.equal(datasetIdOfClaim(ctx, g0, 53.2, 5.2, T0), 'ia');
  assert.equal(datasetIdOfClaim(ctx, g0, 53.2, 5.2, T0 + 9 * HOUR), 'ib', 'the slot nearest the time names the file');
  const noGrib = createResolveCtx({ ...base, sourcePriority: ['utcef', 'harmonic'] }, 50);
  const u = claimAt(noGrib, 53.2, 5.2, T0)!;
  assert.equal(u.source, 'utcef');
  assert.equal(u.layer.stack, false);
  assert.equal(datasetIdOfClaim(ctx, u, 53.2, 5.2, T0), 'iu');
  // A station in a file the stack does not list has no dataset.
  const y = claimAt(noGrib, 54.5, 8.0, T0)!;
  assert.equal(y.source, 'utcef');
  assert.equal(datasetIdOfClaim(ctx, y, 54.5, 8.0, T0), undefined);
  // The stack with no entry at all: nothing to map to.
  assert.equal(datasetIdOfClaim(createResolveCtx(base, 50), u, 53.2, 5.2, T0), undefined);

  // Legacy station: the stack's harmonic entry if any, else undefined.
  const legacyOnly = createResolveCtx({ ...base, grib: undefined, utcef: undefined }, 50);
  const st = claimAt(legacyOnly, 53.2, 5.2, T0);
  assert.ok(st, 'legacy fixture claims at the probe point');
  assert.equal(st.source, 'station');
  assert.equal(datasetIdOfClaim(ctx, st, 53.2, 5.2, T0), 'ih');
  assert.equal(datasetIdOfClaim(createResolveCtx({ ...base, datasetRank: () => stack.slice(0, 3) }, 50), st, 53.2, 5.2, T0), undefined);
});

test('datasetIdOfClaim: where one bracketing slot has no value, its neighbour names the file (matches the stack winner)', () => {
  const n = 7;
  const holey = new Array<number>(n * n).fill(1);
  for (let j = 0; j < n; j++) holey[j * n] = NaN; // column 0 (lon 4.9) is missing in a.grb2
  const grib = createGribSource(
    gribDirOf({
      'a.grb2': uvFields(52.9, 4.9, 0.1, n, { u: holey }),
      'b.grb2': uvFields(52.9, 4.9, 0.1, n, { forecastHours: 1 }),
    }),
    0,
  );
  const stack = [
    { id: 'ia', type: 'grib2' as const, files: ['a.grb2'] },
    { id: 'ib', type: 'grib2' as const, files: ['b.grb2'] },
  ];
  const base = { data: null, error: null, grib, preferGrib: true };
  const ctx = createResolveCtx({ ...base, datasetRank: () => stack }, 50);
  const bare = createResolveCtx(base, 50);
  const t = T0 + 10 * 60_000; // nearer slot a (+0 h), but a has no value at lon 4.9
  const fallback = claimAt(bare, 53.0, 4.9, t)!;
  assert.equal(fallback.layer.stack, false);
  assert.equal(datasetIdOfClaim(ctx, fallback, 53.0, 4.9, t), 'ib');
  assert.equal(datasetIdOfClaim(ctx, claimAt(ctx, 53.0, 4.9, t)!, 53.0, 4.9, t), 'ib');
  // Elsewhere both slots have values: the nearer one names the file.
  assert.equal(datasetIdOfClaim(ctx, claimAt(bare, 53.0, 5.2, t)!, 53.0, 5.2, t), 'ia');
});
