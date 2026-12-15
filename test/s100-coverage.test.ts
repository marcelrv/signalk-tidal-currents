// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /coverage` and `getCoverage` (src/s100Coverage.ts, the stub in
 * src/api.ts, src/currentsApi.ts) and the S-100 OpenAPI draft in src/index.ts.
 * Synthetic fixtures only.
 */

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as module from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ApiState, DatasetVersion, registerS100Routes } from '../dist/api.js';
import { BboxWrap, parseBboxWrap } from '../dist/bbox.js';
import { CoverageDto, CoverageSourceDto, CurrentsApiError, CurrentsApiV1, createCurrentsApi } from '../dist/currentsApi.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadHarmonicsDir } from '../dist/harmonics.js';
import { pluginConstructor, s100OpenApi } from '../dist/index.js';
import { isVectorCapable } from '../dist/predict.js';
import {
  WATER_LEVEL_DATUMS,
  WATER_LEVEL_DATUM_METHODS,
  WaterLevelSourceInput,
  buildCoverage,
  isoDuration,
  unionArcs,
  waterLevelEligibility,
} from '../dist/s100Coverage.js';
import { sampleS111Grid } from '../dist/s100Sample.js';
import { S100SampleCounters } from '../dist/s100Sample.js';
import { S100StationCounters, sampleS111Stations } from '../dist/s100SampleStations.js';
import { createUtcefSource } from '../dist/utcef.js';
import { encodeGrib2File } from './grib2-testutil.js';
import { HOUR, ROOT, T0, UtcefStationSpec, gribDirOf, uvFields, writeUtcefDir } from './grid-testutil.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures');
const legacyData = loadHarmonicsDir(FIXTURES);

const box = (raw: string): BboxWrap => {
  const b = parseBboxWrap(raw);
  assert.ok(!('error' in b), raw);
  return b as BboxWrap;
};

type Fields = ReturnType<typeof uvFields>;
/** u/v fields for the given forecast hours of one n x n grid (la1, lo1, step d). */
const series = (la1: number, lo1: number, d: number, n: number, hours: number[]): Fields =>
  hours.flatMap((h) => uvFields(la1, lo1, d, n, { u: 0.4, v: 0.2, forecastHours: h }));
const atDepth = (fields: Fields, m: number): Fields => fields.map((f) => ({ ...f, surfaceType: 160, surfaceValue: m }));

interface StackEntry {
  id: string;
  type: 'grib2' | 'utcef' | 'harmonic';
  files: string[];
}

function stateOf(opts: {
  grib?: Record<string, Fields>;
  utcef?: Record<string, UtcefStationSpec[]>;
  legacy?: boolean;
  stack?: StackEntry[] | (() => StackEntry[]);
  extra?: Partial<ApiState>;
}): ApiState {
  const stack = opts.stack;
  return {
    data: opts.legacy ? legacyData : null,
    error: null,
    preferGrib: true,
    grib: opts.grib ? createGribSource(gribDirOf(opts.grib), 0) : undefined,
    utcef: opts.utcef ? createUtcefSource(writeUtcefDir(opts.utcef), 0) : undefined,
    datasetRank: stack ? (typeof stack === 'function' ? stack : () => stack) : undefined,
    ...opts.extra,
  };
}

interface Captured {
  code: number;
  body: any;
}

