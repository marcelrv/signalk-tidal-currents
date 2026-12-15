// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { ApiState } from '../dist/api.js';
import { BboxWrap, createResolveCtxForBox, normalizeLon, parseBboxWrap } from '../dist/bbox.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { createResolveCtx } from '../dist/resolve.js';
import { createUtcefSource } from '../dist/utcef.js';
import { gribDirOf, uvFields, writeUtcefDir } from './grid-testutil.js';

const ok = (raw: string): BboxWrap => {
  const b = parseBboxWrap(raw);
  assert.ok(!('error' in b), `expected ${raw} to parse: ${'error' in b ? b.error : ''}`);
  return b as BboxWrap;
};
const err = (raw: string): string => {
  const b = parseBboxWrap(raw);
  assert.ok('error' in b, `expected ${raw} to be rejected`);
  return (b as { error: string }).error;
};

test('parseBboxWrap: an ordinary box is one part', () => {
  const b = ok('4,52,6,54');
  assert.equal(b.crosses, false);
  assert.deepEqual(b.parts, [{ west: 4, south: 52, east: 6, north: 54 }]);
  assert.deepEqual(ok('-180,-90,180,90').parts, [{ west: -180, south: -90, east: 180, north: 90 }]);
  assert.equal(ok(' 4 , 52 , 6 , 54 ').west, 4);
});

test('parseBboxWrap: west > east crosses the antimeridian and splits in two', () => {
  const b = ok('170,-20,-170,-10');
  assert.equal(b.crosses, true);
  assert.deepEqual(b.parts, [
    { west: 170, south: -20, east: 180, north: -10 },
    { west: -180, south: -20, east: -170, north: -10 },
  ]);
  // Every part is a plain box with longitudes inside -180..180.
  for (const p of b.parts) assert.ok(p.west < p.east && p.west >= -180 && p.east <= 180);
  // Touching the antimeridian from either side.
  assert.equal(ok('179.5,0,-179.5,1').crosses, true);
  assert.equal(ok('0,0,180,1').crosses, false);
  assert.equal(ok('-180,0,0,1').crosses, false);
});

test('parseBboxWrap: ±180 edges are the same meridian and never produce an empty part', () => {
  const west180 = ok('180,0,-170,1'); // starts at the antimeridian: no wrap
  assert.equal(west180.crosses, false);
  assert.deepEqual(west180.parts, [{ west: -180, south: 0, east: -170, north: 1 }]);
  const east180 = ok('170,0,-180,1'); // ends at the antimeridian: no wrap
  assert.equal(east180.crosses, false);
  assert.deepEqual(east180.parts, [{ west: 170, south: 0, east: 180, north: 1 }]);
});

test('parseBboxWrap: invalid input gives an error message', () => {
  assert.match(err(''), /west,south,east,north/);
  for (const bad of [['1,2,3,4', '1,2,3,4'], undefined, null, 5, {}]) {
    assert.match((parseBboxWrap(bad) as { error: string }).error, /west,south,east,north/);
  }
  assert.match(err('1,2,3'), /west,south,east,north/);
  assert.match(err('1,2,3,4,5'), /west,south,east,north/);
  assert.match(err('a,2,3,4'), /west,south,east,north/);
  assert.match(err('1,,3,4'), /west,south,east,north/);
  assert.match(err('1,2,Infinity,4'), /west,south,east,north/);
  assert.match(err('-181,0,10,1'), /longitudes/);
  assert.match(err('0,0,181,1'), /longitudes/);
  assert.match(err('0,-91,10,1'), /latitudes/);
  assert.match(err('0,0,10,91'), /latitudes/);
  assert.match(err('0,5,10,5'), /south < north/);
  assert.match(err('0,6,10,5'), /south < north/);
  assert.match(err('10,0,10,5'), /west != east/);
  assert.match(err('180,0,-180,5'), /west != east/);
});

test('normalizeLon: maps into [-180, 180)', () => {
  assert.equal(normalizeLon(0), 0);
  assert.equal(normalizeLon(180), -180);
  assert.equal(normalizeLon(-180), -180);
  assert.equal(normalizeLon(190), -170);
  assert.equal(normalizeLon(-190), 170);
  assert.equal(normalizeLon(540), -180);
  assert.equal(normalizeLon(359.5), -0.5);
  assert.equal(normalizeLon(179.999), 179.999);
});

