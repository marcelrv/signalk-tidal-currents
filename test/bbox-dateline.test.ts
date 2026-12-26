// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** `/stations?bbox=` and `/grid?bbox=` across the antimeridian: `175,…,-175,…` answers exactly as `175,…,185,…`. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApiState, registerRoutes } from '../dist/api.js';
import { createGribSource, gribLatticeWindows } from '../dist/gribcurrents.js';
import { HarmonicsData, loadHarmonicsDir } from '../dist/harmonics.js';
import { createUtcefSource } from '../dist/utcef.js';
import { EncodeField } from './grib2-testutil.js';
import { P, T0, gribDirOf, gridTime, uvFields, writeUtcefDir } from './grid-testutil.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

const utcef = createUtcefSource(
  writeUtcefDir({
    'pac.utcef': [
      ['U-W', -15, 177.3],
      ['U-E', -15, -177.3],
      ['U-180', -13, 180],
      ['U-FAR', -15, 0],
    ],
  }),
  0,
);

/** The fixture's vector-capable legacy station, once on each side of 180° and once far away. */
const legacy: HarmonicsData = (() => {
  const data = loadHarmonicsDir(FIXTURES);
  const sub = data.stations.find((s) => s.name === 'Test Sub, Courants')!;
  const at = (id: string, longitude: number) => ({ ...sub, id, name: id, latitude: -17, longitude });
  return { ...data, stations: [...data.stations, at('L-W', 178.4), at('L-E', -178.4), at('L-FAR', 0)] };
})();

/** One-degree u/v pair over lat -25..-5, `ni` columns from `lo1`. */
const wide = (lo1: number, ni: number): EncodeField[] =>
  [2, 3].map((param) => ({
    param,
    refTime: T0,
    forecastHours: 0,
    la1: -25,
    lo1,
    dLat: 1,
    dLon: 1,
    ni,
    nj: 21,
    values: new Array(ni * 21).fill(param === 2 ? 1 : 0),
  }));
const grib = (fields: EncodeField[]) => createGribSource(gribDirOf({ 'g.grb2': fields }), 0);

const stateOf = (extra: Partial<ApiState>): ApiState => ({ data: null, error: null, grib: null, utcef: null, preferGrib: true, ...extra });