/** The HTTP route, called the way the router calls it (query values are strings; the handler may answer later). */
function httpCoverage(state: ApiState) {
  const routes = new Map<string, (req: any, res: any) => void>();
  registerS100Routes({ get: (p, h) => routes.set(p, h) }, state);
  assert.deepEqual([...routes.keys()], ['/coverage']);
  return (query: Record<string, unknown>): Promise<Captured> =>
    new Promise((resolve) => {
      let code = 200;
      const res = {
        status(c: number) {
          code = c;
          return res;
        },
        json(body: unknown) {
          resolve({ code, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
        },
      };
      routes.get('/coverage')!({ query, params: {} }, res);
    });
}

/** Coverage over HTTP for a box string; asserts a 200. */
async function cover(state: ApiState, bbox: string, quantity?: string): Promise<CoverageDto> {
  const r = await httpCoverage(state)(quantity === undefined ? { bbox } : { bbox, quantity });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  return r.body as CoverageDto;
}

const ids = (c: CoverageDto): string[] => c.sources.map((s) => s.id);
const sourceOf = (c: CoverageDto, id: string): CoverageSourceDto => {
  const s = c.sources.find((x) => x.id === id);
  assert.ok(s, `source ${id} in ${ids(c)}`);
  return s;
};

const W = '4.5,52.5,6,54'; // around the 4.9..5.5 x 52.9..53.5 fixtures
const A = (hours = [0, 1, 2]) => series(52.9, 4.9, 0.1, 7, hours);
const THREE = (): Record<string, Fields> => ({ 'a.grb2': A(), 'b.grb2': A(), 'c.grb2': A() });
const stackOf = (...idsIn: string[]): StackEntry[] => idsIn.map((id) => ({ id: id.toUpperCase(), type: 'grib2', files: [`${id}.grb2`] }));

// ── 1. Priority order ──

test('coverage: sources follow the stack order and a reorder changes it', async () => {
  let stack = stackOf('b', 'a', 'c');
  const state = stateOf({ grib: THREE(), stack: () => stack });
  const c = await cover(state, W);
  assert.deepEqual(ids(c), ['B', 'A', 'C']);
  assert.deepEqual(
    c.sources.map((s) => s.rank),
    [0, 1, 2],
  );
  stack = stackOf('c', 'a', 'b');
  const d = await cover(state, W);
  assert.deepEqual(ids(d), ['C', 'A', 'B']);
  assert.notEqual(c.etag, d.etag);
  assert.deepEqual(d.files, [{ product: 'S-111', layout: 'grid', dataCodingFormat: 2, depth: null, sources: ['C', 'A', 'B'] }]);
});

test('coverage: orphan ids, the legacy harmonic source and type-rank fallback datasets sit where the resolver puts them', async () => {
  const utcef = { 'u.utcef': [['U1', 53.2, 5.2] as UtcefStationSpec] };
  // Stack: an orphan UTCEF first, then an orphan GRIB. No harmonic stack entry: the legacy stations come last, as legacy:harmonic.
  const stack: StackEntry[] = [
    { id: 'orphan:utcef:u.utcef', type: 'utcef', files: ['u.utcef'] },
    { id: 'orphan:grib:a.grb2', type: 'grib2', files: ['a.grb2'] },
  ];
  const c = await cover(stateOf({ grib: { 'a.grb2': A() }, utcef, legacy: true, stack }), '5,53,5.5,53.5');
  assert.deepEqual(ids(c), ['orphan:utcef:u.utcef', 'orphan:grib:a.grb2', 'legacy:harmonic']);
  assert.equal(sourceOf(c, 'legacy:harmonic').kind, 'harmonicPrediction');

  // A harmonic stack entry: the legacy source is listed under that id, at its stack position.
  const withH = await cover(
    stateOf({ grib: { 'a.grb2': A() }, legacy: true, stack: [{ id: 'H', type: 'harmonic', files: [] }, stack[1]] }),
    '5,53,5.5,53.5',
  );
  assert.deepEqual(ids(withH), ['H', 'orphan:grib:a.grb2']);

  // No stack at all: the data is split back by file, labelled like the samplers label it.
  const bare = await cover(stateOf({ grib: { 'a.grb2': A() }, utcef }), '5,53,5.5,53.5');
  assert.deepEqual(new Set(ids(bare)), new Set(['grib:a.grb2', 'utcef:u.utcef']));
  assert.deepEqual(ids(bare), ['grib:a.grb2', 'utcef:u.utcef'], 'type-rank order: GRIB, then UTCEF');
  const reversed = await cover(
    stateOf({ grib: { 'a.grb2': A() }, utcef, extra: { sourcePriority: ['utcef', 'harmonic', 'grib2'] } }),
    '5,53,5.5,53.5',
  );
  assert.deepEqual(ids(reversed), ['utcef:u.utcef', 'grib:a.grb2']);
});

// ── 2. Box filtering ──

test('coverage: datasets outside the box are left out; a crossing box keeps sources on both sides', async () => {
  const state = stateOf({
    grib: {
      'near.grb2': A(),
      'far.grb2': series(10, 320, 0.5, 5, [0, 1]),
      // A 0..360 grid from 178E to 182E (= 178E..178W), lat 10..14.
      'east.grb2': series(10, 178, 1, 5, [0, 1]),
    },
    stack: [
      { id: 'NEAR', type: 'grib2', files: ['near.grb2'] },
      { id: 'FAR', type: 'grib2', files: ['far.grb2'] },
      { id: 'EAST', type: 'grib2', files: ['east.grb2'] },
    ],
  });
  assert.deepEqual(ids(await cover(state, W)), ['NEAR']);
  assert.deepEqual(ids(await cover(state, '-41,9,-38,13')), ['FAR']);
  // The grid straddles +-180: either side of it reaches it, and its extent is written west > east.
  for (const b of ['177,10,180,14', '-180,10,-177,14', '177,10,-177,14']) {
    const c = await cover(state, b);
    assert.deepEqual(ids(c), ['EAST'], b);
    assert.deepEqual(sourceOf(c, 'EAST').extent, { west: 178, south: 10, east: -178, north: 14 });
  }
  const crossing = await cover(state, '177,10,-177,14');
  assert.deepEqual(crossing.bbox, { west: 177, south: 10, east: -177, north: 14, crosses: true });
  assert.equal((await cover(state, '4.5,52.5,6,54')).bbox.crosses, false);
  // Both sides of the grid on a world-wide box: all three.
  assert.deepEqual(ids(await cover(state, '-180,-90,180,90')).sort(), ['EAST', 'FAR', 'NEAR']);
});

test('coverage: unionArcs picks the smallest arc, whatever the frame', () => {
  assert.deepEqual(unionArcs([{ start: 170, width: 20 }]), { west: 170, east: -170 });
  assert.deepEqual(
    unionArcs([
      { start: 179, width: 0 },
      { start: -179, width: 0 },
    ]),
    { west: 179, east: -179 },
  );
  assert.deepEqual(
    unionArcs([
      { start: 10, width: 0 },
      { start: 30, width: 0 },
    ]),
    { west: 10, east: 30 },
  );
  assert.deepEqual(unionArcs([{ start: -150, width: 250 }]), { west: -150, east: 100 }, 'an arc wider than 180 degrees');
  assert.deepEqual(unionArcs([{ start: 0, width: 360 }]), { west: -180, east: 180 });
  assert.deepEqual(
    unionArcs([
      { start: 0, width: 200 },
      { start: 190, width: 170 },
    ]),
    { west: -180, east: 180 },
    'fully covered',
  );
  assert.deepEqual(unionArcs([{ start: 180, width: 0 }]), { west: 180, east: 180 }, 'one station on the antimeridian');
  assert.deepEqual(
    unionArcs([
      { start: 180, width: 0 },
      { start: -179, width: 0 },
    ]),
    { west: -180, east: -179 },
  );
});

// ── 3. Per-source details ──

test('coverage: GRIB source details - resolution, times, mixed steps, extent, version', async () => {
  const versions = new Map<string, DatasetVersion>([
    ['A', { cycle: '2026-01-10T00:00:00Z', downloadedAt: '2026-01-10T05:30:00Z', sha256: 'abc' }],
  ]);
  const state = stateOf({
    grib: { 'a.grb2': A([0, 1, 2, 5, 8]), 'b.grb2': A([0, 1, 2]) },
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'orphan:grib:b.grb2', type: 'grib2', files: ['b.grb2'] },
    ],
    extra: { datasetVersions: () => versions },
  });
  const c = await cover(state, W);
  const a = sourceOf(c, 'A');
  assert.equal(a.kind, 'gribForecast');
  assert.equal(a.quantity, 'current');
  assert.equal(a.dataDynamicity, 5);
  assert.equal(a.layout, 'grid');
  assert.equal(a.dataCodingFormat, 2);
  assert.deepEqual(a.resolution, { dLon: 0.1, dLat: 0.1 });
  assert.deepEqual(a.extent, { west: 4.9, south: 52.9, east: 5.5, north: 53.5 });
  assert.equal(a.time.start, new Date(T0).toISOString());
  assert.equal(a.time.end, new Date(T0 + 8 * HOUR).toISOString());
  assert.equal(a.time.count, 5);
  assert.deepEqual(a.time.steps, ['PT1H', 'PT3H'], 'distinct intervals of the mixed 1 h / 3 h series');
  assert.equal(a.time.defaultStep, undefined);
  assert.equal(a.depth, null, 'surface');
  assert.deepEqual(a.version, { cycle: '2026-01-10T00:00:00Z', downloadedAt: '2026-01-10T05:30:00Z', sha256: 'abc' });
  assert.equal(a.lastUpdated, '2026-01-10T05:30:00.000Z');
  assert.match(a.etag, /^"s-[0-9a-f]{16}"$/);
  const b = sourceOf(c, 'orphan:grib:b.grb2');
  assert.equal(b.version, undefined, 'no manifest entry for an orphan');
  assert.deepEqual(b.time.steps, ['PT1H']);
  assert.ok(b.lastUpdated && Number.isFinite(Date.parse(b.lastUpdated)), 'file mtime');
  assert.match(c.etag, /^"c-[0-9a-f]{16}"$/);
  assert.deepEqual(c.budget, { values: 4_000_000, maxSteps: 20_000 });
});