test('createResolveCtxForBox: a crossing box keeps layers east of 180 and west of -180, drops a far one', () => {
  const grib = createGribSource(
    gribDirOf({
      'east.grb2': uvFields(-15.9, 172.1, 0.1, 7),
      'west.grb2': uvFields(-15.9, -173.9, 0.1, 7),
      'far.grb2': uvFields(50, 5, 0.1, 7),
    }),
    0,
  );
  const utcef = createUtcefSource(
    writeUtcefDir({ 'ue.utcef': [['E', -15, 172.5]], 'uw.utcef': [['W', -15, -173.5]], 'uf.utcef': [['F', 50, 5]] }),
    0,
  );
  const stack = [
    { id: 'ge', type: 'grib2' as const, files: ['east.grb2'] },
    { id: 'gw', type: 'grib2' as const, files: ['west.grb2'] },
    { id: 'gf', type: 'grib2' as const, files: ['far.grb2'] },
    { id: 'ue', type: 'utcef' as const, files: ['ue.utcef'] },
    { id: 'uw', type: 'utcef' as const, files: ['uw.utcef'] },
    { id: 'uf', type: 'utcef' as const, files: ['uf.utcef'] },
  ];
  const state: ApiState = { data: null, error: null, grib, utcef, preferGrib: true, datasetRank: () => stack };
  const stackFiles = (ctx: { layers: Array<{ stack: boolean; files?: ReadonlySet<string> }> }) =>
    ctx.layers.filter((l) => l.stack).map((l) => [...l.files!][0]);

  const wrap = ok('170,-20,-170,-10');
  const ctx = createResolveCtxForBox(state, 50, wrap);
  // Priority order is preserved, the far datasets are dropped.
  assert.deepEqual(stackFiles(ctx), ['east.grb2', 'west.grb2', 'ue.utcef', 'uw.utcef']);
  // The type-rank layers reach it (they hold the near data too); the unpruned list is untouched.
  assert.ok(ctx.layers.some((l) => !l.stack));
  assert.equal(ctx.fullLayers.length, createResolveCtx(state, 50).fullLayers.length);
  assert.ok(ctx.layers.length < ctx.fullLayers.length);

  // Each side alone keeps only its own datasets (the 10-degree pruning buckets are why the edges stop short of 180).
  const eastOnly = createResolveCtxForBox(state, 50, ok('170,-20,179,-10'));
  const westOnly = createResolveCtxForBox(state, 50, ok('-179,-20,-170,-10'));
  assert.deepEqual(stackFiles(eastOnly), ['east.grb2', 'ue.utcef']);
  assert.deepEqual(stackFiles(westOnly), ['west.grb2', 'uw.utcef']);
});

test('createResolveCtxForBox: a plain box equals createResolveCtx with that bbox; a GRIB layer keeps the series reaching either part', () => {
  const grib = createGribSource(
    gribDirOf({
      // Two grid geometries in one file set: only the second reaches the west part.
      'a.grb2': uvFields(-15.9, 172.1, 0.1, 7),
      'b.grb2': uvFields(-15.9, -173.9, 0.2, 7),
    }),
    0,
  );
  const state: ApiState = { data: null, error: null, grib, preferGrib: true };
  const plain = ok('172,-16,173,-15');
  const a = createResolveCtxForBox(state, 50, plain);
  const b = createResolveCtx(state, 50, { bbox: plain });
  assert.deepEqual(
    a.layers.map((l) => [l.type, l.series?.length]),
    b.layers.map((l) => [l.type, l.series?.length]),
  );
  assert.equal(a.layers[0].series!.length, 1);
  const wrap = createResolveCtxForBox(state, 50, ok('172,-16,-173,-15'));
  assert.equal(wrap.layers[0].series!.length, 2);
  assert.equal(createResolveCtxForBox(state, 50, ok('-174,-16,-173,-15')).layers[0].series!.length, 1);
});

test('createResolveCtxForBox: GRIB stored 0-360 across 180 is pruned right for crossing boxes, in one resolver call', () => {
  const grib = createGribSource(
    gribDirOf({
      // 10 columns from lon 175 to 184 (= -176): straddles the antimeridian.
      'straddle.grb2': uvFields(-15.9, 175, 1, 10),
      'far.grb2': uvFields(-15.9, 10, 1, 10),
    }),
    0,
  );
  const state: ApiState = { data: null, error: null, grib, preferGrib: true };
  const files = (raw: string) =>
    createResolveCtxForBox(state, 50, ok(raw))
      .layers.filter((l) => l.type === 'grib2')
      .flatMap((l) => l.series!.flatMap((s) => s.files));
  assert.deepEqual(files('178,-20,-175,-10'), ['straddle.grb2']);
  assert.deepEqual(files('170,-20,-178,-10'), ['straddle.grb2']);
  assert.deepEqual(files('-179,-20,-177,-10'), ['straddle.grb2'], 'west side only (184 = -176)');
  assert.deepEqual(files('-150,-20,-100,-10'), [], 'west of the grid');
  assert.deepEqual(files('150,-20,160,-10'), []);
  assert.deepEqual(files('5,-20,15,-10'), ['far.grb2']);
  // A box crossing the antimeridian far from both grids keeps neither.
  assert.deepEqual(files('100,50,-100,60'), []);
});