const call = (state: ApiState, route: string, query: Record<string, unknown>): { code: number; body: any } => {
  const routes = new Map<string, (req: any, res: any) => void>();
  registerRoutes({ get: (p, h) => routes.set(p, h) }, state);
  const out = { code: 200, body: undefined as any };
  const res = { status: (c: number) => ((out.code = c), res), json: (b: unknown) => void (out.body = b) };
  routes.get(route)!({ query, params: {} }, res);
  return out;
};
const get = (state: ApiState, route: string, query: Record<string, unknown>): any => {
  const r = call(state, route, query);
  assert.equal(r.code, 200, `${route} ${JSON.stringify(query)}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const gridOf = (state: ApiState, bbox: string, maxPoints = '5000'): P[] =>
  get(state, '/grid', { bbox, time: gridTime, stations: '1', maxPoints }).points;
const lons = (pts: P[]): number[] => [...new Set(pts.map((p) => p.longitude))].sort((a, b) => a - b);

const WRAP = '175,-20,-175,-10';
const PAST = '175,-20,185,-10';

test('/stations: a box written west > east answers as the same box past 180', () => {
  const state = stateOf({ data: legacy, utcef });
  const got = get(state, '/stations', { bbox: WRAP });
  assert.deepEqual(got.map((s: { id: string }) => s.id).sort(), ['L-E', 'L-W', 'U-180', 'U-E', 'U-W']);
  assert.deepEqual(got, get(state, '/stations', { bbox: PAST }));
  assert.deepEqual(get(state, '/stations', { bbox: WRAP, maxPoints: '2' }), get(state, '/stations', { bbox: PAST, maxPoints: '2' }));
});

test('/grid: a box written west > east answers as the same box past 180, for every source', () => {
  const stations = stateOf({ data: legacy, utcef });
  const pts = gridOf(stations, WRAP);
  assert.deepEqual(pts.map((p) => p.stationId).sort(), ['L-E', 'L-W', 'U-180', 'U-E', 'U-W']);
  assert.deepEqual(pts, gridOf(stations, PAST));

  // Regional grids: across 180, ending at 180, starting at -180.
  const both = [-180, -179, -178, -177, -176, -175, 175, 176, 177, 178, 179];
  for (const [name, fields, want] of [
    ['170..190', uvFields(-25, 170, 1, 21), both],
    ['160..180', uvFields(-25, 160, 1, 21), [-180, 175, 176, 177, 178, 179]],
    ['-180..-160', uvFields(-25, 180, 1, 21), [-180, -179, -178, -177, -176, -175]],
    ['all longitudes from 0', wide(0, 360), both],
    ['all longitudes from -180', wide(180, 360), both],
  ] as const) {
    const state = stateOf({ grib: grib([...fields]), data: legacy, utcef });
    const got = gridOf(state, WRAP);
    assert.deepEqual(lons(got.filter((p) => p.source === 'grib')), want, name);
    assert.deepEqual(got, gridOf(state, PAST), name);
    assert.deepEqual(gridOf(state, WRAP, '20'), gridOf(state, PAST, '20'), `${name}, thinned`);
  }
});

test('/grid: a grid of all longitudes answers a box on either side of its own seam', () => {
  for (const lo1 of [0, 180]) {
    const state = stateOf({ grib: grib(wide(lo1, 360)) });
    for (const [bbox, west, count] of [
      ['175,-20,185,-10', 175, 11],
      ['-185,-20,-175,-10', 175, 11],
      ['170,-20,179,-10', 170, 10],
      ['-179,-20,-170,-10', -179, 10],
      ['-5,-20,5,-10', -5, 11],
      ['10,-20,-10,-10', 10, 341],
      ['170,-20,420,-10', 170, 251],
      ['-180,-20,180,-10', -180, 360],
      ['-200,-20,200,-10', -180, 360],
    ] as const) {
      const want = Array.from({ length: count }, (_, k) => ((west + k + 540) % 360) - 180).sort((a, b) => a - b);
      const pts = gridOf(state, bbox);
      assert.deepEqual(lons(pts), want, `from ${lo1}: ${bbox}`);
      assert.equal(new Set(pts.map((p) => `${p.latitude},${p.longitude}`)).size, pts.length, 'no node twice');
      for (const maxPoints of ['7', '30', '100']) assert.ok(gridOf(state, bbox, maxPoints).length <= Number(maxPoints));
    }
  }
  // A grid stored 0..360 inclusive holds the 0 meridian twice; it is shown once.
  const closed = stateOf({ grib: grib(wide(0, 361)) });
  const pts = gridOf(closed, '-2,-20,2,-10');
  assert.deepEqual(lons(pts), [-2, -1, 0, 1, 2]);
  assert.equal(pts.length, 5 * 11);
  assert.equal(gridOf(closed, '-180,-20,180,-10').length, 360 * 11);
  // ... and counted once: 6 columns x 15 rows fit a budget of 100 at full density.
  assert.equal(gridOf(closed, '0,-22,5,-8', '100').length, 6 * 15);
  // The 0 meridian stays on the lattice at a coarse stride, wherever the box starts.
  for (const bbox of ['100,-25,400,-5', '170,-25,370,-5']) assert.ok(lons(gridOf(closed, bbox, '100')).includes(0), bbox);
});

test('gribLatticeWindows: a second window only for a grid of all longitudes', () => {
  const g = { ni: 360, nj: 21, lat0: -25, lon0: -180, di: 1, dj: 1, globalLon: true };
  const cols = (grid: typeof g, west: number, east: number) =>
    gribLatticeWindows(grid, { west, east, south: -20, north: -10 }).map((w) => [w.iMin, w.iMax]);
  assert.deepEqual(cols(g, 175, 185), [
    [0, 5],
    [355, 359],
  ]);
  assert.deepEqual(cols(g, -179, -170), [[1, 10]]);
  assert.deepEqual(cols(g, 0, 10), [[180, 190]]);
  assert.deepEqual(cols(g, -180, 180), [[0, 359]]);
  assert.deepEqual(cols(g, 154.8, 514.8), [[0, 359]]);
  const closed = { ...g, lon0: 0, ni: 361 };
  assert.deepEqual(cols(closed, 0, 5), [[0, 5]]);
  assert.deepEqual(cols(closed, -180, 180), [[0, 359]]);
  // Nearly a full turn: the rounded-out edges of the two windows do not overlap.
  assert.deepEqual(cols({ ...g, lon0: 0 }, 10.7, 369.2), [
    [10, 359],
    [0, 9],
  ]);
  assert.deepEqual(cols({ ...g, lon0: 0 }, -169.3, 189.2), [
    [0, 190],
    [191, 359],
  ]);
  // A spacing that does not divide 360: the last column (359.8) is a meridian of its own.
  assert.deepEqual(cols({ ...g, lon0: 0, di: 0.7, ni: 515 }, -180, 180), [[0, 514]]);
  assert.deepEqual(cols({ ...g, lon0: 0, di: 0.7, ni: 514 }, -180, 180), [[0, 513]]);
  assert.deepEqual(cols({ ...g, lon0: 0, di: 0.083333, ni: 4321 }, -180, 180), [[0, 4319]]);
  assert.deepEqual(cols(closed, -5, 5), [
    [0, 5],
    [355, 359],
  ]);
  assert.deepEqual(cols(closed, 170, 365), [
    [170, 359],
    [0, 5],
  ]);
  assert.deepEqual(cols({ ...g, lon0: 170, ni: 21, globalLon: false }, 175, 185), [[5, 15]]);
  assert.deepEqual(cols({ ...g, lon0: 20, ni: 21, globalLon: false }, 175, 185), []);
});

test('bbox edges at ±180 name the same meridian', () => {
  const state = stateOf({ data: legacy, utcef, grib: grib(uvFields(-25, 170, 1, 21)) });
  for (const [a, b] of [
    ['180,-20,-175,-10', '-180,-20,-175,-10'],
    ['175,-20,-180,-10', '175,-20,180,-10'],
  ]) {
    const st = get(state, '/stations', { bbox: a });
    assert.ok(st.length > 0);
    assert.deepEqual(st, get(state, '/stations', { bbox: b }));
    const pts = gridOf(state, a);
    assert.ok(pts.length > 0);
    assert.deepEqual(pts, gridOf(state, b));
  }
});

test('boxes that stay a 400', () => {
  const state = stateOf({ data: legacy, utcef });
  for (const bbox of [
    '175,-20,175,-10', // west == east
    '180,-20,-180,-10', // the same meridian
    '180,-20,180,-10',
    '-180,-20,-180,-10',
    '185,-20,175,-10', // reversed, outside -180..180
    '185,-20,-175,-10',
    '175,-20,-185,-10',
    '175,-20,-182,-10', // 178 once wrapped, but east is outside -180..180
    '175,-10,-175,-20', // south > north
    '175,-10,-175,-10',
    '175,-20,-175',
    '10,-20,,-10', // an empty value is not a crossing to 0
    ',-20,-10,-10',
  ]) {
    for (const route of ['/stations', '/grid']) {
      const r = call(state, route, { bbox, time: gridTime });
      assert.equal(r.code, 400, `${route} ${bbox}`);
      assert.match(r.body.error, /^bbox /);
    }
  }
});