test('coverage: nodesInBox equals what the sampler plans (plain, partial and crossing boxes)', async () => {
  const state = stateOf({
    grib: { 'a.grb2': A(), 'x.grb2': series(10, 178, 1, 5, [0, 1]) },
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'X', type: 'grib2', files: ['x.grb2'] },
    ],
  });
  for (const [b, src] of [
    [W, 'A'],
    ['5,53,5.3,53.2', 'A'],
    ['4.95,52.95,5.05,53.05', 'A'],
    ['177,10,-177,14', 'X'],
    ['-180,10,-178.5,12', 'X'],
    ['179.5,11,180,13', 'X'],
  ] as const) {
    const counters: S100SampleCounters = { claims: 0, layerProbes: 0, samples: 0, nodes: 0, values: 0, claimPasses: 0 };
    await sampleS111Grid(state, { box: box(b), start: T0, end: T0 + 2 * HOUR, source: src }, { counters });
    const c = await cover(state, b);
    assert.equal(sourceOf(c, src).nodesInBox, counters.nodes, `${src} in ${b}`);
  }
});

test('coverage: depth - surface is null, a subsurface level is heightOrDepth below datum 3, mixed depths report the shallowest', async () => {
  const state = stateOf({
    grib: { 'a.grb2': A(), 'd10.grb2': atDepth(A(), 10), 'm.grb2': [...atDepth(A([0, 1]), 20), ...atDepth(A([2, 3]), 5)] },
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'D10', type: 'grib2', files: ['d10.grb2'] },
      { id: 'MIX', type: 'grib2', files: ['m.grb2'] },
    ],
  });
  const c = await cover(state, W);
  assert.equal(sourceOf(c, 'A').depth, null);
  assert.deepEqual(sourceOf(c, 'D10').depth, { kind: 'heightOrDepth', depth: 10, verticalDatum: 3 });
  assert.deepEqual(sourceOf(c, 'MIX').depth, { kind: 'heightOrDepth', depth: 5, verticalDatum: 3 });
});

test('coverage: UTCEF stations - layout, extent, stations in the box, default step; stack layers reaching a box with none inside', async () => {
  const state = stateOf({
    utcef: {
      'a.utcef': [
        ['S1', 53.0, 5.0],
        ['S2', 53.4, 5.4],
        ['S3', 55.0, 7.0],
      ],
    },
    stack: [{ id: 'UA', type: 'utcef', files: ['a.utcef'] }],
  });
  const c = await cover(state, '4.8,52.8,5.6,53.6');
  const u = sourceOf(c, 'UA');
  assert.equal(u.kind, 'harmonicPrediction');
  assert.equal(u.dataDynamicity, 2);
  assert.equal(u.layout, 'stations');
  assert.equal(u.dataCodingFormat, 1);
  assert.equal(u.resolution, null);
  assert.equal(u.depth, null);
  assert.deepEqual(u.extent, { west: 5, south: 53, east: 7, north: 55 }, "the dataset's full extent, not the box");
  assert.deepEqual(u.time, { start: null, end: null, steps: ['PT30M'], defaultStep: 'PT30M' });
  assert.equal(u.nodesInBox, 2);
  const counters: S100StationCounters = { predictions: 0, claims: 0, stations: 0, steps: 0, values: 0 };
  await sampleS111Stations(state, { box: box('4.8,52.8,5.6,53.6'), start: T0, end: T0 + HOUR }, { counters });
  assert.equal(counters.stations, u.nodesInBox);
  // Close to a station but with none inside: the dataset reaches the box (station reach), nodesInBox is 0.
  const near = await cover(state, '5.001,53.001,5.002,53.002');
  assert.equal(sourceOf(near, 'UA').nodesInBox, 0);
  assert.deepEqual(ids(await cover(state, '20,20,21,21')), []);
});

test('coverage: legacy harmonic stations are listed only when vector-capable stations reach the box', async () => {
  const stack: StackEntry[] = [
    { id: 'H', type: 'harmonic', files: [] },
    { id: 'A', type: 'grib2', files: ['a.grb2'] },
  ];
  const base = { grib: { 'a.grb2': A() }, stack };
  const c = await cover(stateOf({ ...base, legacy: true }), '5,53,5.5,53.5');
  const h = sourceOf(c, 'H');
  assert.equal(h.layout, 'stations');
  assert.equal(h.nodesInBox, 1, 'the one station with a flood/ebb axis');
  assert.deepEqual(h.time, { start: null, end: null, steps: ['PT30M'], defaultStep: 'PT30M' });
  const counters: S100StationCounters = { predictions: 0, claims: 0, stations: 0, steps: 0, values: 0 };
  await sampleS111Stations(stateOf({ ...base, legacy: true }), { box: box('5,53,5.5,53.5'), start: T0, end: T0 + HOUR }, { counters });
  assert.equal(counters.stations, h.nodesInBox);
  // Far from every station: not listed.
  assert.deepEqual(ids(await cover(stateOf({ ...base, legacy: true }), '20,20,21,21')), []);
  // Harmonic data without a single vector-capable station: never listed.
  const noAxis = { ...legacyData, stations: legacyData.stations.filter((s) => !isVectorCapable(s)) };
  assert.ok(noAxis.stations.length > 0);
  const state = { ...stateOf({ ...base }), data: noAxis };
  assert.deepEqual(ids(await cover(state, '5,53,5.5,53.5')), ['A']);
});

// ── 4. files[] ──

test('coverage: grid and station sources are separate files, a grid-only area has one group, depths split S-111 grid files', async () => {
  const state = stateOf({
    grib: { 'a.grb2': A(), 'b.grb2': A(), 'd.grb2': atDepth(A(), 10) },
    utcef: { 'u.utcef': [['S1', 53.0, 5.0]] },
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'UA', type: 'utcef', files: ['u.utcef'] },
      { id: 'B', type: 'grib2', files: ['b.grb2'] },
      { id: 'D', type: 'grib2', files: ['d.grb2'] },
    ],
  });
  const mixed = await cover(state, W);
  assert.deepEqual(ids(mixed), ['A', 'UA', 'B', 'D']);
  assert.deepEqual(mixed.files, [
    { product: 'S-111', layout: 'grid', dataCodingFormat: 2, depth: null, sources: ['A', 'B'] },
    { product: 'S-111', layout: 'stations', dataCodingFormat: 1, depth: null, sources: ['UA'] },
    {
      product: 'S-111',
      layout: 'grid',
      dataCodingFormat: 2,
      depth: { kind: 'heightOrDepth', depth: 10, verticalDatum: 3 },
      sources: ['D'],
    },
  ]);
  // Only grid sources on the same depth: a single group.
  const gridOnly = await cover(stateOf({ grib: { 'a.grb2': A(), 'b.grb2': A() }, stack: stackOf('a', 'b') }), W);
  assert.deepEqual(gridOnly.files, [{ product: 'S-111', layout: 'grid', dataCodingFormat: 2, depth: null, sources: ['A', 'B'] }]);
  // Groups are ordered by the rank of their first source.
  const stations = await cover(
    stateOf({
      grib: { 'a.grb2': A() },
      utcef: { 'u.utcef': [['S1', 53.0, 5.0]] },
      stack: [
        { id: 'UA', type: 'utcef', files: ['u.utcef'] },
        { id: 'A', type: 'grib2', files: ['a.grb2'] },
      ],
    }),
    W,
  );
  assert.deepEqual(
    stations.files.map((f) => (f.product === 'S-111' ? f.layout : f.product)),
    ['stations', 'grid'],
  );
});

