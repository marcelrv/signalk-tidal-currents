// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /coverage` and the in-process `tidalCurrentsS100.coverage` (src/s100Coverage.ts, the stub in
 * src/api.ts, src/currentsS100Api.ts) and the S-100 OpenAPI draft in src/index.ts.
 * Synthetic fixtures only.
 */

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import fsCjs from 'node:fs';
import * as module from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ApiState, DatasetVersion, handleCoverage, registerS100Routes, stationReachKm } from '../dist/api.js';
import { BboxWrap, createResolveCtxForBox, parseBboxWrap } from '../dist/bbox.js';
import { CurrentsApiError, createCurrentsApi } from '../dist/currentsApi.js';
import { CoverageDto, CoverageSourceDto, createS100Api } from '../dist/currentsS100Api.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { findHarmonicFiles, loadHarmonicsDir } from '../dist/harmonics.js';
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
import { S100RequestError, sampleS111Grid } from '../dist/s100Sample.js';
import { selectExplicitSource } from '../dist/s100Source.js';
import { S100SampleCounters } from '../dist/s100Sample.js';
import { S100StationCounters, sampleS111Stations } from '../dist/s100SampleStations.js';
import { LEGACY_HARMONIC_ID, legacyHarmonicLabel } from '../dist/s100Types.js';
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
function httpCoverage(state: ApiState, isRunning?: () => boolean) {
  const routes = new Map<string, (req: any, res: any) => void>();
  registerS100Routes({ get: (p, h) => routes.set(p, h) }, state, isRunning);
  assert.deepEqual([...routes.keys()], ['/coverage', '/s111', '/s104']);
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

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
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

test('coverage: extent rounding is outward, so a positive-width arc never collapses at the antimeridian', () => {
  // 8e-7 degrees apart across +-180: rounding each to the nearest 1e-6 would give west 180, east -180 (the same meridian, empty).
  const tiny = unionArcs([
    { start: 179.9999996, width: 0 },
    { start: -179.9999996, width: 0 },
  ]);
  assert.deepEqual(tiny, { west: 179.999999, east: -179.999999 });
  assert.ok(tiny!.west > tiny!.east, 'still a crossing arc with positive width');
  // Away from the antimeridian: west down, east up; exact 6-decimal values are unchanged.
  assert.deepEqual(
    unionArcs([
      { start: 10.0000004, width: 0 },
      { start: 10.0000014, width: 0 },
    ]),
    { west: 10, east: 10.000002 },
  );
  assert.deepEqual(unionArcs([{ start: 4.35, width: 0.7 }]), { west: 4.35, east: 5.05 });
  // A near-global arc: rounding outward in the unwrapped frame reaches 360, so it is the full extent (not a collapsed 10..10.000001).
  assert.deepEqual(unionArcs([{ start: 10.0000006, width: 359.9999996 }]), { west: -180, east: 180 });
  // A normal crossing arc is unchanged.
  assert.deepEqual(unionArcs([{ start: 170, width: 20 }]), { west: 170, east: -170 });
  // A positive-width arc narrower than the 1e-9 decimal tolerance still gets a positive width and covers the arc.
  const narrow = unionArcs([{ start: 10, width: 5e-11 }])!;
  assert.ok(narrow.east > narrow.west && narrow.west <= 10 && narrow.east >= 10 + 5e-11);
  // Only float noise is forgiven: a real 5e-11 degree offset rounds strictly outward, 0.1 + 0.2 still snaps to 0.3.
  assert.deepEqual(unionArcs([{ start: 4.00000000005, width: 0 }]), { west: 4, east: 4.000001 });
  assert.deepEqual(unionArcs([{ start: 0.1 + 0.2, width: 0 }]), { west: 0.3, east: 0.3 });
  // Edges stay exactly on the 1e-6 grid after normalising (no float noise re-added), in every frame.
  assert.deepEqual(unionArcs([{ start: -10.05, width: 20 }]), { west: -10.05, east: 9.95 });
  assert.deepEqual(unionArcs([{ start: -0.1, width: 0.3 }]), { west: -0.1, east: 0.2 });
  assert.deepEqual(unionArcs([{ start: 10.05, width: 349.9 }]), { west: 10.05, east: -0.05 });
  assert.deepEqual(unionArcs([{ start: -180, width: 359.9 }]), { west: -180, east: 179.9 });
  const narrowNeg = unionArcs([{ start: -10, width: 5e-11 }])!;
  assert.equal(narrowNeg.west, -10);
  assert.equal(narrowNeg.east, -9.999999);
  // One absolute tolerance: a 5e-11 offset is pushed outward for either sign and in every frame.
  assert.deepEqual(unionArcs([{ start: -4.00000000005, width: 0 }]), { west: -4.000001, east: -4 });
  assert.deepEqual(unionArcs([{ start: 150.00000000005, width: 0 }]), { west: 150, east: 150.000001 });
  assert.deepEqual(unionArcs([{ start: 4.00000000005, width: 0 }]), { west: 4, east: 4.000001 });
  // Cancellation noise near zero snaps to the grid.
  assert.deepEqual(unionArcs([{ start: -10.2 + 102 * 0.1, width: 0 }]), { west: 0, east: 0 });
  assert.deepEqual(unionArcs([{ start: 539.95, width: 0 }]), { west: 179.95, east: 179.95 });
  // An exact point stays a point.
  assert.deepEqual(unionArcs([{ start: 10, width: 0 }]), { west: 10, east: 10 });
  // One longitude (one station, or several on the same meridian) keeps its single value, 180 on the antimeridian.
  assert.deepEqual(unionArcs([{ start: -180, width: 0 }]), { west: 180, east: 180 });
});

test('coverage: extents never shrink: a point and a grid edge stay inside their reported extent', async () => {
  const u = sourceOf(await cover(stateOf({ utcef: { 'u.utcef': [['P', 53.0000004, 5.0000004]] } }), '4,52,6,54'), 'utcef:u.utcef');
  assert.ok(u.extent.west <= 5.0000004 && u.extent.east >= 5.0000004, JSON.stringify(u.extent));
  assert.ok(u.extent.south <= 53.0000004 && u.extent.north >= 53.0000004, JSON.stringify(u.extent));
  const g = sourceOf(await cover(stateOf({ grib: { 'a.grb2': series(52.999999, 4.9, 0.1, 7, [0]) }, stack: stackOf('a') }), W), 'A');
  // (GRIB stores la1 in whole microdegrees, so the encoder cannot carry 52.9999996 itself.)
  assert.ok(g.extent.south <= 52.999999, JSON.stringify(g.extent));
  assert.deepEqual(unionArcs([{ start: 5.0000004, width: 0 }]), { west: 5, east: 5.000001 });
  assert.deepEqual(unionArcs([{ start: -180, width: 0 }]), { west: 180, east: 180 });
});

test('coverage: lat extent rounds a real 5e-11 offset outward, float noise not', async () => {
  const at = async (lat: number) =>
    sourceOf(await cover(stateOf({ utcef: { 'u.utcef': [['P', lat, 5]] } }), '4,-1,6,60'), 'utcef:u.utcef').extent;
  const hi = await at(4.00000000005);
  assert.equal(hi.south, 4);
  assert.equal(hi.north, 4.000001, 'north rounds up past the 5e-11 offset');
  const noisy = await at(0.1 + 0.2);
  assert.deepEqual([noisy.south, noisy.north], [0.3, 0.3]);
});

test('coverage: unionArcs picks the smallest arc, whatever the frame', () => {
  assert.equal(unionArcs([]), null, 'no arcs: nothing to span, not the whole world');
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
    ['A', { cycle: '2026-01-10T00:00:00Z', downloadedAt: '2026-01-10T05:30:00Z', sha256: SHA_A }],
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
  assert.deepEqual(a.version, { cycle: '2026-01-10T00:00:00Z', downloadedAt: '2026-01-10T05:30:00Z', sha256: SHA_A });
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

test('coverage: depth - surface is null, a subsurface level is heightOrDepth below datum 3, mixed depths are listed once per depth', async () => {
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
  // MIX: hours 0-1 at 20 m, hours 2-3 at 5 m: one entry per depth (shallowest first), each with its own times and
  // filed under its own depth; rank is the position in sources[].
  const mix = c.sources.filter((x) => x.id === 'MIX');
  assert.deepEqual(
    mix.map((x) => x.depth),
    [
      { kind: 'heightOrDepth', depth: 5, verticalDatum: 3 },
      { kind: 'heightOrDepth', depth: 20, verticalDatum: 3 },
    ],
  );
  assert.deepEqual(
    mix.map((x) => [x.time.start, x.time.end, x.time.count, x.time.steps]),
    [
      [new Date(T0 + 2 * HOUR).toISOString(), new Date(T0 + 3 * HOUR).toISOString(), 2, ['PT1H']],
      [new Date(T0).toISOString(), new Date(T0 + HOUR).toISOString(), 2, ['PT1H']],
    ],
  );
  assert.deepEqual(
    c.sources.map((x) => x.rank),
    [0, 1, 2, 3],
  );
  assert.notEqual(mix[0].etag, mix[1].etag);
  assert.equal(mix[0].nodesInBox, sourceOf(c, 'A').nodesInBox);
  const depthOf = (id: string, m: number) => c.files.find((f) => f.product === 'S-111' && f.depth?.depth === m && f.sources.includes(id));
  assert.ok(depthOf('MIX', 5) && depthOf('MIX', 20) && depthOf('D10', 10));
  assert.equal(c.files.filter((f) => f.sources.includes('MIX')).length, 2, 'filed once per depth, never under a single one');
  // The sampler refuses a window that mixes depths without `depth`; with it, every per-depth entry samples over its own window.
  const shallow = await sampleS111Grid(state, { box: box(W), start: T0 + 2 * HOUR, end: T0 + 3 * HOUR, source: 'MIX' });
  assert.deepEqual(shallow.depth, { kind: 'heightOrDepth', depth: 5, verticalDatum: 3 });
  const deep = await sampleS111Grid(state, { box: box(W), start: T0, end: T0 + HOUR, source: 'MIX' });
  assert.deepEqual(deep.depth, { kind: 'heightOrDepth', depth: 20, verticalDatum: 3 });
  await assert.rejects(sampleS111Grid(state, { box: box(W), start: T0, end: T0 + 3 * HOUR, source: 'MIX' }), /mix current depths.*depth=/);
  for (const e of c.sources.filter((x) => x.depth)) {
    const out = await sampleS111Grid(state, {
      box: box(W),
      start: Date.parse(e.time.start!),
      end: Date.parse(e.time.end!),
      source: e.id,
      depth: (e.depth as { depth: number }).depth,
    });
    assert.deepEqual(out.depth, e.depth, `${e.id} at its depth`);
    assert.equal(out.instances[0].times.length, e.time.count);
  }
  // Even over a window spanning both depths, `depth` picks one.
  const only = await sampleS111Grid(state, { box: box(W), start: T0, end: T0 + 3 * HOUR, source: 'MIX', depth: 5 });
  assert.deepEqual(only.depth, { kind: 'heightOrDepth', depth: 5, verticalDatum: 3 });
});

test('coverage: UTCEF stations - layout, extent, stations in the box, default step; a dataset reaching a box with none inside is not listed', async () => {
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
  // Close to a station but with none inside: the dataset reaches the box (station reach) yet has nothing in it: not listed, in no file.
  const near = await cover(state, '5.001,53.001,5.002,53.002');
  assert.deepEqual([near.sources, near.files], [[], []]);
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
  for (const d of ['chs_cd', 'igld85']) {
    const r = waterLevelEligibility(d, 'official_grid');
    assert.equal(r.s104Eligible, false, d);
    assert.equal(r.s100VerticalDatum, null);
    assert.match(r.notEligibleReason!, /router-data#29/);
  }
  // LWD has no code and is never relabelled: not a "not yet".
  const lwd = waterLevelEligibility('lwd', 'official_grid');
  assert.equal(lwd.s104Eligible, false);
  assert.equal(lwd.s100VerticalDatum, null);
  assert.match(lwd.notEligibleReason!, /not served as another datum/);
  const odd = waterLevelEligibility('mean_tide_level', 'official_grid');
  assert.equal(odd.s104Eligible, false);
  assert.match(odd.notEligibleReason!, /unknown vertical datum 'mean_tide_level'/);
  assert.equal(waterLevelEligibility('msl', 'made_up').s104Eligible, false);
  // The vocabulary is exactly router-data#45's.
  assert.deepEqual(Object.keys(WATER_LEVEL_DATUMS).sort(), ['bscd2000', 'chs_cd', 'igld85', 'lat', 'lwd', 'mllw', 'model_native', 'msl']);
  assert.deepEqual([...WATER_LEVEL_DATUM_METHODS].sort(), [
    'gauge_offsets',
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

test('coverage: a water-level source ETag does not depend on the box (nodesInBox), the top-level one does', () => {
  const state = stateOf({ grib: { 'a.grb2': A() }, stack: stackOf('a') });
  const one = buildCoverage(state, box(W), {
    quantity: 'waterLevel',
    waterLevelSources: [{ ...wl('wl', 'msl', 'official_grid'), nodesInBox: 49 }],
  });
  const two = buildCoverage(state, box('4.5,52.5,5.2,53.2'), {
    quantity: 'waterLevel',
    waterLevelSources: [{ ...wl('wl', 'msl', 'official_grid'), nodesInBox: 16 }],
  });
  assert.equal(one.sources[0].etag, two.sources[0].etag);
  assert.notEqual(one.etag, two.etag);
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
  assert.deepEqual(ids(onlyLevel), ['wl-msl', 'wl-lat', 'wl-msl2', 'wl-native', 'wl-none']);
  assert.deepEqual(
    onlyLevel.sources.map((x) => x.rank),
    [0, 1, 2, 3, 4],
  );
  assert.ok(onlyLevel.files.every((f) => f.product === 'S-104'));
  assert.deepEqual(
    onlyLevel.files.map((f) => [f.verticalDatum, f.sources]),
    [
      [3, ['wl-msl', 'wl-msl2']],
      [23, ['wl-lat']],
    ],
  );
  // Ineligible entries stay listed in sources but are in no file.
  const filed = onlyLevel.files.flatMap((f) => f.sources);
  assert.ok(!filed.includes('wl-native') && !filed.includes('wl-none'));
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
  versions.set('A', { sha256: SHA_A });
  const v1 = await cover(state, W);
  assert.notEqual(v1.etag, grown.etag);
  versions.set('A', { sha256: SHA_B });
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

test('plugin: /coverage follows a priority change, a new file (data-changed path) and a delete at once (no 5 s window)', async () => {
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
    const afterTypeOrder = await get();
    assert.notEqual(afterTypeOrder.etag, pre.etag, 'the source-type order');
    // A new file lands (a download finishing): nothing re-stats for 60 s on its own, the data-changed hook (here via the
    // manager's idempotent delete of a file that is not there) reloads and re-ranks at once.
    fs.copyFileSync(path.join(g, 'a.grb2'), path.join(dataDir, 'c.grb2'));
    assert.equal((await call('DELETE /datasets/:id', { params: { id: 'orphan:grib:missing.grb2' } })).code, 200);
    const grown = await get();
    assert.deepEqual(ids(grown).sort(), ['orphan:grib:a.grb2', 'orphan:grib:b.grb2', 'orphan:grib:c.grb2']);
    assert.notEqual(grown.etag, afterTypeOrder.etag, 'a file added');
    assert.equal((await call('DELETE /datasets/:id', { params: { id: 'orphan:grib:c.grb2' } })).code, 200);
    assert.deepEqual(ids(await get()).sort(), ['orphan:grib:a.grb2', 'orphan:grib:b.grb2']);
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

test('tidalCurrentsS100.coverage and GET /coverage answer with the same JSON; the handle rejects like the route', async () => {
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
  const api = createS100Api(state, () => running);
  assert.equal(typeof api.coverage, 'function');
  assert.equal(api.apiVersion, 1);
  assert.equal(api.providerId, 'signalk-tidal-currents');
  assert.ok(Object.isFrozen(api));
  assert.equal(typeof api.s111, 'function');
  assert.equal(typeof api.s104, 'function');
  assert.equal(typeof api.onChange, 'function'); // subproject 7
  // currentsApi is back to the pre-S-100 surface.
  const legacy = createCurrentsApi(state, () => running) as unknown as Record<string, unknown>;
  for (const k of ['getCoverage', 'getS111', 'getS104', 'onChange']) assert.equal(legacy[k], undefined, k);
  const http = httpCoverage(state, () => running);
  for (const [b, q] of [
    ['4.5,52.5,6,54', undefined],
    ['177,10,-177,14', undefined],
    ['4.5,52.5,6,54', 'current'],
    ['-180,-90,180,90', 'waterLevel'],
    ['20,20,21,21', undefined],
  ] as const) {
    const [w, s, e, n] = b.split(',').map(Number);
    const viaHandle = await api.coverage({ west: w, south: s, east: e, north: n }, q ? { quantity: q } : undefined);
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
  const bad = await rejection(api.coverage({ west: 5, south: 53, east: 5, north: 54 }));
  const badHttp = await http({ bbox: '5,53,5,54' });
  assert.equal(bad.status, 400);
  assert.deepEqual([bad.status, bad.body], [badHttp.code, badHttp.body]);
  const badQ = await rejection(api.coverage({ west: 4, south: 52, east: 6, north: 54 }, { quantity: 'foo' as never }));
  const badQHttp = await http({ bbox: '4,52,6,54', quantity: 'foo' });
  assert.deepEqual([badQ.status, badQ.body], [badQHttp.code, badQHttp.body]);
  const nan = await rejection(api.coverage({ west: NaN, south: 0, east: 1, north: 1 }));
  assert.equal(nan.status, 400);
  const noData = createS100Api({ data: null, error: 'no data here' }, () => true);
  const nd = await rejection(noData.coverage!({ west: 4, south: 52, east: 6, north: 54 }));
  assert.equal(nd.status, 503);
  assert.deepEqual(nd.body, { error: 'no current data loaded' }, 'a fixed public message, not the startup error');
  running = false;
  const stopped = await rejection(api.coverage({ west: 4, south: 52, east: 6, north: 54 }));
  const stoppedHttp = await http({ bbox: '4,52,6,54' });
  assert.equal(stopped.status, 503);
  assert.deepEqual([stopped.status, stopped.body], [stoppedHttp.code, stoppedHttp.body], 'stopped: same 503 body on both');
  assert.deepEqual(stoppedHttp.body, { error: 'signalk-tidal-currents is not running' });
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
  assert.deepEqual(r.body, { error: 'no current data loaded' }, 'a fixed public message, not state.error');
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

/** Specifiers that are S-100 code or its dependencies: s100*.js / bbox modules, `s100/...` paths, @dirkwa/s-100 and h5wasm. */
const S100_SPECIFIER =
  /(^|\/)(s100[A-Za-z0-9]*|bbox|heightGrid|harmonicLevel|waterLevelStore|gribwaterlevel)(\.js)?$|(^|\/)s100\/|^@dirkwa\/s-100(\/|$)|^h5wasm(\/|$)/;

/** [start, end) offsets of the brace-delimited body of `function <name>(` in `code`, or undefined. */
function functionBodyRange(code: string, name: string): [number, number] | undefined {
  const at = code.search(new RegExp(`\\bfunction\\s+${name}\\s*\\(`));
  if (at < 0) return undefined;
  const open = code.indexOf('{', code.indexOf(')', at));
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return [open, i + 1];
  }
  return undefined;
}

test('zero cost (static): index.ts, api.ts, currentsApi.ts and currentsS100Api.ts have no non-type import of S-100 code', () => {
  const offenders: string[] = [];
  for (const file of ['index.ts', 'api.ts', 'currentsApi.ts', 'currentsS100Api.ts']) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8');
    // Strip comments so prose cannot hide or fake an import.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const stmts = code.match(/^\s*(?:import|export)\b[^;]*?from\s*['"][^'"]+['"]|^\s*import\s*['"][^'"]+['"]/gm) ?? [];
    const valueSpecs: string[] = [];
    for (const s of stmts) {
      const spec = /['"]([^'"]+)['"]/.exec(s)![1];
      if (/^\s*(?:import|export)\s+type\b/.test(s)) continue;
      valueSpecs.push(spec);
      if (S100_SPECIFIER.test(spec)) offenders.push(`${file}: ${s.trim().replace(/\s+/g, ' ')}`);
    }
    // The handle file is deliberately not named s100*, so the name pattern cannot protect it: allow-list its value imports.
    if (file === 'currentsS100Api.ts')
      assert.deepEqual([...valueSpecs].sort(), ['./api.js', './changeEvents.js', './currentsApi.js'], 'currentsS100Api.ts value imports');
    // A dynamic import of S-100 code or its dependencies is allowed in api.ts only, and only the /coverage and /s111 stubs.
    const dynMatches = [...code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)];
    const dyn = dynMatches.map((m) => m[1]);
    // The exemption covers the body of the /coverage request handler (handleCoverage) only, not the rest of api.ts.
    const handler = file === 'api.ts' ? functionBodyRange(code, 'handleCoverage') : undefined;
    const s111Handlers = file === 'api.ts' ? ['handleS111', 's111InProcess'].map((n) => functionBodyRange(code, n)) : [];
    const s104Handlers = file === 'api.ts' ? ['handleS104', 's104InProcess'].map((n) => functionBodyRange(code, n)) : [];
    const levelsHandlers = file === 'api.ts' ? [functionBodyRange(code, 's104LevelsInProcess')] : [];
    if (file === 'api.ts')
      assert.ok(
        handler && s111Handlers.every(Boolean) && s104Handlers.every(Boolean) && levelsHandlers.every(Boolean),
        'api.ts has the handleCoverage, handleS111, s111InProcess, handleS104, s104InProcess and s104LevelsInProcess functions',
      );
    for (const m of dynMatches) {
      const spec = m[1];
      if (!S100_SPECIFIER.test(spec)) continue;
      if (handler && spec === './s100Coverage.js' && m.index! >= handler[0] && m.index! < handler[1]) continue;
      if (spec === './s100S111Route.js' && s111Handlers.some((h) => h && m.index! >= h[0] && m.index! < h[1])) continue;
      if (spec === './s100S104Levels.js' && levelsHandlers.some((h) => h && m.index! >= h[0] && m.index! < h[1])) continue;
      if (spec === './s100S104Route.js' && s104Handlers.some((h) => h && m.index! >= h[0] && m.index! < h[1])) continue;
      offenders.push(`${file}: dynamic import of ${spec}`);
    }
    if (file === 'currentsS100Api.ts') assert.deepEqual(dyn, [], 'currentsS100Api.ts has no dynamic import');
  }
  assert.deepEqual(offenders, []);
  assert.match(fs.readFileSync(path.join(SRC, 'api.ts'), 'utf8'), /await import\('\.\/s100Coverage\.js'\)/);
  assert.match(fs.readFileSync(path.join(SRC, 'api.ts'), 'utf8'), /await import\('\.\/s100S111Route\.js'\)/);
  assert.match(fs.readFileSync(path.join(SRC, 'api.ts'), 'utf8'), /await import\('\.\/s100S104Route\.js'\)/);
  assert.match(fs.readFileSync(path.join(SRC, 'api.ts'), 'utf8'), /await import\('\.\/s100S104Levels\.js'\)/);
  // The levels module is a point query on the loaded data: it never imports the writer, queue, pool, generation or HTTP streaming code.
  const levels = fs.readFileSync(path.join(SRC, 's100S104Levels.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.deepEqual(
    [...levels.matchAll(/from\s*['"]([^'"]+)['"]/g)]
      .map((m) => m[1])
      .filter((spec) => /s100(Writer|Queue|Pool|Generation|Http|S104Route)/.test(spec)),
    [],
    's100S104Levels.ts imports no writer, queue, pool, generation, http or route module',
  );
});

test(
  'zero cost (runtime): no S-100 module is loaded until /coverage, /s111 or /s104 (or the in-process call) is called',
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
const emitted = {};
const { pluginConstructor } = await import(process.env.INDEX_URL);
mark('imported');
const plugin = pluginConstructor({ setPluginStatus() {}, setPluginError() {}, handleMessage() {}, emitPropertyValue(n, v) { emitted[n] = v; } });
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
const h = await emitted.tidalCurrentsS100.coverage({ west: 4.5, south: 52.5, east: 6, north: 54 });
mark('handle ' + (JSON.stringify(h) === JSON.stringify(r.body)));
// NOTE: this proves the LOADING boundary (a request that fails its parse check still imports the route module and
// its static imports), not the full generation path; the route tests cover that.
mark('s111 begin');
// A request that fails its parameter check: it still loads the route module (and the writer behind it), but writes nothing.
const s = await call('GET /s111', { start: 'x' });
mark('s111 http ' + s.code);
let inproc = 'none';
try { await emitted.tidalCurrentsS100.s111({ west: 4.5, south: 52.5, east: 6, north: 54 }, { start: 'x' }); } catch (e) { inproc = e.name + ' ' + e.status; }
mark('s111 handle ' + inproc);
mark('s104 begin');
const s4 = await call('GET /s104', { layout: 'stations' });
mark('s104 http ' + s4.code);
let inproc4 = 'none';
try { await emitted.tidalCurrentsS100.s104({ west: 4.5, south: 52.5, east: 6, north: 54 }, { res: 0 }); } catch (e) { inproc4 = e.name + ' ' + e.status; }
mark('s104 handle ' + inproc4);
mark('levels begin');
let inproc5 = 'none';
try { await emitted.tidalCurrentsS100.s104Levels([], 'x', 'y'); } catch (e) { inproc5 = e.name + ' ' + e.status; }
mark('levels handle ' + inproc5);
const lv = await emitted.tidalCurrentsS100.s104Levels([[5.2, 53.2]], '2026-01-10T00:00:00Z', '2026-01-10T02:00:00Z');
mark('levels none ' + lv.sources.length + ' ' + lv.points[0].source);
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
    const loads = (from: number, to: number) =>
      lines
        .slice(from, to)
        .filter((l) => l.startsWith('LOAD '))
        .map((l) => l.slice(5));
    // The plugin's own modules (dist/*.js, whatever the checkout path is).
    const own = (u: string) => /\/dist\/[^/]+\.js$/.test(u);
    const s100 = (u: string) => /\/(s100[A-Za-z0-9]*|bbox|heightGrid|harmonicLevel|waterLevelStore|gribwaterlevel)\.js$/.test(u);
    // Robust option: a pattern, not a fixed list of core modules (a new core module must not need a test edit), but the
    // pattern covers every S-100 module and the handle file is checked by name below.
    assert.deepEqual(loads(0, served).filter(own).filter(s100), [], 'S-100 code was loaded before /coverage was called');
    assert.ok(
      lines.slice(0, served).some((l) => /\/dist\/index\.js$/.test(l)),
      'the hook sees the plugin modules',
    );
    const covered = at('covered');
    assert.equal(lines[covered], 'MARK covered 200 1');
    const after = loads(served, covered).filter(own).filter(s100);
    assert.ok(
      after.some((u) => /\/s100Coverage\.js$/.test(u)),
      'the first /coverage loads s100Coverage.js',
    );
    // The writer (and its child-process entry) and the optional S-100 package never load for /coverage: only /s111 loads the writer.
    const everything = loads(0, lines.length);
    const s111Begin = at('s111 begin');
    assert.ok(s111Begin > covered, lines.join('\n'));
    assert.ok(fs.existsSync(path.join(HERE, '..', 'dist', 's100Writer.js')), 'dist/s100Writer.js is the writer module name');
    assert.ok(fs.existsSync(path.join(HERE, '..', 'dist', 's100S111Route.js')), 'dist/s100S111Route.js is the route module name');
    assert.deepEqual(
      loads(0, s111Begin).filter((u) =>
        /\/dist\/(s100Writer(Child)?|s100S111Route|s100S111|s100S104Route|s100S104|s100SampleLevel|s100Generation|s100Http|s100Queue|s100Pool)\.js$/.test(
          u,
        ),
      ),
      [],
      'no writer, queue, pool, generation, route or sampler module for start, /grid, /vector, /coverage or the in-process coverage',
    );
    assert.equal(lines[at('s111 http')], 'MARK s111 http 400');
    assert.equal(lines[at('s111 handle')], 'MARK s111 handle CurrentsApiError 400');
    const s111Loads = loads(s111Begin, at('s104 begin')).filter(own).filter(s100);
    for (const name of ['s100S111Route', 's100S111', 's100Writer', 's100Queue', 's100Pool', 's100Generation', 's100Http'])
      assert.ok(
        s111Loads.some((u) => u.endsWith(`/${name}.js`)),
        `the first /s111 loads ${name}.js`,
      );
    // /s111 never loads the water-level sampler or the /s104 modules; the first /s104 does, and shares the generation machinery.
    const s104Begin = at('s104 begin');
    assert.ok(s104Begin > s111Begin, lines.join('\n'));
    assert.equal(lines[at('s104 http')], 'MARK s104 http 400');
    assert.equal(lines[at('s104 handle')], 'MARK s104 handle CurrentsApiError 400');
    for (const name of ['s100S104Route', 's100S104', 's100SampleLevel'])
      assert.ok(fs.existsSync(path.join(HERE, '..', 'dist', `${name}.js`)), `dist/${name}.js is the module name`);
    assert.deepEqual(
      loads(s111Begin, s104Begin).filter((u) => /\/dist\/(s100S104Route|s100S104|s100SampleLevel)\.js$/.test(u)),
      [],
      '/s111 does not load the /s104 modules',
    );
    const s104Loads = loads(s104Begin, lines.length).filter(own).filter(s100);
    for (const name of ['s100S104Route', 's100S104', 's100SampleLevel'])
      assert.ok(
        s104Loads.some((u) => u.endsWith(`/${name}.js`)),
        `the first /s104 loads ${name}.js`,
      );
    // s104Levels loads its own module (zero cost until called), also with no water level loaded: all-null 200.
    const levelsBegin = at('levels begin');
    assert.ok(levelsBegin > s104Begin, lines.join('\n'));
    assert.equal(lines[at('levels handle')], 'MARK levels handle CurrentsApiError 400');
    assert.equal(lines[at('levels none')], 'MARK levels none 0 null');
    assert.ok(fs.existsSync(path.join(HERE, '..', 'dist', 's100S104Levels.js')), 'dist/s100S104Levels.js is the module name');
    assert.deepEqual(
      loads(0, levelsBegin).filter((u) => /\/s100S104Levels\.js$/.test(u)),
      [],
      'nothing loads the levels module before s104Levels() is called',
    );
    assert.ok(
      loads(levelsBegin, lines.length).some((u) => /\/s100S104Levels\.js$/.test(u)),
      'the first s104Levels() loads s100S104Levels.js',
    );
    assert.deepEqual(
      everything.filter((u) => /node_modules\/@dirkwa\/|h5wasm/.test(u)),
      [],
      '@dirkwa/s-100 and h5wasm never load in the plugin process (only the writer child imports them)',
    );
    // The handle module is part of the always-loaded core (named so the s100 pattern does not match it) and imports no S-100 code.
    assert.ok(
      lines.slice(0, served).some((l) => /\/currentsS100Api\.js$/.test(l)),
      'the tiny handle module loads at start',
    );
    assert.equal(lines[at('handle')], 'MARK handle true', 'the in-process coverage equals the HTTP answer');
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
  // The standalone document holds the drafts too; the plugin spec advertises only the mounted /coverage, as an independent copy.
  for (const r of refsOf(s100OpenApi)) resolveRef(s100OpenApi, r);
  assert.deepEqual(Object.keys(s100OpenApi.paths), ['/coverage', '/s100/events', '/s111', '/s104']);
  assert.ok(spec.paths['/coverage']);
  assert.ok(spec.paths['/s111'], '/s111 is mounted');
  assert.deepEqual(spec.paths['/s111'], (s100OpenApi.paths as any)['/s111']);
  assert.notEqual(spec.paths['/s111'], (s100OpenApi.paths as any)['/s111'], 'not shared by reference');
  assert.deepEqual(spec.paths['/s104'], (s100OpenApi.paths as any)['/s104'], '/s104 is mounted');
  assert.notEqual(spec.paths['/s104'], (s100OpenApi.paths as any)['/s104'], 'not shared by reference');
  assert.deepEqual(spec.paths['/coverage'], (s100OpenApi.paths as any)['/coverage']);
  assert.notEqual(spec.paths['/coverage'], (s100OpenApi.paths as any)['/coverage'], 'not shared by reference');
  assert.notEqual(spec.components.schemas.CoverageResponse, (s100OpenApi.components.schemas as any).CoverageResponse);
  assert.ok(spec.components.schemas.BudgetError && spec.components.schemas.QueueFullError, 'the /s111 error schemas are served');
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

function S100_TRANSPORT(d: any): string {
  return d['x-decisions'][0];
}

test('openapi: /s111 and /s104 are implemented; agreed parameters and responses', () => {
  const spec = pluginSpec();
  const draft = s100OpenApi as any;
  for (const p of ['/s111', '/s104']) {
    const op = draft.paths[p].get;
    const names = op.parameters.map((x: any) => x.name);
    for (const n of ['bbox', 'start', 'end', 'source', 'layout', 'res']) assert.ok(names.includes(n), `${p} ${n}`);
    assert.ok(op.responses['200'].content['application/x-hdf5']);
    assert.ok(op.responses['200'].headers.ETag);
    assert.ok(op.responses['503'].headers['Retry-After']);
    assert.equal(op['x-open-questions'], undefined, 'the questions are settled');
    assert.equal(op['x-decisions'].length, 4);
    assert.match(op.responses['200'].headers['Content-Disposition'].description, /DISTINCT/);
  }
  const s111 = draft.paths['/s111'].get;
  assert.equal(s111['x-status'], 'implemented');
  assert.doesNotMatch(s111.summary + s111.description, /DRAFT|not mounted/);
  assert.deepEqual(Object.keys(s111.responses).sort(), ['200', '304', '400', '404', '413', '500', '501', '503']);
  assert.match(s111.responses['200'].headers.ETag.description, /WEAK/);
  for (const h of ['ETag', 'Content-Disposition', 'Content-Type', 'Content-Length', 'Cache-Control'])
    assert.ok(s111.responses['200'].headers[h], h);
  assert.ok(draft.components.schemas.QueueFullError.properties.retryAfterSec);
  assert.ok(draft.components.schemas.BudgetError.properties.bound);
  const s104 = draft.paths['/s104'].get;
  assert.equal(s104['x-status'], 'implemented');
  assert.doesNotMatch(s104.summary + s104.description, /DRAFT|not mounted/);
  assert.deepEqual(Object.keys(s104.responses).sort(), ['200', '304', '400', '404', '413', '500', '501', '503']);
  assert.match(s104.responses['200'].headers.ETag.description, /WEAK/);
  for (const h of ['ETag', 'Content-Disposition', 'Content-Type', 'Content-Length', 'Cache-Control'])
    assert.ok(s104.responses['200'].headers[h], h);
  const vd = s104.parameters.find((x: any) => x.name === 'verticalDatum');
  assert.deepEqual([vd.schema.type, vd.schema.minimum, vd.required], ['integer', 0, false]);
  assert.match(vd.description, /explicit `source`/);
  assert.ok(!s104.parameters.some((x: any) => x.name === 'depth'), 's104 has no depth');
  assert.match(s104.parameters.find((x: any) => x.name === 'step').description, /astronomical/);
  assert.match(S100_TRANSPORT(draft), /s111\(\), s104\(\)/);
  assert.ok(draft.paths['/s111'].get.parameters.some((x: any) => x.name === 'step'));
  assert.deepEqual(draft.paths['/s104'].get.parameters.find((x: any) => x.name === 'layout').schema.enum, ['grid']);
  // Each route describes its own source ids.
  const srcDesc = (p: string): string => draft.paths[p].get.parameters.find((x: any) => x.name === 'source').description;
  assert.match(srcDesc('/s111'), /legacy:harmonic/);
  assert.doesNotMatch(srcDesc('/s104'), /legacy:harmonic|orphan:grib/);
  assert.match(srcDesc('/s104'), /s104Eligible/);
  assert.match(draft.paths['/s104'].get.responses['400'].description, /`depth` \(it belongs to \/s111\); `step` with a forecast/);
  assert.match(draft.paths['/s111'].get.responses['400'].description, /step/);
  const cov = spec.paths['/coverage'].get;
  assert.deepEqual(
    Object.keys(cov.responses).sort(),
    ['200', '304', '400', '500', '503'],
    '304 is documented as host-produced (If-None-Match)',
  );
  assert.equal(cov['x-status'], 'implemented');
  assert.match(cov.description, /router-data#29/);
  for (const d of ['msl', 'lat', 'mllw', 'model_native', 'chs_cd', 'igld85', 'lwd', 'raw', 'model_mdt', 'tide_model_grid'])
    assert.match(cov.description, new RegExp(d));
  // Budget error body matches S100Suggestion's keys.
  assert.deepEqual(Object.keys(draft.components.schemas.BudgetError.properties.suggestion.properties).sort(), ['end', 'res', 'step']);
});

test('openapi: the /coverage response schema accepts the real answers (and rejects a broken one)', async () => {
  const spec = pluginSpec();
  const schema = { $ref: '#/components/schemas/CoverageResponse' };
  const versions = new Map<string, DatasetVersion>([
    ['A', { cycle: '2026-01-10T00:00:00Z', downloadedAt: '2026-01-10T05:30:00Z', sha256: SHA_A }],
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

// ── 11. Review fixes: ETags, box membership, full metadata, ids, depths, errors ──

/** Moves the files of a flat fixture directory into `sub/` (the loaders read subdirectories: catalog files do). */
function intoSub(dir: string, name: string): void {
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.renameSync(path.join(dir, name), path.join(dir, 'sub', name));
}

test('coverage: a rewritten file moves the source ETag whenever the body moves, with a real re-stat interval', async () => {
  const dir = gribDirOf({ 'a.grb2': A([0, 1, 2]) });
  const file = path.join(dir, 'a.grb2');
  // A whole-second mtime every filesystem represents exactly, so restoring it round-trips.
  const fixed = new Date(Math.floor(T0 / 1000) * 1000);
  fs.utimesSync(file, fixed, fixed);
  const state: ApiState = {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(dir, 60_000),
    datasetRank: () => stackOf('a'),
  };
  const first = await cover(state, W);
  const stat = fs.statSync(file);
  // Same size, other valid times (and a changed mtime, which is what lets the loader see it).
  fs.writeFileSync(file, encodeGrib2File(A([0, 1, 5])));
  // The loader reloads only when size or mtime changed (it keys its file cache on them), so a restored mtime would
  // never reload: the rewrite gets the next whole second (exactly representable, no fractional-ms round-trip).
  const bumped = new Date(fixed.getTime() + 1000);
  fs.utimesSync(file, bumped, bumped);
  const after = fs.statSync(file);
  assert.equal(after.size, stat.size, 'the premise: same size');
  assert.equal(after.mtimeMs, bumped.getTime(), 'the premise: the mtime is exactly the one set');
  const lag = await cover(state, W);
  assert.equal(sourceOf(lag, 'A').time.end, sourceOf(first, 'A').time.end, 'the loaded data lags the file until the next re-stat');
  state.grib!.invalidate();
  const second = await cover(state, W);
  assert.equal(sourceOf(second, 'A').time.end, new Date(T0 + 5 * HOUR).toISOString(), 'the body follows the reload');
  assert.notEqual(sourceOf(second, 'A').etag, sourceOf(first, 'A').etag, 'body change => source ETag change');
  assert.notEqual(second.etag, first.etag);
  // Same disk stats (the mtime bump is already in `lag`): only the reload (the loaded time metadata) moves the ETags.
  assert.notEqual(sourceOf(second, 'A').etag, sourceOf(lag, 'A').etag, 'the reload alone moves the source ETag');
  assert.notEqual(second.etag, lag.etag, 'the reload alone moves the top-level ETag');
});

test('coverage: a dataset with nothing inside the box is neither listed nor filed (same 10 degree bucket, box off the grid)', async () => {
  const state = stateOf({ grib: { 'a.grb2': A() }, stack: stackOf('a') });
  const off = '8,56,9,57'; // the same 10 x 10 degree bucket as the grid at 4.9..5.5 / 52.9..53.5, no node inside
  const ctx = createResolveCtxForBox(state, stationReachKm(state), box(off));
  assert.ok(
    ctx.layers.some((l) => l.type === 'grib2'),
    'the premise: the resolver pre-filter still reaches the layer',
  );
  const c = await httpCoverage(state)({ bbox: off });
  assert.equal(c.code, 200);
  assert.deepEqual([c.body.sources, c.body.files], [[], []]);
  // So a /s111 for it would fail anyway: no sampled instance either.
  await assert.rejects(sampleS111Grid(state, { box: box(off), start: T0, end: T0 + HOUR }), S100RequestError);
  // An unstacked file: same.
  const bare = await httpCoverage(stateOf({ grib: { 'a.grb2': A() } }))({ bbox: off });
  assert.deepEqual([bare.body.sources, bare.body.files], [[], []]);
});

test('coverage: extent, times, resolution and depth describe the whole dataset, not the part near the box', async () => {
  const far = (hours: number[]) => series(40, 20, 0.5, 5, hours); // 20..22E, 40..42N
  const state = stateOf({
    grib: { 'near.grb2': A([0, 1, 2]), 'far.grb2': far([0, 1, 2, 3, 4]) },
    stack: [{ id: 'D', type: 'grib2', files: ['near.grb2', 'far.grb2'] }],
  });
  const c = await cover(state, W);
  assert.deepEqual(ids(c), ['D']);
  const d = sourceOf(c, 'D');
  assert.deepEqual(d.extent, { west: 4.9, south: 40, east: 22, north: 53.5 }, 'the union of both grids');
  assert.equal(d.time.count, 5, 'both grids times');
  assert.equal(d.time.end, new Date(T0 + 4 * HOUR).toISOString());
  assert.deepEqual(d.resolution, { dLon: 0.1, dLat: 0.1 }, 'the finest of the two');
  assert.equal(d.nodesInBox, 49, 'only the near grid has nodes in the box');
  // The same answer for a box over the far grid, apart from nodesInBox, and the same source ETag.
  const f = sourceOf(await cover(state, '19,39,23,43'), 'D');
  assert.deepEqual({ ...f, nodesInBox: 0, rank: 0 }, { ...d, nodesInBox: 0, rank: 0 });
  assert.equal(f.nodesInBox, 25);
});

test('coverage: every id /coverage returns is accepted as source= by its sampler, and merged instances carry the same ids', async () => {
  // No stack: the files are split back by file, with their dataset-relative path in the id.
  const gdir = gribDirOf({ 'a.grb2': A(), 'b.grb2': series(52.9, 5.05, 0.1, 7, [0, 1, 2]) });
  intoSub(gdir, 'b.grb2');
  const udir = writeUtcefDir({ 'u.utcef': [['U1', 53.0, 5.0]], 'v.utcef': [['V1', 53.4, 5.4]] });
  intoSub(udir, 'v.utcef');
  const state: ApiState = {
    data: legacyData,
    error: null,
    preferGrib: true,
    grib: createGribSource(gdir, 0),
    utcef: createUtcefSource(udir, 0),
  };
  const c = await cover(state, W);
  assert.deepEqual(
    new Set(ids(c)),
    new Set(['grib:a.grb2', 'grib:sub/b.grb2', 'utcef:u.utcef', 'utcef:sub/v.utcef', LEGACY_HARMONIC_ID]),
    'full dataset-relative paths, one legacy id',
  );
  assert.equal(LEGACY_HARMONIC_ID, 'legacy:harmonic');
  const gridIds = c.sources.filter((x) => x.layout === 'grid').map((x) => x.id);
  const stationIds = c.sources.filter((x) => x.layout === 'stations').map((x) => x.id);
  const win = { start: T0, end: T0 + HOUR };
  for (const id of gridIds) {
    const d = await sampleS111Grid(state, { box: box(W), ...win, source: id });
    assert.ok(d.instances.length > 0 && d.instances.every((i) => i.datasetId === id), id);
    const counters: S100SampleCounters = { claims: 0, layerProbes: 0, samples: 0, nodes: 0, values: 0, claimPasses: 0 };
    await sampleS111Grid(state, { box: box(W), start: T0, end: T0 + 2 * HOUR, source: id }, { counters });
    assert.equal(counters.nodes, sourceOf(c, id).nodesInBox, `${id}: nodesInBox equals the plan of its own file`);
  }
  for (const id of stationIds) {
    const d = await sampleS111Stations(state, { box: box(W), ...win, source: id });
    assert.deepEqual(
      d.instances.map((i) => i.datasetId),
      [id],
      id,
    );
  }
  // Merged: the instances are labelled with coverage ids.
  const mergedGrid = await sampleS111Grid(state, { box: box(W), start: T0, end: T0 + 2 * HOUR });
  assert.deepEqual(new Set(mergedGrid.instances.map((i) => i.datasetId)), new Set(gridIds));
  // (Stations first, else the GRIB grids shadow every station of the box.)
  const mergedStations = await sampleS111Stations({ ...state, sourcePriority: ['utcef', 'harmonic', 'grib2'] }, { box: box(W), ...win });
  for (const i of mergedStations.instances) assert.ok(stationIds.includes(i.datasetId), i.datasetId);
  assert.ok(mergedStations.instances.some((i) => i.datasetId === 'utcef:u.utcef'));
  // The wrong layout and unknown ids are refused, naming the id.
  await assert.rejects(sampleS111Grid(state, { box: box(W), ...win, source: 'utcef:u.utcef' }), /not a GRIB dataset/);
  await assert.rejects(sampleS111Grid(state, { box: box(W), ...win, source: LEGACY_HARMONIC_ID }), /not a GRIB dataset/);
  await assert.rejects(sampleS111Grid(state, { box: box(W), ...win, source: 'grib:nope.grb2' }), /unknown source/);
  await assert.rejects(sampleS111Grid(state, { box: box(W), ...win, source: 'grib:b.grb2' }), /unknown source/, 'basename is not an id');
  await assert.rejects(sampleS111Stations(state, { box: box(W), ...win, source: 'grib:a.grb2' }), /GRIB dataset/);
  await assert.rejects(sampleS111Stations(state, { box: box(W), ...win, source: 'utcef:nope.utcef' }), /unknown source/);
  await assert.rejects(
    sampleS111Stations(state, { box: box(W), ...win, source: 'legacy:harmonics' }),
    /unknown source/,
    'the old spelling is gone',
  );
  // With a stack that has a harmonic entry the legacy source is that entry's id (the one /coverage lists) and nothing else.
  const stacked = stateOf({ legacy: true, stack: [{ id: 'H', type: 'harmonic', files: [] }] });
  const d = await sampleS111Stations(stacked, { box: box('5,53,5.5,53.5'), ...win, source: 'H' });
  assert.deepEqual(
    d.instances.map((i) => i.datasetId),
    ['H'],
  );
  await assert.rejects(
    sampleS111Stations(stacked, { box: box('5,53,5.5,53.5'), ...win, source: LEGACY_HARMONIC_ID }),
    /unknown source/,
    'legacy:harmonic is not listed when a non-reserved harmonic entry names the stations',
  );
  // A later harmonic entry never names them, so it is not accepted either.
  const two = stateOf({
    legacy: true,
    stack: [
      { id: 'H1', type: 'harmonic', files: [] },
      { id: 'H2', type: 'harmonic', files: [] },
    ],
  });
  await assert.rejects(
    sampleS111Stations(two, { box: box('5,53,5.5,53.5'), ...win, source: 'H2' }),
    /unknown source/,
    'only the first harmonic entry is listed',
  );
  const mergedLegacy = await sampleS111Stations(stateOf({ legacy: true }), { box: box('5,53,5.5,53.5'), ...win });
  assert.deepEqual(
    mergedLegacy.instances.map((i) => i.datasetId),
    [LEGACY_HARMONIC_ID],
    'the one spelling, merged too',
  );
});

test('coverage: nodesInBox equals the sampler for a multi-geometry dataset and for the datasets split out of a fallback layer', async () => {
  const multi = stateOf({
    grib: { 'm1.grb2': A(), 'm2.grb2': series(52.9, 5.05, 0.1, 7, [0, 1, 2]), 'm3.grb2': series(10, 178, 1, 5, [0, 1]) },
    stack: [{ id: 'M', type: 'grib2', files: ['m1.grb2', 'm2.grb2', 'm3.grb2'] }],
  });
  for (const b of [W, '5,53,5.3,53.2', '4.95,52.95,5.05,53.05', '177,10,-177,14', '4,10,6,54']) {
    const counters: S100SampleCounters = { claims: 0, layerProbes: 0, samples: 0, nodes: 0, values: 0, claimPasses: 0 };
    const c = await cover(multi, b);
    let planned = 0;
    try {
      await sampleS111Grid(multi, { box: box(b), start: T0, end: T0 + 2 * HOUR, source: 'M' }, { counters });
      planned = counters.nodes;
    } catch (e) {
      assert.ok(e instanceof S100RequestError);
    }
    assert.equal(c.sources.length ? sourceOf(c, 'M').nodesInBox : 0, planned, `M in ${b}`);
  }
  // Fallback split: no stack, one file per dataset, two geometries that overlap.
  const bare = stateOf({
    grib: { 'a.grb2': A(), 'b.grb2': series(52.9, 5.05, 0.1, 7, [0, 1, 2]), 'x.grb2': series(10, 178, 1, 5, [0, 1]) },
  });
  for (const b of [W, '5,53,5.3,53.2', '5.2,53,5.8,53.4', '177,10,-177,14']) {
    const c = await cover(bare, b);
    for (const src of c.sources) {
      const counters: S100SampleCounters = { claims: 0, layerProbes: 0, samples: 0, nodes: 0, values: 0, claimPasses: 0 };
      await sampleS111Grid(bare, { box: box(b), start: T0, end: T0 + 2 * HOUR, source: src.id }, { counters });
      assert.equal(src.nodesInBox, counters.nodes, `${src.id} in ${b}`);
    }
  }
});

test('coverage: the S-100 handle rechecks the running flag after the lazy import', async () => {
  const state = stateOf({ grib: { 'a.grb2': A() }, stack: stackOf('a') });
  let running = true;
  const api = createS100Api(state, () => running);
  const pending = api.coverage({ west: 4.5, south: 52.5, east: 6, north: 54 });
  running = false; // stopped while the module import is pending (the import always yields once)
  await assert.rejects(pending, (e: unknown) => e instanceof CurrentsApiError && e.status === 503 && /not running/.test(e.message));
  running = true;
  assert.equal((await api.coverage({ west: 4.5, south: 52.5, east: 6, north: 54 })).sources.length, 1);
});

test('coverage: an internal failure is a fixed 500, the cause is logged, and a failing answer is never an unhandled rejection', async () => {
  const state = stateOf({ grib: { 'a.grb2': A() }, stack: stackOf('a') });
  const warnings: string[] = [];
  const warn = console.warn;
  let sawFailure!: () => void;
  const failureLogged = new Promise<void>((r) => (sawFailure = r));
  console.warn = (...a: unknown[]) => {
    const line = a.join(' ');
    warnings.push(line);
    if (/could not answer/.test(line)) sawFailure();
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const boom = {
      params: {},
      get query(): never {
        throw new Error('boom at /home/secret/path');
      },
    };
    // The handle: a fixed body.
    const sent: Captured[] = [];
    let code = 200;
    const res = {
      status(c: number) {
        code = c;
        return res;
      },
      json(body: unknown) {
        sent.push({ code, body });
      },
    };
    await handleCoverage(state, boom as never, res);
    assert.deepEqual(sent, [{ code: 500, body: { error: 'coverage unavailable' } }]);
    // The route with a response that throws when answered (already sent / socket gone).
    const routes = new Map<string, (req: any, res: any) => void>();
    registerS100Routes({ get: (p, h) => routes.set(p, h) }, state);
    const dead = {
      status() {
        return dead;
      },
      json() {
        throw new Error('ERR_HTTP_HEADERS_SENT /home/secret/path');
      },
    };
    routes.get('/coverage')!(boom, dead);
    let deadline: NodeJS.Timeout | undefined;
    await Promise.race([
      failureLogged,
      new Promise<never>(
        (_, rej) => (deadline = setTimeout(() => rej(new Error(`no "could not answer" warning:\n${warnings.join('\n')}`)), 2000)),
      ),
    ]).finally(() => clearTimeout(deadline));
    await new Promise((r) => setImmediate(r)); // let a stray rejection surface before checking
    assert.deepEqual(unhandled, []);
    assert.ok(
      warnings.some((w) => /could not answer/.test(w) && /ERR_HTTP_HEADERS_SENT/.test(w)),
      warnings.join('\n'),
    );
    assert.ok(
      warnings.some((w) => /boom at/.test(w)),
      'the cause of the 500 is logged',
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    console.warn = warn;
  }
});

test('coverage: manifest version fields are passed through only in their expected shape', async () => {
  const versions = new Map<string, DatasetVersion>([
    ['A', { cycle: 5 as never, downloadedAt: 'last tuesday', sha256: 'not hex' }],
    ['B', { cycle: '2026-01-10T00:00:00Z', downloadedAt: { x: 1 } as never, sha256: SHA_A }],
  ]);
  const state = stateOf({ grib: { 'a.grb2': A(), 'b.grb2': A() }, stack: stackOf('a', 'b'), extra: { datasetVersions: () => versions } });
  const c = await cover(state, W);
  assert.equal(sourceOf(c, 'A').version, undefined);
  assert.match(sourceOf(c, 'A').lastUpdated!, /^\d{4}-/, 'falls back to the file time');
  assert.deepEqual(sourceOf(c, 'B').version, { cycle: '2026-01-10T00:00:00Z', sha256: SHA_A });
});

test('coverage: the legacy source stats the pair recorded at load time, no directory walk per request', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'legacy-'));
  for (const f of ['HARMONIC', 'HARMONIC.IDX']) fs.copyFileSync(path.join(FIXTURES, f), path.join(dir, f));
  const data = loadHarmonicsDir(dir);
  const pair = findHarmonicFiles(dir)!;
  assert.deepEqual(data.loadedFiles, { harmonic: pair.harmonic, idx: pair.idx });
  const state: ApiState = { data, error: null, preferGrib: true };
  const readdir = fsCjs.readdirSync;
  let walks = 0;
  (fsCjs as any).readdirSync = (...a: unknown[]) => {
    walks++;
    return (readdir as any)(...a);
  };
  syncBuiltinESMExports();
  let before: CoverageDto;
  let after: CoverageDto;
  try {
    before = await cover(state, '5,53,5.5,53.5');
    const st = fs.statSync(pair.harmonic);
    fs.utimesSync(pair.harmonic, st.atime, new Date(st.mtimeMs + 5000));
    after = await cover(state, '5,53,5.5,53.5');
  } finally {
    (fsCjs as any).readdirSync = readdir;
    syncBuiltinESMExports();
  }
  assert.equal(walks, 0, 'no readdir while answering');
  assert.deepEqual(ids(before), [LEGACY_HARMONIC_ID]);
  assert.notEqual(
    sourceOf(after, LEGACY_HARMONIC_ID).etag,
    sourceOf(before, LEGACY_HARMONIC_ID).etag,
    'the recorded files are what is stat-ed',
  );
  // Hand-built data without the record: no files, still answers.
  assert.deepEqual(ids(await cover({ ...state, data: { ...data, loadedFiles: undefined } }, '5,53,5.5,53.5')), [LEGACY_HARMONIC_ID]);
});

test('coverage: a relative data dir still stats the recorded legacy files (lastUpdated, ETag follow the file)', async () => {
  // Inside the checkout: a path relative to the cwd is not possible across drives (Windows).
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-cov-'));
  try {
    for (const f of ['HARMONIC', 'HARMONIC.IDX']) fs.copyFileSync(path.join(FIXTURES, f), path.join(dir, f));
    const rel = path.relative(process.cwd(), dir);
    assert.ok(!path.isAbsolute(rel), 'the premise: a relative dir');
    const data = loadHarmonicsDir(rel);
    assert.ok(path.isAbsolute(data.loadedFiles!.harmonic) && path.isAbsolute(data.loadedFiles!.idx));
    const state: ApiState = { data, error: null, preferGrib: true };
    const before = sourceOf(await cover(state, '5,53,5.5,53.5'), LEGACY_HARMONIC_ID);
    assert.notEqual(before.lastUpdated, null, 'the files are found');
    const harmonic = data.loadedFiles!.harmonic;
    const st = fs.statSync(harmonic);
    fs.utimesSync(harmonic, st.atime, new Date(Math.floor(st.mtimeMs / 1000) * 1000 + 5000));
    const after = sourceOf(await cover(state, '5,53,5.5,53.5'), LEGACY_HARMONIC_ID);
    assert.notEqual(after.etag, before.etag, 'a change of the file moves the ETag');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openapi: ids, per-depth entries, ISO step, the 413 body, servers and the manager request bodies are documented', () => {
  const spec = pluginSpec();
  const draft = s100OpenApi as any;
  const cov = spec.paths['/coverage'].get;
  assert.match(cov.description, /once per depth/);
  const idDesc: string = spec.components.schemas.CoverageSource.properties.id.description;
  for (const form of ['orphan:grib:<file>', 'orphan:utcef:<file>', 'grib:<file>', 'utcef:<file>', 'legacy:harmonic'])
    assert.ok(idDesc.includes(form), form);
  const source = draft.paths['/s111'].get.parameters.find((x: any) => x.name === 'source');
  for (const form of ['grib:<file>', 'utcef:<file>', 'legacy:harmonic']) assert.ok(source.description.includes(form), form);
  const step = draft.paths['/s111'].get.parameters.find((x: any) => x.name === 'step');
  assert.equal(step.schema.type, 'string');
  assert.match(step.description, /ISO 8601/);
  const sug = draft.components.schemas.BudgetError.properties.suggestion;
  assert.equal(sug.properties.end.format, 'date-time');
  assert.equal(sug.properties.step.type, 'string');
  assert.equal(sug.properties.res.type, 'integer');
  assert.match(sug.description, /S100Suggestion/);
  // servers: on the standalone S-100 document only.
  assert.deepEqual(s100OpenApi.servers, [{ url: '/plugins/signalk-tidal-currents' }]);
  assert.equal(spec.servers, undefined);
  for (const item of Object.values<any>(s100OpenApi.paths)) assert.equal(item.servers, undefined);
  // The manager PUTs declare their bodies.
  const au = spec.paths['/datasets/{id}/auto-update'].put.requestBody.content['application/json'].schema;
  assert.deepEqual([au.required, au.properties.enabled.type], [['enabled'], 'boolean']);
  const ad = spec.paths['/settings/auto-download'].put.requestBody.content['application/json'].schema;
  // Either field alone is a valid body (includeWaterLevel from #24), so neither is required.
  assert.equal(ad.required, undefined);
  assert.equal(ad.minProperties, undefined);
  assert.deepEqual(ad.anyOf, [{ required: ['intervalHours'] }, { required: ['includeWaterLevel'] }]);
  assert.equal(ad.properties.includeWaterLevel.type, 'boolean');
  assert.ok(ad.properties.intervalHours.enum.includes(0), 'off is a valid interval');
  // The dumped file is in sync.
  const dumped = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'docs', 's100-openapi.json'), 'utf8'));
  assert.deepEqual(dumped, JSON.parse(JSON.stringify(s100OpenApi)));
});

// ── 12. Listing needs a value that can exist in the box; unstacked files are described from their own file ──

test('coverage: a box over land-only nodes lists nothing (as the sampler finds nothing); a box over sea lists the dataset', async () => {
  // The first three rows and columns are land (never defined) in every slot.
  const land = (n: number, hours: number[]): Fields =>
    hours.flatMap((h) =>
      uvFields(52.9, 4.9, 0.1, n, {
        u: Array.from({ length: n * n }, (_, k) => (Math.floor(k / n) <= 2 && k % n <= 2 ? NaN : 0.4)),
        v: Array.from({ length: n * n }, (_, k) => (Math.floor(k / n) <= 2 && k % n <= 2 ? NaN : 0.2)),
        forecastHours: h,
      }),
    );
  for (const stack of [stackOf('a'), undefined]) {
    const state = stateOf({ grib: { 'a.grb2': land(7, [0, 1, 2]) }, ...(stack ? { stack } : {}) });
    const onLand = '4.85,52.85,5.05,53.05';
    const r = await httpCoverage(state)({ bbox: onLand });
    assert.equal(r.code, 200);
    assert.deepEqual([r.body.sources, r.body.files], [[], []]);
    await assert.rejects(sampleS111Grid(state, { box: box(onLand), start: T0, end: T0 + HOUR }), S100RequestError);
    const sea = await cover(state, '5.2,53.2,5.4,53.4');
    assert.equal(sea.sources.length, 1);
    assert.ok(sea.sources[0].nodesInBox > 0);
    // A box with both: listed, with the planned node count (land nodes included).
    const both = await cover(state, '4.85,52.85,5.4,53.4');
    assert.equal(both.sources.length, 1);
  }
});

test('coverage: unstacked files that share valid times are each listed with their own id, and each id samples', async () => {
  // Both files are valid at T0, T0+1h, T0+2h; b is an older cycle (reference time one hour earlier).
  const state = stateOf({
    grib: {
      'a.grb2': A([0, 1, 2]),
      'b.grb2': [1, 2, 3].flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.4, v: 0.2, forecastHours: h, refTime: T0 - HOUR })),
    },
  });
  const c = await cover(state, W);
  assert.deepEqual(ids(c).sort(), ['grib:a.grb2', 'grib:b.grb2']);
  for (const id of ['grib:a.grb2', 'grib:b.grb2']) {
    const s = sourceOf(c, id);
    assert.equal(s.time.count, 3);
    const res = await sampleS111Grid(state, { box: box(W), start: T0, end: T0 + 2 * HOUR, source: id });
    assert.equal(res.instances.length, 1);
    assert.equal(res.instances[0].grid!.columns * res.instances[0].grid!.rows, s.nodesInBox);
  }
});

// ── 13. The data-presence check reads the stored node values (what the sampler writes) ──

/** u/v fields of one n x n grid for forecast hours; `defined(row, col)` false = NaN in both u and v at that node. */
const masked = (la1: number, lo1: number, d: number, n: number, hours: number[], defined: (row: number, col: number) => boolean): Fields =>
  hours.flatMap((h) =>
    uvFields(la1, lo1, d, n, {
      u: Array.from({ length: n * n }, (_, k) => (defined(Math.floor(k / n), k % n) ? 0.4 : NaN)),
      v: Array.from({ length: n * n }, (_, k) => (defined(Math.floor(k / n), k % n) ? 0.2 : NaN)),
      forecastHours: h,
    }),
  );

/** Coverage lists `id` in the box, and the sampler (the given depth) finds values there: both must agree. */
async function listedAndSampled(state: ApiState, bbox: string, id: string, depth?: number): Promise<[boolean, boolean]> {
  const c = await cover(state, bbox);
  const listed = c.sources.some((s) => s.id === id && (depth === undefined || (s.depth?.depth ?? 0) === depth));
  let sampled = false;
  try {
    const out = await sampleS111Grid(state, {
      box: box(bbox),
      start: T0,
      end: T0 + 3 * HOUR,
      source: id,
      ...(depth === undefined ? {} : { depth }),
    });
    // A real vector: finite speed AND direction at the same node and time index.
    sampled = out.values.some((v) =>
      v.speeds.some((row, t) => Array.from(row).some((sp, n) => Number.isFinite(sp) && Number.isFinite(v.directions[t][n]))),
    );
  } catch (e) {
    if (!(e instanceof S100RequestError)) throw e;
    sampled = false;
  }
  return [listed, sampled];
}

test('coverage: a node whose own stored values are NaN is not listed even when a neighbour has data (renormalised interpolation)', async () => {
  // Only column 1 of row 0 (lat 52.9, lon 5.0) is inside the box; its own u and v are NaN, column 2 is defined.
  const state = stateOf({ grib: { 'a.grb2': masked(52.9, 4.9, 0.1, 7, [0, 1, 2], (r, c) => !(r === 0 && c === 1)) }, stack: stackOf('a') });
  const one = '4.95,52.85,5.05,52.95';
  const r = await httpCoverage(state)({ bbox: one });
  assert.equal(r.code, 200);
  assert.deepEqual([r.body.sources, r.body.files], [[], []]);
  await assert.rejects(sampleS111Grid(state, { box: box(one), start: T0, end: T0 + HOUR, source: 'A' }), S100RequestError);
  // The box that also holds column 2 lists it and the sampler writes values.
  assert.deepEqual(await listedAndSampled(state, '4.95,52.85,5.15,52.95', 'A'), [true, true]);
});

test('coverage: a non-global grid with lon0 359.8 is listed and sampled at its first native node near the western edge', async () => {
  // Nodes at lon 359.8, 359.9, 0, 0.1, 0.2; the box holds only the first one (-0.2), lat 0.
  const state = stateOf({
    grib: { 'w.grb2': series(-0.2, 359.8, 0.1, 5, [0, 1, 2]) },
    stack: [{ id: 'W', type: 'grib2', files: ['w.grb2'] }],
  });
  const b = '-0.21,-0.01,-0.19,0.01';
  assert.deepEqual(await listedAndSampled(state, b, 'W'), [true, true]);
  const out = await sampleS111Grid(state, { box: box(b), start: T0, end: T0 + HOUR });
  assert.ok(
    out.values.some((v) => v.speeds.some((row) => Array.from(row).some((sp) => Number.isFinite(sp)))),
    'the merged mode writes the native value too',
  );
});

/** Like `masked`, but `uOk` / `vOk` may differ per slot (hour index): a node can have u in one slot and v in another. */
const maskedPerSlot = (
  hours: number[],
  uOk: (row: number, col: number, slot: number) => boolean,
  vOk: (row: number, col: number, slot: number) => boolean,
): Fields =>
  hours.flatMap((h, slot) =>
    uvFields(52.9, 4.9, 0.1, 7, {
      u: Array.from({ length: 49 }, (_, k) => (uOk(Math.floor(k / 7), k % 7, slot) ? 0.4 : NaN)),
      v: Array.from({ length: 49 }, (_, k) => (vOk(Math.floor(k / 7), k % 7, slot) ? 0.2 : NaN)),
      forecastHours: h,
    }),
  );

test('coverage: a node needs u and v in ONE slot; a mask that changes over time lists the node when any slot is complete (as the sampler)', async () => {
  const hours = [0, 1, 2];
  // Row 0, col 1 (lon 5.0): u only in slot 0, v only in slot 1 -> never both -> not listed.
  // Row 0, col 3 (lon 5.2): NaN in slots 0 and 1, complete in slot 2 only -> listed.
  // Row 0, col 5 (lon 5.4): complete in slot 0 only -> listed.
  const state = stateOf({
    grib: {
      'a.grb2': maskedPerSlot(
        hours,
        (r, c, s) => !(r === 0 && ((c === 1 && s !== 0) || (c === 3 && s < 2) || (c === 5 && s > 0))),
        (r, c, s) => !(r === 0 && ((c === 1 && s !== 1) || (c === 3 && s < 2) || (c === 5 && s > 0))),
      ),
    },
    stack: stackOf('a'),
  });
  const cell = (c: number) => `${(4.9 + c * 0.1 - 0.05).toFixed(2)},52.85,${(4.9 + c * 0.1 + 0.05).toFixed(2)},52.95`;
  assert.deepEqual(await listedAndSampled(state, cell(1), 'A'), [false, false], 'u and v in different slots only');
  assert.deepEqual(await listedAndSampled(state, cell(3), 'A'), [true, true], 'valid only in a later slot');
  assert.deepEqual(await listedAndSampled(state, cell(5), 'A'), [true, true], 'valid only in the first slot');
});

test('coverage: with several depths a box is listed for the depths that have values there only', async () => {
  // 20 m (hours 0-1): defined in the north-east corner only; 5 m (hours 2-3): everywhere.
  const state = stateOf({
    grib: {
      'm.grb2': [
        ...atDepth(
          masked(52.9, 4.9, 0.1, 7, [0, 1], (r, c) => r >= 4 && c >= 4),
          20,
        ),
        ...atDepth(A([2, 3]), 5),
      ],
    },
    stack: [{ id: 'MIX', type: 'grib2', files: ['m.grb2'] }],
  });
  const sw = '4.85,52.85,5.05,53.05';
  const ne = '5.25,53.25,5.55,53.55';
  const depthsIn = async (b: string) => (await cover(state, b)).sources.map((s) => s.depth?.depth);
  assert.deepEqual(await depthsIn(sw), [5], 'no 20 m value in the south-west');
  assert.deepEqual(await depthsIn(ne), [5, 20]);
  assert.deepEqual(await listedAndSampled(state, sw, 'MIX', 20), [false, false]);
  assert.deepEqual(await listedAndSampled(state, sw, 'MIX', 5), [true, true]);
  assert.deepEqual(await listedAndSampled(state, ne, 'MIX', 20), [true, true]);
});

test('coverage: listed exactly when the sampler writes a value, over many boxes (stride 1, 0..360 grids, crossing boxes)', async () => {
  // Deterministic scatter of NaN nodes, the same in every slot.
  const hole = (r: number, c: number): boolean => (r * 7 + c * 13) % 5 === 0 || (r > 2 && c < 2);
  const state = stateOf({
    grib: {
      'a.grb2': masked(52.9, 4.9, 0.1, 7, [0, 1, 2], (r, c) => !hole(r, c)),
      'x.grb2': masked(10, 178, 1, 5, [0, 1, 2], (r, c) => !hole(r, c)), // 178..182: crosses +-180, stored beyond 180
      'z.grb2': masked(10, 358, 1, 5, [0, 1, 2], (r, c) => !hole(r, c)), // 358..362: a 0..360 grid across the prime meridian
    },
    stack: stackOf('a', 'x', 'z'),
  });
  const seen = [0, 0];
  const probe = async (id: string, b: string) => {
    const [listed, sampled] = await listedAndSampled(state, b, id);
    assert.equal(listed, sampled, `${id} in ${b}: listed ${listed}, sampler ${sampled}`);
    seen[listed ? 0 : 1]++;
  };
  for (let r = 0; r < 6; r++)
    for (let c = 0; c < 6; c++) {
      const la = (52.9 + r * 0.1).toFixed(2);
      const lo = (4.9 + c * 0.1).toFixed(2);
      await probe('A', `${lo},${la},${(+lo + 0.12).toFixed(2)},${(+la + 0.12).toFixed(2)}`);
    }
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 4; c++) {
      const wrap = (x: number): string => (x > 180 ? x - 360 : x).toFixed(1);
      await probe('X', `${wrap(178 + c - 0.1)},${(10 + r - 0.1).toFixed(1)},${wrap(178 + c + 0.1)},${(10 + r + 0.1).toFixed(1)}`);
      await probe(
        'Z',
        `${(-2 + c - 0.1).toFixed(1)},${(10 + r - 0.1).toFixed(1)},${(-2 + c + 0.1).toFixed(1)},${(10 + r + 0.1).toFixed(1)}`,
      );
    }
  assert.ok(seen[0] > 5 && seen[1] > 5, `both outcomes occur: ${seen}`);
});

// ── 14. A UTCEF file shared by two stack datasets belongs to both ──

test('coverage: a UTCEF file two stack datasets share is listed for both, and each id samples that station', async () => {
  const state = stateOf({
    utcef: { 'shared.utcef': [['SH', 53.2, 5.2]], 'a-only.utcef': [['AO', 51, 3]], 'b-only.utcef': [['BO', 50, 2]] },
    stack: [
      { id: 'A', type: 'utcef', files: ['shared.utcef', 'a-only.utcef'] },
      { id: 'B', type: 'utcef', files: ['shared.utcef', 'b-only.utcef'] },
    ],
  });
  // The box holds only the shared station.
  const c = await cover(state, '5,53,5.5,53.5');
  assert.deepEqual(ids(c), ['A', 'B']);
  for (const id of ['A', 'B']) assert.equal(sourceOf(c, id).nodesInBox, 1, id);
  assert.deepEqual(c.files, [{ product: 'S-111', layout: 'stations', dataCodingFormat: 1, depth: null, sources: ['A', 'B'] }]);
  for (const id of ['A', 'B']) {
    const d = await sampleS111Stations(state, { box: box('5,53,5.5,53.5'), start: T0, end: T0 + HOUR, source: id });
    assert.deepEqual(
      d.instances.map((i) => [i.datasetId, i.stations?.ids]),
      [[id, ['SH']]],
      id,
    );
  }
  // Each dataset's extent comes from its own files only.
  const wide = await cover(state, '-10,40,10,60');
  assert.deepEqual([sourceOf(wide, 'A').extent.south, sourceOf(wide, 'A').extent.north], [51, 53.2]);
  assert.deepEqual([sourceOf(wide, 'B').extent.south, sourceOf(wide, 'B').extent.north], [50, 53.2]);
  // A box with a station only the first dataset owns lists A alone.
  assert.deepEqual(ids(await cover(state, '2.5,50.5,3.5,51.5')), ['A']);
  // No stack: the files are first-owner `utcef:<file>` labels, each file once (not duplicated into datasets).
  const bare = stateOf({ utcef: { 'shared.utcef': [['SH', 53.2, 5.2]], 'a-only.utcef': [['AO', 51, 3]] } });
  assert.deepEqual(ids(await cover(bare, '-10,40,10,60')).sort(), ['utcef:a-only.utcef', 'utcef:shared.utcef']);
});

test('plugin: a null or malformed manifest entry does not break /coverage (200, the well-formed installs still count)', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'plugin-badmanifest-'));
  const g = gribDirOf({ 'a.grb2': A(), 'b.grb2': A() });
  fs.copyFileSync(path.join(g, 'a.grb2'), path.join(dataDir, 'a.grb2'));
  fs.copyFileSync(path.join(g, 'b.grb2'), path.join(dataDir, 'b.grb2'));
  fs.writeFileSync(
    path.join(dataDir, 'install-manifest.json'),
    JSON.stringify({
      manifest_version: 1,
      installs: [
        null,
        { nonsense: true },
        { id: 'noFiles' },
        { id: 7, files: ['a.grb2'] },
        { id: 'noType', files: ['b.grb2'] }, // no type: must not swallow b.grb2 (the file gets its orphan entry)
        { id: 'good', type: 'grib2', files: ['a.grb2'], cycle: '2026010100' },
      ],
    }),
  );
  const plugin = pluginConstructor({ setPluginStatus: () => {}, setPluginError: () => {}, handleMessage: () => {} });
  const handlers = new Map<string, (req: any, res: any) => void>();
  const reg = (m: string) => (p: string, h: (req: any, res: any) => void) => void handlers.set(`${m} ${p}`, h);
  const group = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
  plugin.registerWithRouter({ ...group, access: () => group } as any);
  plugin.start({ dataDir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  try {
    const r = await new Promise<Captured>((resolve) => {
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
      handlers.get('GET /coverage')!({ params: {}, query: { bbox: W }, body: undefined }, res);
    });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.deepEqual(
      r.body.sources.map((x: any) => x.id),
      ['good', 'orphan:grib:b.grb2'],
    );
  } finally {
    plugin.stop();
  }
});

test('plugin: a harmonic install with non-string files is skipped, the loaded pair is still described', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'plugin-badfiles-'));
  for (const f of ['HARMONIC', 'HARMONIC.IDX']) fs.copyFileSync(path.join(FIXTURES, f), path.join(dataDir, f));
  fs.writeFileSync(
    path.join(dataDir, 'install-manifest.json'),
    JSON.stringify({ manifest_version: 1, installs: [{ id: 'H', type: 'harmonic', files: [null] }] }),
  );
  const plugin = pluginConstructor({ setPluginStatus: () => {}, setPluginError: () => {}, handleMessage: () => {} });
  const handlers = new Map<string, (req: any, res: any) => void>();
  const reg = (m: string) => (p: string, h: (req: any, res: any) => void) => void handlers.set(`${m} ${p}`, h);
  const group = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
  plugin.registerWithRouter({ ...group, access: () => group } as any);
  plugin.start({ dataDir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  try {
    const r = await new Promise<Captured>((resolve) => {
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
      handlers.get('GET /coverage')!({ params: {}, query: { bbox: '5,53,5.5,53.5' }, body: undefined }, res);
    });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    assert.deepEqual(
      r.body.sources.map((x: any) => x.id),
      [LEGACY_HARMONIC_ID],
    );
    assert.equal(r.body.sources[0].version, undefined);
  } finally {
    plugin.stop();
  }
});

test('coverage: a stack dataset with a reserved id (merged) is not listed; the others are', async () => {
  const state = stateOf({
    grib: { 'a.grb2': A(), 'c.grb2': A() },
    stack: [
      { id: 'merged', type: 'grib2', files: ['a.grb2'] },
      { id: 'OK', type: 'grib2', files: ['c.grb2'] },
    ],
  });
  const got = ids(await cover(state, W));
  assert.ok(!got.includes('merged'), got.join());
  assert.ok(got.includes('OK'));
});

test('coverage: a reserved-id harmonic stack entry does not label the legacy stations; both samplers agree', async () => {
  const state = stateOf({
    grib: { 'a.grb2': A() },
    legacy: true,
    stack: [{ id: 'merged', type: 'harmonic', files: [] }],
  });
  const c = await cover(state, '5,53,5.5,53.5');
  assert.ok(ids(c).includes(LEGACY_HARMONIC_ID) && !ids(c).includes('merged'), ids(c).join());
  assert.equal(sourceOf(c, LEGACY_HARMONIC_ID).kind, 'harmonicPrediction');
  assert.equal(legacyHarmonicLabel([{ stack: true, type: 'harmonic', datasetId: 'merged' }]), LEGACY_HARMONIC_ID);
  assert.equal(
    legacyHarmonicLabel([
      { stack: true, type: 'harmonic', datasetId: 'grib:x' },
      { stack: true, type: 'harmonic', datasetId: 'H' },
    ]),
    LEGACY_HARMONIC_ID,
  );
  assert.equal(
    legacyHarmonicLabel([
      { stack: true, type: 'harmonic', datasetId: 'merged' },
      { stack: true, type: 'harmonic', datasetId: 'H' },
    ]),
    LEGACY_HARMONIC_ID,
  );
  assert.equal(
    legacyHarmonicLabel([
      { stack: true, type: 'harmonic', datasetId: 'H' },
      { stack: true, type: 'harmonic', datasetId: 'I' },
    ]),
    'H',
  );
  assert.equal(legacyHarmonicLabel([{ stack: true, type: 'harmonic', datasetId: 'orphan:h' }]), 'orphan:h');
});

test('selectExplicitSource: the strict subset of an unstacked grib:<file> is built once per ctx', () => {
  const state = stateOf({ grib: { 'a.grb2': A(), 'b.grb2': series(52.9, 4.9, 0.1, 7, [3, 4, 5]) } });
  const ctx = createResolveCtxForBox(state, stationReachKm(state), box(W));
  const first = selectExplicitSource(ctx, 'grib:a.grb2', 'grid') as { layers: Array<{ series?: unknown }> };
  const second = selectExplicitSource(ctx, 'grib:a.grb2', 'grid') as typeof first;
  assert.ok(first.layers[0].series && first.layers[0].series === second.layers[0].series);
});

test('selectExplicitSource: a reserved-id stack entry is not selectable by its id (as /coverage), the label branch answers', () => {
  const state = stateOf({
    utcef: { 'u.utcef': [['S1', 53.2, 5.2]], 'other.utcef': [['S2', 53.3, 5.3]] },
    stack: [{ id: 'utcef:u.utcef', type: 'utcef', files: ['other.utcef'] }], // an older manifest's reserved id, owning another file
  });
  const ctx = createResolveCtxForBox(state, stationReachKm(state), box('5,53,5.5,53.5'));
  const sel = selectExplicitSource(ctx, 'utcef:u.utcef', 'stations');
  assert.ok(!('error' in sel) && sel.kind === 'utcef', JSON.stringify(sel));
  assert.deepEqual(
    [...(sel as { files: ReadonlySet<string> }).files],
    ['u.utcef'],
    'the unstacked file named in the id, not the entry files',
  );
});

test('coverage: stack [merged, H] lists the one legacy source as legacy:harmonic, not H', async () => {
  const state = stateOf({
    grib: { 'a.grb2': A() },
    legacy: true,
    stack: [
      { id: 'merged', type: 'harmonic', files: [] },
      { id: 'H', type: 'harmonic', files: [] },
    ],
  });
  const c = await cover(state, '5,53,5.5,53.5');
  assert.ok(ids(c).includes(LEGACY_HARMONIC_ID) && !ids(c).includes('H') && !ids(c).includes('merged'), ids(c).join());
});

test('coverage: the top-level ETag follows the dataset priority even when only one dataset has data in the box', async () => {
  const G: StackEntry = { id: 'G', type: 'grib2', files: ['g.grb2'] };
  const U: StackEntry = { id: 'U', type: 'utcef', files: ['u.utcef'] };
  let stack = [G, U];
  const state = stateOf({ grib: { 'g.grb2': A() }, utcef: { 'u.utcef': [['P', 10, 10]] }, stack: () => stack });
  const gu = await cover(state, W);
  stack = [U, G];
  const ug = await cover(state, W);
  assert.deepEqual(ids(gu), ['G']);
  assert.deepEqual(ug.sources, gu.sources);
  assert.notEqual(ug.etag, gu.etag);
});

// ── Review follow-ups ──

test('coverage: GRIB time fields describe one axis (steps from the dataset-wide distinct valid times)', async () => {
  // Geometry A at hours 0, 2 and geometry B at 1, 3 in one dataset: four distinct times, one hour apart.
  const state = stateOf({
    grib: { 'a.grb2': series(52.9, 4.9, 0.1, 7, [0, 2]), 'b.grb2': series(52.9, 5.0, 0.1, 5, [1, 3]) },
    stack: [{ id: 'AB', type: 'grib2', files: ['a.grb2', 'b.grb2'] }],
  });
  const s = sourceOf(await cover(state, W), 'AB');
  assert.equal(s.time.count, 4);
  assert.deepEqual(s.time.steps, ['PT1H']);
  assert.equal(s.time.start, new Date(T0).toISOString());
  assert.equal(s.time.end, new Date(T0 + 3 * HOUR).toISOString());
  // One geometry: unchanged.
  const one = sourceOf(await cover(stateOf({ grib: { 'a.grb2': series(52.9, 4.9, 0.1, 7, [0, 1, 3]) }, stack: stackOf('a') }), W), 'A');
  assert.deepEqual(one.time.steps, ['PT1H', 'PT2H']);
});

test('coverage: manifest version fields go with the harmonic install only when its files are the loaded pair', async () => {
  const versions = new Map<string, DatasetVersion>([['H', { cycle: '2026-01-10T00:00:00Z', sha256: SHA_A }]]);
  const at = (files: string[]) =>
    stateOf({ legacy: true, stack: [{ id: 'H', type: 'harmonic', files }], extra: { datasetVersions: () => versions } });
  const owned = sourceOf(await cover(at(['HARMONIC', 'HARMONIC.IDX']), '5,53,5.5,53.5'), 'H');
  assert.deepEqual(owned.version, { cycle: '2026-01-10T00:00:00Z', sha256: SHA_A });
  // Other separators for the same relative paths still match.
  const dotted = sourceOf(await cover(at(['./HARMONIC', './/HARMONIC.IDX']), '5,53,5.5,53.5'), 'H');
  assert.deepEqual(dotted.version, owned.version);
  // The loaded pair is a hand-dropped one the install does not own: no version, only the file stats.
  const other = sourceOf(await cover(at(['sub/HARMONIC', 'sub/HARMONIC.IDX']), '5,53,5.5,53.5'), 'H');
  assert.equal(other.version, undefined);
  assert.notEqual(other.etag, owned.etag);
});

test('coverage: legacy subordinates whose reference does not resolve are not counted', async () => {
  const sub = legacyData.stations.find((s) => s.isCurrent && s.isSubordinate && isVectorCapable(s))!;
  assert.ok(sub);
  const around = `${sub.longitude - 0.01},${sub.latitude - 0.01},${sub.longitude + 0.01},${sub.latitude + 0.01}`;
  const broken = (name: string) => ({
    ...legacyData,
    stations: legacyData.stations.map((s) => (s === sub ? { ...s, offsets: { ...s.offsets!, referenceName: name } } : s)),
  });
  const orphan = { data: broken('No Such Reference'), error: null, preferGrib: true } as ApiState;
  const r = await httpCoverage(orphan)({ bbox: around });
  assert.equal(r.code, 200);
  assert.deepEqual([r.body.sources, r.body.files], [[], []]);
  await assert.rejects(sampleS111Stations(orphan, { box: box(around), start: T0, end: T0 + HOUR }), S100RequestError);
  // With a reference that resolves it is listed and the sampler writes it.
  const fine = { data: broken(sub.offsets!.referenceName!), error: null, preferGrib: true } as ApiState;
  const c = await cover(fine, around);
  assert.equal(sourceOf(c, LEGACY_HARMONIC_ID).nodesInBox, 1);
  await sampleS111Stations(fine, { box: box(around), start: T0, end: T0 + HOUR });
});

test('coverage: a deeper level at a valid time where a shallower complete one exists is not loaded (known limitation), coverage and sampler agree', async () => {
  // One file: complete 5 m and 20 m at T, 20 m alone at T2. The loader keeps the shallowest per valid time and grid.
  const state = stateOf({
    grib: { 'a.grb2': [...atDepth(A([0]), 5), ...atDepth(A([0, 1]), 20)] },
    stack: stackOf('a'),
  });
  const c = await cover(state, W);
  const shallow = c.sources.find((s) => s.id === 'A' && s.depth?.depth === 5)!;
  const deep = c.sources.find((s) => s.id === 'A' && s.depth?.depth === 20)!;
  assert.deepEqual([shallow.time.start, shallow.time.count], [new Date(T0).toISOString(), 1]);
  assert.deepEqual(
    [deep.time.start, deep.time.end, deep.time.count],
    [new Date(T0 + HOUR).toISOString(), new Date(T0 + HOUR).toISOString(), 1],
  );
  const window = { box: box(W), start: T0, end: T0 + HOUR, source: 'A' };
  const deepOut = await sampleS111Grid(state, { ...window, depth: 20 });
  assert.deepEqual(deepOut.instances[0].times, [T0 + HOUR], 'the 20 m slot at T was dropped at load: coverage and sampler agree');
  const shallowOut = await sampleS111Grid(state, { ...window, depth: 5 });
  assert.deepEqual(shallowOut.instances[0].times, [T0]);
  assert.equal(deepOut.instances[0].times.length, deep.time.count);
});

test("coverage: an unstacked older file shadowed by a newer file's NaN-winning slots is still listed (per-file subset, not the canonical mask)", async () => {
  // Same grid, same valid times (T0+1h..3h). The newer file (later refTime) wins every slot in the merged series and is NaN
  // everywhere; the older file holds the values. `source=grib:old.grb2` samples values, so /coverage must list it.
  const state = stateOf({
    grib: {
      'old.grb2': [1, 2, 3].flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.4, v: 0.2, forecastHours: h, refTime: T0 })),
      'new.grb2': masked(52.9, 4.9, 0.1, 7, [0, 1, 2], () => false).map((f) => ({ ...f, refTime: T0 + HOUR })),
    },
  });
  const [listed, sampled] = await listedAndSampled(state, W, 'grib:old.grb2');
  assert.equal(sampled, true, 'the sampler finds values from the older file');
  assert.equal(listed, true, '/coverage lists grib:old.grb2');
});

test('openapi: the download SSE responses declare a text/event-stream body', () => {
  const spec = pluginSpec();
  for (const p of ['/downloads/events', '/downloads/{id}/events'])
    assert.deepEqual(spec.paths[p].get.responses['200'].content, { 'text/event-stream': { schema: { type: 'string' } } }, p);
});

test("plugin: a manifest edit that changes an install's file list drops its version until the rank catches up", async (t) => {
  // Date is mocked so the rank's 5 s check window is deterministic, not wall-clock dependent.
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'plugin-versionpair-'));
  const g = gribDirOf({ 'a.grb2': A(), 'b.grb2': A() });
  for (const f of ['a.grb2', 'b.grb2']) fs.copyFileSync(path.join(g, f), path.join(dataDir, f));
  const manifest = path.join(dataDir, 'install-manifest.json');
  const write = (files: string[], sha: string) =>
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        manifest_version: 1,
        installs: [{ id: 'good', type: 'grib2', files, sha256: sha, downloaded_at: '2026-01-01T00:00:00Z' }],
      }),
    );
  write(['a.grb2'], SHA_A);
  const plugin = pluginConstructor({ setPluginStatus: () => {}, setPluginError: () => {}, handleMessage: () => {} });
  const handlers = new Map<string, (req: any, res: any) => void>();
  const reg = (m: string) => (p: string, h: (req: any, res: any) => void) => void handlers.set(`${m} ${p}`, h);
  const group = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
  plugin.registerWithRouter({ ...group, access: () => group } as any);
  plugin.start({ dataDir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  const get = () =>
    new Promise<Captured>((resolve) => {
      const res = { status: () => res, json: (body: unknown) => resolve({ code: 200, body: JSON.parse(JSON.stringify(body)) }) };
      handlers.get('GET /coverage')!({ params: {}, query: { bbox: W }, body: undefined }, res);
    });
  try {
    const before = sourceOf((await get()).body, 'good');
    assert.equal(before.version?.sha256, SHA_A, 'matching install keeps its version');
    // An external edit: new sha256 and a bigger file set, inside the rank's 5 s check window (clock is mocked).
    write(['a.grb2', 'b.grb2'], SHA_B);
    const during = sourceOf((await get()).body, 'good');
    assert.equal(during.version, undefined, 'file list differs from the ranked one: no version');
    // Past the check interval the rank re-reads the manifest and the new version appears.
    t.mock.timers.tick(5_000);
    const after = sourceOf((await get()).body, 'good');
    assert.equal(after.version?.sha256, SHA_B, 'rank caught up: the new version shows');
  } finally {
    plugin.stop();
  }
});

test('coverage: a water-level issued passes through; absent stays absent; the OpenAPI documents it', () => {
  const state = stateOf({ grib: { 'a.grb2': A() }, stack: stackOf('a') });
  const c = buildCoverage(state, box(W), {
    quantity: 'waterLevel',
    waterLevelSources: [
      { ...wl('wl-run', 'lat', 'official_grid'), issued: '2026-12-19T06:00:00Z' },
      wl('wl-unknown', 'lat', 'official_grid'),
    ],
  });
  const by = new Map(c.sources.map((s) => [s.id, s]));
  assert.equal(by.get('wl-run')!.issued, '2026-12-19T06:00:00Z');
  assert.equal('issued' in by.get('wl-unknown')!, false);
  const prop = (s100OpenApi.components.schemas as any).CoverageSource.properties;
  assert.equal(prop.issued.format, 'date-time');
  assert.ok(!(s100OpenApi.components.schemas as any).CoverageSource.required.includes('issued'), 'optional');
  assert.match(prop.issued.description, /dataDynamicity/);
  assert.match(prop.issued.description, /5 without `issued` = a forecast whose run time is unknown/);
  assert.match(prop.lastUpdated.description, /not the model run/);
});