// ── 5. Water level ──

test('water level eligibility: the vocabulary table', () => {
  assert.deepEqual(waterLevelEligibility('msl', 'provider_field'), { s100VerticalDatum: 3, s104Eligible: true });
  assert.deepEqual(waterLevelEligibility('lat', 'official_grid'), { s100VerticalDatum: 23, s104Eligible: true });
  assert.deepEqual(waterLevelEligibility('mllw', 'tide_model_grid'), { s100VerticalDatum: 12, s104Eligible: true });
  assert.deepEqual(waterLevelEligibility('msl', 'model_mean'), { s100VerticalDatum: 3, s104Eligible: true });
  assert.deepEqual(waterLevelEligibility('msl', 'model_mdt'), { s100VerticalDatum: 3, s104Eligible: true });
  // The datum is known but the level is the model's own, or raw: refused.
  const native = waterLevelEligibility('model_native', 'model_mean');
  assert.equal(native.s104Eligible, false);
  assert.equal(native.s100VerticalDatum, null);
  assert.match(native.notEligibleReason!, /router-data#28/);
  const raw = waterLevelEligibility('msl', 'raw');
  assert.equal(raw.s104Eligible, false);
  assert.equal(raw.s100VerticalDatum, 3, 'the code is still reported');
  assert.match(raw.notEligibleReason!, /raw/);
  // A missing datum is never defaulted.
  for (const missing of [null, undefined, '']) {
    const r = waterLevelEligibility(missing, 'official_grid');
    assert.deepEqual(r.s104Eligible, false);
    assert.equal(r.s100VerticalDatum, null);
    assert.match(r.notEligibleReason!, /unknown/);
  }
  // Known strings without a code yet, and strings outside the vocabulary.
  for (const d of ['chs_cd', 'igld85', 'lwd']) {
    const r = waterLevelEligibility(d, 'official_grid');
    assert.equal(r.s104Eligible, false, d);
    assert.equal(r.s100VerticalDatum, null);
    assert.match(r.notEligibleReason!, /router-data#29/);
  }
  const odd = waterLevelEligibility('mean_tide_level', 'official_grid');
  assert.equal(odd.s104Eligible, false);
  assert.match(odd.notEligibleReason!, /unknown vertical datum 'mean_tide_level'/);
  assert.equal(waterLevelEligibility('msl', 'made_up').s104Eligible, false);
  // The vocabulary is exactly router-data#45's.
  assert.deepEqual(Object.keys(WATER_LEVEL_DATUMS).sort(), ['chs_cd', 'igld85', 'lat', 'lwd', 'mllw', 'model_native', 'msl']);
  assert.deepEqual([...WATER_LEVEL_DATUM_METHODS].sort(), [
    'model_mdt',
    'model_mean',
    'official_grid',
    'provider_field',
    'raw',
    'tide_model_grid',
  ]);
  for (const m of WATER_LEVEL_DATUM_METHODS) assert.ok(typeof waterLevelEligibility('msl', m).s104Eligible === 'boolean');
});

const wl = (id: string, datum: string | null, datumMethod: string | null): WaterLevelSourceInput => ({
  id,
  extent: { west: 4.9, south: 52.9, east: 5.5, north: 53.5 },
  resolution: { dLon: 0.1, dLat: 0.1 },
  time: { start: new Date(T0).toISOString(), end: new Date(T0 + 2 * HOUR).toISOString(), steps: ['PT1H'], count: 3 },
  nodesInBox: 49,
  lastUpdated: null,
  datum,
  datumMethod,
});

test('coverage: water-level sources carry the eligibility fields, ineligible ones are in no file, quantity filters', async () => {
  const state = stateOf({ grib: { 'a.grb2': A() }, stack: stackOf('a') });
  const waterLevelSources = [
    wl('wl-msl', 'msl', 'official_grid'),
    wl('wl-lat', 'lat', 'tide_model_grid'),
    wl('wl-msl2', 'msl', 'provider_field'),
    wl('wl-native', 'model_native', 'raw'),
    wl('wl-none', null, null),
  ];
  const b = box(W);
  const c = buildCoverage(state, b, { waterLevelSources });
  assert.deepEqual(ids(c), ['A', 'wl-msl', 'wl-lat', 'wl-msl2', 'wl-native', 'wl-none']);
  const lat = c.sources.find((s) => s.id === 'wl-lat')!;
  assert.equal(lat.quantity, 'waterLevel');
  assert.equal(lat.kind, 'gribForecast');
  assert.equal(lat.layout, 'grid');
  assert.equal(lat.dataCodingFormat, 2);
  assert.equal(lat.dataDynamicity, 5);
  assert.deepEqual([lat.datum, lat.datumMethod, lat.s100VerticalDatum, lat.s104Eligible], ['lat', 'tide_model_grid', 23, true]);
  const none = c.sources.find((s) => s.id === 'wl-none')!;
  assert.deepEqual([none.datum, none.s100VerticalDatum, none.s104Eligible], [null, null, false]);
  assert.match(none.notEligibleReason!, /unknown/);
  assert.match(c.sources.find((s) => s.id === 'wl-native')!.notEligibleReason!, /router-data#28/);
  assert.deepEqual(
    c.files.filter((f) => f.product === 'S-104'),
    [
      { product: 'S-104', layout: 'grid', dataCodingFormat: 2, verticalDatum: 3, sources: ['wl-msl', 'wl-msl2'] },
      { product: 'S-104', layout: 'grid', dataCodingFormat: 2, verticalDatum: 23, sources: ['wl-lat'] },
    ],
  );
  const allFiled = c.files.flatMap((f) => f.sources);
  assert.ok(!allFiled.includes('wl-native') && !allFiled.includes('wl-none'));
  // quantity filters sources, files and ranks.
  const onlyLevel = buildCoverage(state, b, { quantity: 'waterLevel', waterLevelSources });
  assert.deepEqual(ids(onlyLevel)[0], 'wl-msl');
  assert.equal(onlyLevel.sources[0].rank, 0);
  assert.ok(onlyLevel.files.every((f) => f.product === 'S-104'));
  const onlyCurrent = buildCoverage(state, b, { quantity: 'current', waterLevelSources });
  assert.deepEqual(ids(onlyCurrent), ['A']);
  assert.notEqual(onlyCurrent.etag, c.etag);
  assert.notEqual(onlyLevel.etag, onlyCurrent.etag);
  // Nothing in the plugin supplies water level yet: the route lists none.
  assert.deepEqual(ids(await cover(state, W, 'waterLevel')), []);
});

// ── 6. ETags ──

test('coverage: ETags are stable and change at once with a file, a removed dataset, the priority or the version', async () => {
  const dir = gribDirOf({ 'a.grb2': A(), 'b.grb2': A() });
  let stack = stackOf('a', 'b');
  const versions = new Map<string, DatasetVersion>();
  const state: ApiState = {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(dir, 0),
    datasetRank: () => stack,
    datasetVersions: () => versions,
  };
  const base = await cover(state, W);
  const again = await cover(state, W);
  assert.deepEqual(again, base, 'stable across calls');
  assert.equal((await cover(state, '4.6,52.6,6,54')).sources[0].etag, base.sources[0].etag, 'the source ETag does not depend on the box');
  assert.notEqual((await cover(state, '4.6,52.6,6,54')).etag, base.etag, 'the top-level one does');
  assert.notEqual((await cover(state, W, 'current')).etag, base.etag, 'and on the quantity');

  // A file changes in place: mtime only, then size.
  const file = path.join(dir, 'a.grb2');
  const st = fs.statSync(file);
  fs.utimesSync(file, st.atime, new Date(st.mtimeMs + 5000));
  const touched = await cover(state, W);
  assert.notEqual(touched.etag, base.etag);
  assert.notEqual(sourceOf(touched, 'A').etag, sourceOf(base, 'A').etag);
  assert.equal(sourceOf(touched, 'B').etag, sourceOf(base, 'B').etag, 'the other dataset is unchanged');
  fs.writeFileSync(file, encodeGrib2File(A([0, 1, 2, 3])));
  const grown = await cover(state, W);
  assert.notEqual(grown.etag, touched.etag);
  assert.equal(sourceOf(grown, 'A').time.count, 4);

  // The manifest version changes (a re-download of the same bytes).
  versions.set('A', { sha256: 'one' });
  const v1 = await cover(state, W);
  assert.notEqual(v1.etag, grown.etag);
  versions.set('A', { sha256: 'two' });
  assert.notEqual((await cover(state, W)).etag, v1.etag);

  // A priority change (stack order) and a source-type order change.
  const before = await cover(state, W);
  stack = stackOf('b', 'a');
  const reordered = await cover(state, W);
  assert.notEqual(reordered.etag, before.etag);
  stack = stackOf('a', 'b');
  assert.equal((await cover(state, W)).etag, before.etag, 'back to the same state: the same ETag');
  state.sourcePriority = ['utcef', 'harmonic', 'grib2'];
  const typeOrder = await cover(state, W);
  assert.notEqual(typeOrder.etag, before.etag);
  assert.deepEqual(ids(typeOrder), ids(before), 'the answer is the same, the ETag still moves');
  state.sourcePriority = undefined;
  state.preferGrib = false;
  assert.notEqual((await cover(state, W)).etag, before.etag, 'preferGrib is the type order when sourcePriority is unset');
  state.preferGrib = true;
  state.maxStationKm = 5;
  assert.notEqual((await cover(state, W)).etag, before.etag, 'the station reach');
  state.maxStationKm = undefined;

  // A dataset removed (its file goes with it: a file no stack entry owns would be listed as an unstacked one).
  fs.rmSync(path.join(dir, 'b.grb2'));
  stack = stackOf('a');
  const removed = await cover(state, W);
  assert.deepEqual(ids(removed), ['A']);
  assert.notEqual(removed.etag, before.etag);
});

test('plugin: /coverage follows a priority change, a delete and a new download at once (no 5 s window)', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'plugin-'));
  const g = gribDirOf({ 'a.grb2': A(), 'b.grb2': A() });
  for (const f of ['a.grb2', 'b.grb2']) fs.copyFileSync(path.join(g, f), path.join(dataDir, f));
  const plugin = pluginConstructor({ setPluginStatus: () => {}, setPluginError: () => {}, handleMessage: () => {} });
  const handlers = new Map<string, (req: any, res: any) => void>();
  const reg = (m: string) => (p: string, h: (req: any, res: any) => void) => void handlers.set(`${m} ${p}`, h);
  const group = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
  plugin.registerWithRouter({ ...group, access: () => group } as any);
  plugin.start({ dataDir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  const call = (key: string, req: Record<string, unknown>) =>
    new Promise<Captured>((resolve) => {
      let code = 200;
      const res = {
        status(c: number) {
          code = c;
          return res;
        },
        json(body: unknown) {
          resolve({ code, body: JSON.parse(JSON.stringify(body)) });
        },
      };
      handlers.get(key)!({ params: {}, query: {}, body: undefined, ...req }, res);
    });
  const get = async () => (await call('GET /coverage', { query: { bbox: W } })).body as CoverageDto;
  try {
    const first = await get();
    assert.deepEqual(ids(first).sort(), ['orphan:grib:a.grb2', 'orphan:grib:b.grb2']);
    const put = await call('PUT /priority', { body: { datasets: ['orphan:grib:b.grb2', 'orphan:grib:a.grb2'] } });
    assert.equal(put.code, 200);
    const reordered = await get();
    assert.deepEqual(ids(reordered), ['orphan:grib:b.grb2', 'orphan:grib:a.grb2']);
    assert.notEqual(reordered.etag, first.etag);
    const swapped = await call('PUT /priority', { body: { datasets: ['orphan:grib:a.grb2', 'orphan:grib:b.grb2'] } });
    assert.equal(swapped.code, 200);
    assert.deepEqual(ids(await get()), ['orphan:grib:a.grb2', 'orphan:grib:b.grb2']);
    const pre = await get();
    const typeOrder = await call('PUT /priority', { body: { order: ['utcef', 'harmonic', 'grib2'] } });
    assert.equal(typeOrder.code, 200);
    assert.notEqual((await get()).etag, pre.etag, 'the source-type order');
    // A delete through the manager.
    const before = await get();
    assert.equal((await call('DELETE /datasets/:id', { params: { id: 'orphan:grib:b.grb2' } })).code, 200);
    const after = await get();
    assert.deepEqual(ids(after), ['orphan:grib:a.grb2']);
    assert.notEqual(after.etag, before.etag);
  } finally {
    plugin.stop();
  }
  assert.equal((await call('GET /coverage', { query: { bbox: W } })).code, 503, 'a stopped plugin has no data');
});

// ── 7. HTTP vs handle ──

test('getCoverage and GET /coverage answer with the same JSON; the handle rejects like the route', async () => {
  const state = stateOf({
    grib: { 'a.grb2': A([0, 1, 4]), 'x.grb2': series(10, 178, 1, 5, [0, 1]) },
    utcef: { 'u.utcef': [['S1', 53.0, 5.0]] },
    legacy: true,
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'X', type: 'grib2', files: ['x.grb2'] },
      { id: 'UA', type: 'utcef', files: ['u.utcef'] },
      { id: 'H', type: 'harmonic', files: [] },
    ],
  });
  let running = true;
  const api = createCurrentsApi(state, () => running) as CurrentsApiV1;
  assert.equal(typeof api.getCoverage, 'function');
  assert.equal(api.version, 1);
  assert.equal(api.getS111, undefined, 'declared, not implemented');
  assert.equal(api.getS104, undefined);
  assert.equal(api.onChange, undefined);
  const http = httpCoverage(state);
  for (const [b, q] of [
    ['4.5,52.5,6,54', undefined],
    ['177,10,-177,14', undefined],
    ['4.5,52.5,6,54', 'current'],
    ['-180,-90,180,90', 'waterLevel'],
    ['20,20,21,21', undefined],
  ] as const) {
    const [w, s, e, n] = b.split(',').map(Number);
    const viaHandle = await api.getCoverage!({ west: w, south: s, east: e, north: n }, q ? { quantity: q } : undefined);
    const viaHttp = await http(q ? { bbox: b, quantity: q } : { bbox: b });
    assert.equal(viaHttp.code, 200);
    assert.deepEqual(viaHandle, viaHttp.body, `${b} ${q}`);
  }
  // Errors: the same status and body.
  const rejection = async (p: Promise<unknown>): Promise<CurrentsApiError> => {
    try {
      await p;
    } catch (e) {
      assert.ok(e instanceof CurrentsApiError, String(e));
      return e;
    }
    assert.fail('expected a rejection');
  };
  const bad = await rejection(api.getCoverage!({ west: 5, south: 53, east: 5, north: 54 }));
  const badHttp = await http({ bbox: '5,53,5,54' });
  assert.equal(bad.status, 400);
  assert.deepEqual([bad.status, bad.body], [badHttp.code, badHttp.body]);
  const badQ = await rejection(api.getCoverage!({ west: 4, south: 52, east: 6, north: 54 }, { quantity: 'foo' as never }));
  const badQHttp = await http({ bbox: '4,52,6,54', quantity: 'foo' });
  assert.deepEqual([badQ.status, badQ.body], [badQHttp.code, badQHttp.body]);
  const nan = await rejection(api.getCoverage!({ west: NaN, south: 0, east: 1, north: 1 }));
  assert.equal(nan.status, 400);
  const noData = createCurrentsApi({ data: null, error: 'no data here' }, () => true) as CurrentsApiV1;
  const nd = await rejection(noData.getCoverage!({ west: 4, south: 52, east: 6, north: 54 }));
  assert.equal(nd.status, 503);
  assert.deepEqual(nd.body, { error: 'no data here' });
  running = false;
  assert.equal((await rejection(api.getCoverage!({ west: 4, south: 52, east: 6, north: 54 }))).status, 503);
});

// ── 8. Errors ──

test('coverage: bad parameters are 400, no data is 503, an empty box is a 200 with empty lists', async () => {
  const state = stateOf({ grib: { 'a.grb2': A() }, stack: stackOf('a') });
  const http = httpCoverage(state);
  for (const query of [
    {},
    { bbox: 'x' },
    { bbox: '1,2,3' },
    { bbox: '5,53,5,54' }, // west == east
    { bbox: '5,54,6,53' }, // south >= north
    { bbox: '5,53,200,54' },
    { bbox: ['4,52,6,54', '4,52,6,54'] }, // repeated
    { bbox: '4,52,6,54', quantity: 'foo' },
    { bbox: '4,52,6,54', quantity: ['current', 'waterLevel'] },
    { bbox: '4,52,6,54', quantity: '' },
  ]) {
    const r = await http(query);
    assert.equal(r.code, 400, JSON.stringify(query));
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal((await http({ bbox: '4,52,6,54', quantity: 'current' })).code, 200);
  assert.equal((await http({ bbox: '4,52,6,54', quantity: 'waterLevel' })).code, 200);
  // Data loaded, nothing in the box.
  const empty = await http({ bbox: '100,-10,101,-9' });
  assert.equal(empty.code, 200);
  assert.deepEqual(empty.body.files, []);
  assert.deepEqual(empty.body.sources, []);
  assert.deepEqual(empty.body.bbox, { west: 100, south: -10, east: 101, north: -9, crosses: false });
  assert.match(empty.body.etag, /^"c-/);
  // No data at all.
  const none = httpCoverage({ data: null, error: 'stopped' });
  const r = await none({ bbox: '4,52,6,54' });
  assert.equal(r.code, 503);
  assert.deepEqual(r.body, { error: 'stopped' });
  assert.equal((await none({ bbox: 'garbage' })).code, 503, 'no data wins over a bad box, as /grid');
  // UTCEF source with no stations and no GRIB: still no data.
  const emptyUtcef: ApiState = { data: null, error: null, utcef: createUtcefSource(writeUtcefDir({}), 0) };
  assert.equal((await httpCoverage(emptyUtcef)({ bbox: '4,52,6,54' })).code, 503);
});

test('isoDuration', () => {
  assert.equal(isoDuration(3600_000), 'PT1H');
  assert.equal(isoDuration(3 * 3600_000), 'PT3H');
  assert.equal(isoDuration(1800_000), 'PT30M');
  assert.equal(isoDuration(5400_000), 'PT1H30M');
  assert.equal(isoDuration(24 * 3600_000), 'PT24H');
  assert.equal(isoDuration(1500), 'PT1.5S');
});

// ── 9. Zero cost ──

const SRC = path.join(HERE, '..', 'src');

test('zero cost (static): index.ts, api.ts and currentsApi.ts have no non-type import of S-100 code', () => {
  const offenders: string[] = [];
  for (const file of ['index.ts', 'api.ts', 'currentsApi.ts']) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8');
    // Strip comments so prose cannot hide or fake an import.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const stmts = code.match(/^\s*(?:import|export)\b[^;]*?from\s*['"][^'"]+['"]|^\s*import\s*['"][^'"]+['"]/gm) ?? [];
    for (const s of stmts) {
      const spec = /['"]([^'"]+)['"]/.exec(s)![1];
      if (!/(^|\/)(s100[A-Za-z]*|bbox)(\.js)?$/.test(spec)) continue;
      if (/^\s*(?:import|export)\s+type\b/.test(s)) continue;
      offenders.push(`${file}: ${s.trim().replace(/\s+/g, ' ')}`);
    }
    // A dynamic import of S-100 code is allowed in api.ts only (the /coverage stub).
    if (file !== 'api.ts' && /\bimport\(\s*['"][^'"]*s100/.test(code)) offenders.push(`${file}: dynamic s100 import`);
  }
  assert.deepEqual(offenders, []);
  assert.match(fs.readFileSync(path.join(SRC, 'api.ts'), 'utf8'), /await import\('\.\/s100Coverage\.js'\)/);
});

test(
  'zero cost (runtime): no S-100 module is loaded until /coverage is called',
  { skip: typeof (module as { register?: unknown }).register !== 'function' && 'module.register needs Node >= 18.19' },
  () => {
    // A resolve/load hook (module.register) in a child process records every module URL the loader loads, in order,
    // into a log file the main thread marks with phases. The hook runs before a module is evaluated and the import
    // waits for it, so a line is in the log before anything of that module runs: no timing assumption.
    const dir = fs.mkdtempSync(path.join(ROOT, 'zero-cost-'));
    const log = path.join(dir, 'loads.log');
    const dataDir = fs.mkdtempSync(path.join(ROOT, 'zero-data-'));
    const g = gribDirOf({ 'a.grb2': A() });
    fs.copyFileSync(path.join(g, 'a.grb2'), path.join(dataDir, 'a.grb2'));
    fs.writeFileSync(
      path.join(dir, 'hooks.mjs'),
      `import fs from 'node:fs';\nexport async function load(url, context, next) {\n  fs.appendFileSync(process.env.LOAD_LOG, 'LOAD ' + url + '\\n');\n  return next(url, context);\n}\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'register.mjs'),
      `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(path.join(dir, 'hooks.mjs')).href)});\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'main.mjs'),
      `
import fs from 'node:fs';
const mark = (m) => fs.appendFileSync(process.env.LOAD_LOG, 'MARK ' + m + '\\n');
const { pluginConstructor } = await import(process.env.INDEX_URL);
mark('imported');
const plugin = pluginConstructor({ setPluginStatus() {}, setPluginError() {}, handleMessage() {}, emitPropertyValue() {} });
const handlers = new Map();
const reg = (m) => (p, h) => void handlers.set(m + ' ' + p, h);
const group = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
plugin.registerWithRouter({ ...group, access: () => group });
plugin.start({ dataDir: process.env.DATA_DIR, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
const call = (key, query) => new Promise((resolve) => {
  let code = 200;
  const res = { status(c) { code = c; return res; }, json(b) { resolve({ code, body: b }); } };
  handlers.get(key)({ params: {}, query, body: undefined }, res);
});
await call('GET /grid', { bbox: '4.5,52.5,6,54' });
await call('GET /vector', { latitude: '53.2', longitude: '5.2' });
mark('served');
const r = await call('GET /coverage', { bbox: '4.5,52.5,6,54' });
mark('covered ' + r.code + ' ' + r.body.sources.length);
plugin.stop();
process.exit(0);
`,
    );
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(dir, 'register.mjs')).href, path.join(dir, 'main.mjs')], {
      env: { ...process.env, LOAD_LOG: log, INDEX_URL: pathToFileURL(path.join(HERE, '..', 'dist', 'index.js')).href, DATA_DIR: dataDir },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    const at = (m: string) => lines.findIndex((l) => l.startsWith(`MARK ${m}`));
    const served = at('served');
    assert.ok(at('imported') > 0 && served > at('imported'), lines.join('\n'));
    const s100 = (l: string) => l.startsWith('LOAD ') && /\/(s100[A-Za-z]*|bbox)\.js$/.test(l);
    assert.deepEqual(lines.slice(0, served).filter(s100), [], 'S-100 code was loaded before /coverage was called');
    assert.ok(
      lines.slice(0, served).some((l) => /\/dist\/index\.js$/.test(l)),
      'the hook sees the plugin modules',
    );
    const covered = at('covered');
    assert.equal(lines[covered], 'MARK covered 200 1');
    const after = lines.slice(served, covered).filter(s100);
    assert.ok(
      after.some((l) => /\/s100Coverage\.js$/.test(l)),
      'the first /coverage loads s100Coverage.js',
    );
    assert.ok(!lines.some((l) => /s100Writer/.test(l)), 'the writer is never loaded for /coverage');
  },
);

// ── 10. OpenAPI ──

/** The plugin's OpenAPI document, as the server serves it. */
function pluginSpec(): any {
  return pluginConstructor({}).getOpenApi();
}

function* refsOf(node: unknown): Generator<string> {
  if (Array.isArray(node)) for (const n of node) yield* refsOf(n);
  else if (node && typeof node === 'object')
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string') yield v;
      else yield* refsOf(v);
    }
}

function resolveRef(spec: any, ref: string): any {
  assert.ok(ref.startsWith('#/'), ref);
  let node = spec;
  for (const part of ref.slice(2).split('/')) {
    assert.ok(node && typeof node === 'object' && part in node, `unresolved $ref ${ref}`);
    node = node[part];
  }
  return node;
}

/** A small JSON-schema walker for the subset the spec uses: type, properties, required, items, enum, nullable, oneOf, $ref. Undeclared properties are errors, so the schema cannot drift from the answer. */
function validate(spec: any, schema: any, value: unknown, at = '$'): string[] {
  if (schema.$ref) return validate(spec, resolveRef(spec, schema.$ref), value, at);
  if (value === null) return schema.nullable ? [] : [`${at}: null is not allowed`];
  if (schema.oneOf) {
    const results = schema.oneOf.map((s: unknown) => validate(spec, s, value, at));
    const ok = results.filter((r: string[]) => r.length === 0).length;
    return ok === 1 ? [] : [`${at}: matches ${ok} of ${results.length} oneOf branches (${results.flat().join('; ')})`];
  }
  const errors: string[] = [];
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') return [`${at}: not a string`];
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return [`${at}: not a number`];
      break;
    case 'integer':
      if (!Number.isInteger(value)) return [`${at}: not an integer`];
      break;
    case 'boolean':
      if (typeof value !== 'boolean') return [`${at}: not a boolean`];
      break;
    case 'array':
      if (!Array.isArray(value)) return [`${at}: not an array`];
      value.forEach((v, i) => errors.push(...validate(spec, schema.items, v, `${at}[${i}]`)));
      break;
    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return [`${at}: not an object`];
      const obj = value as Record<string, unknown>;
      for (const k of schema.required ?? []) if (obj[k] === undefined) errors.push(`${at}: missing ${k}`);
      for (const [k, v] of Object.entries(obj)) {
        if (!schema.properties?.[k]) errors.push(`${at}: undeclared property ${k}`);
        else errors.push(...validate(spec, schema.properties[k], v, `${at}.${k}`));
      }
      break;
    }
    case undefined:
      break;
    default:
      errors.push(`${at}: unsupported type ${schema.type}`);
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} not in ${JSON.stringify(schema.enum)}`);
  return errors;
}

test('openapi: the plugin spec is well formed, every $ref resolves, every operation has responses', () => {
  const spec = pluginSpec();
  assert.match(spec.openapi, /^3\.0\./);
  assert.ok(spec.info.title && spec.info.version);
  assert.ok(spec.paths && Object.keys(spec.paths).length > 0);
  for (const [p, item] of Object.entries<any>(spec.paths)) {
    assert.ok(p.startsWith('/'), p);
    for (const [method, op] of Object.entries<any>(item)) {
      assert.ok(['get', 'post', 'put', 'delete'].includes(method), `${p} ${method}`);
      assert.ok(op.responses && Object.keys(op.responses).length > 0, `${p} ${method} responses`);
      for (const prm of op.parameters ?? []) assert.ok(prm.name && ['query', 'path'].includes(prm.in), `${p} param`);
    }
  }
  const refs = [...refsOf(spec)];
  assert.ok(refs.length > 5);
  for (const r of refs) resolveRef(spec, r);
  // The standalone document is the S-100 part of the same objects.
  for (const r of refsOf(s100OpenApi)) resolveRef(s100OpenApi, r);
  assert.deepEqual(Object.keys(s100OpenApi.paths), ['/coverage', '/s111', '/s104']);
  for (const p of ['/coverage', '/s111', '/s104']) assert.equal(spec.paths[p], (s100OpenApi.paths as any)[p]);
});

test('openapi: every route the plugin registers has a path and method in the spec; /coverage is on the plugin router only', () => {
  const spec = pluginSpec();
  const registered: string[] = [];
  const rec = (method: string) => (p: string) => void registered.push(`${method} ${p}`);
  const group = { get: rec('get'), post: rec('post'), put: rec('put'), delete: rec('delete') };
  pluginConstructor({}).registerWithRouter({ ...group, access: () => group } as any);
  assert.ok(registered.includes('get /coverage'));
  const missing = registered.filter((r) => {
    const [method, p] = r.split(' ');
    const item = spec.paths[p.replace(/:([A-Za-z]+)/g, '{$1}')];
    return !item || !item[method];
  });
  assert.deepEqual(missing, []);
  // The /signalk/v2/api/currents mount (app.get) never gets /coverage.
  const v2: string[] = [];
  const plugin = pluginConstructor({
    get: (p: string) => void v2.push(p),
    getDataDirPath: () => fs.mkdtempSync(path.join(ROOT, 'v2-')),
    setPluginStatus() {},
    setPluginError() {},
    handleMessage() {},
  });
  plugin.start({ dataDir: fs.mkdtempSync(path.join(ROOT, 'v2d-')), publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  plugin.stop();
  assert.ok(
    v2.some((p) => p.endsWith('/grid')),
    v2.join(','),
  );
  assert.ok(!v2.some((p) => /coverage|s111|s104/.test(p)), v2.join(','));
});

test('openapi: /s111 and /s104 are drafts with the agreed parameters and responses; open questions are listed', () => {
  const spec = pluginSpec();
  for (const p of ['/s111', '/s104']) {
    const op = spec.paths[p].get;
    assert.equal(op['x-status'], 'draft');
    assert.match(op.description, /not mounted/);
    const names = op.parameters.map((x: any) => x.name);
    for (const n of ['bbox', 'start', 'end', 'source', 'layout', 'res']) assert.ok(names.includes(n), `${p} ${n}`);
    assert.deepEqual(Object.keys(op.responses).sort(), ['200', '304', '400', '413', '501', '503']);
    assert.ok(op.responses['200'].content['application/x-hdf5']);
    assert.ok(op.responses['200'].headers.ETag);
    assert.ok(op.responses['503'].headers['Retry-After']);
    assert.equal(op['x-open-questions'].length, 4);
  }
  assert.ok(spec.paths['/s111'].get.parameters.some((x: any) => x.name === 'step'));
  assert.deepEqual(spec.paths['/s104'].get.parameters.find((x: any) => x.name === 'layout').schema.enum, ['grid']);
  const cov = spec.paths['/coverage'].get;
  assert.deepEqual(Object.keys(cov.responses).sort(), ['200', '400', '503'], 'no 304 on /coverage');
  assert.equal(cov['x-status'], 'implemented');
  assert.match(cov.description, /router-data#29/);
  for (const d of ['msl', 'lat', 'mllw', 'model_native', 'chs_cd', 'igld85', 'lwd', 'raw', 'model_mdt', 'tide_model_grid'])
    assert.match(cov.description, new RegExp(d));
  // Budget error body matches S100Suggestion's keys.
  assert.deepEqual(Object.keys(spec.components.schemas.BudgetError.properties.suggestion.properties).sort(), ['end', 'stepMs', 'stride']);
});

test('openapi: the /coverage response schema accepts the real answers (and rejects a broken one)', async () => {
  const spec = pluginSpec();
  const schema = { $ref: '#/components/schemas/CoverageResponse' };
  const versions = new Map<string, DatasetVersion>([
    ['A', { cycle: '2026-01-10T00:00:00Z', downloadedAt: '2026-01-10T05:30:00Z', sha256: 'abc' }],
  ]);
  const state = stateOf({
    grib: { 'a.grb2': A([0, 1, 4]), 'd.grb2': atDepth(A(), 10), 'x.grb2': series(10, 178, 1, 5, [0, 1]) },
    utcef: { 'u.utcef': [['S1', 53.0, 5.0]] },
    legacy: true,
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'D', type: 'grib2', files: ['d.grb2'] },
      { id: 'X', type: 'grib2', files: ['x.grb2'] },
      { id: 'UA', type: 'utcef', files: ['u.utcef'] },
    ],
    extra: { datasetVersions: () => versions },
  });
  const answers: unknown[] = [];
  for (const [b, q] of [
    [W, undefined],
    ['177,10,-177,14', undefined],
    ['-180,-90,180,90', undefined],
    [W, 'waterLevel'],
    ['100,-10,101,-9', undefined],
  ] as const)
    answers.push(await cover(state, b, q));
  answers.push(
    buildCoverage(state, box(W), {
      waterLevelSources: [
        wl('w1', 'msl', 'official_grid'),
        wl('w2', null, null),
        wl('w3', 'model_native', 'raw'),
        wl('w4', 'lat', 'tide_model_grid'),
      ],
    }),
  );
  // Through JSON, as on the wire.
  for (const a of answers) assert.deepEqual(validate(spec, schema, JSON.parse(JSON.stringify(a))), []);
  const real = JSON.parse(JSON.stringify(answers[0])) as any;
  assert.ok(real.sources.length >= 3 && real.files.length >= 3);
  // The walker does catch drift.
  assert.ok(validate(spec, schema, { ...real, etag: 5 }).length > 0);
  assert.ok(validate(spec, schema, { ...real, extra: 1 }).some((e) => /undeclared/.test(e)));
  const broken = structuredClone(real);
  broken.files[0].product = 'S-999';
  assert.ok(validate(spec, schema, broken).length > 0);
  const noDepth = structuredClone(real);
  delete noDepth.files[0].depth;
  assert.ok(validate(spec, schema, noDepth).length > 0);
  const badSource = structuredClone(real);
  badSource.sources[0].dataCodingFormat = 3;
  assert.ok(validate(spec, schema, badSource).length > 0);
  // The error bodies.
  const err = await httpCoverage(state)({ bbox: 'x' });
  assert.deepEqual(validate(spec, { $ref: '#/components/schemas/Error' }, err.body), []);
});
