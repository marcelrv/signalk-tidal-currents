// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The in-process `tidalCurrentsS100.s104Levels` (src/s100S104Levels.ts, the stub in src/api.ts, the handle in
 * src/currentsS100Api.ts). Synthetic GRIB2 water-level files in a temp `waterlevel/` folder; no writer, no network.
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { ApiState } from '../dist/api.js';
import { parseBboxWrap } from '../dist/bbox.js';
import { CurrentsApiError } from '../dist/currentsApi.js';
import { createS100Api } from '../dist/currentsS100Api.js';
import { WaterLevelData, runOfField } from '../dist/gribwaterlevel.js';
import { waterLevelRunOf, waterLevelSeriesMtime, waterLevelSourcesOf } from '../dist/s100Coverage.js';
import { S100_DEFAULT_BUDGET } from '../dist/s100Sample.js';
import { sampleS104Grid } from '../dist/s100SampleLevel.js';
import { parseS104Query, s104Contributing } from '../dist/s100S104.js';
import { runS104Levels } from '../dist/s100S104Levels.js';
import { S104_PRECISION } from '../dist/s100Types.js';
import { createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { loadWaterLevelStore } from '../dist/waterLevelStore.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { HOUR, ROOT, T0, fld } from './grid-testutil.js';

// ── Fixtures ──

interface LevelOpts {
  n?: number;
  d?: number;
  la1?: number;
  lo1?: number;
  /** GRIB reference time (default T0) and its significance (default 1, start of forecast). */
  refTime?: number;
  refSignificance?: number;
}
/** One water-level field (discipline 10, category 3, parameter 1) per forecast hour on an n x n grid, `value` uniform or per node (NaN = land). */
function levels(hours: number[], value: number | number[] | ((h: number) => number | number[]), o: LevelOpts = {}): EncodeField[] {
  const n = o.n ?? 5;
  return hours.map((h) => {
    const v = typeof value === 'function' ? value(h) : value;
    const f = fld(1, 0, o.la1 ?? 52.9, o.lo1 ?? 4.9, o.d ?? 0.1, n, h, o.refTime ?? T0);
    return {
      ...f,
      category: 3,
      decScale: 3,
      values: Array.isArray(v) ? v : new Array(n * n).fill(v),
      ...(o.refSignificance !== undefined ? { refSignificance: o.refSignificance } : {}),
    };
  });
}

function dataDirOf(files: Record<string, EncodeField[]>): string {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'lv-'));
  for (const [rel, fields] of Object.entries(files)) {
    const target = path.join(dataDir, 'waterlevel', rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, encodeGrib2File(fields));
  }
  return dataDir;
}
const SEP = `datum/s-1/B_sep_native_lat_${'a'.repeat(12)}.grb2`;

const stateOf = (dataDir: string | null, extra: Partial<ApiState> = {}): ApiState => ({
  data: null,
  error: null,
  preferGrib: true,
  waterLevel: dataDir ? createWaterLevelHolder(dataDir, '') : null,
  ...extra,
});
const load = (dataDir: string): WaterLevelData => loadWaterLevelStore(dataDir, '')!;

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const T = (hours: number): string => iso(T0 + hours * HOUR);
const apiOf = (state: ApiState) => createS100Api(state, () => true);
const IN_BOX: [number, number] = [5.12, 53.13];

async function rejects(p: Promise<unknown>): Promise<CurrentsApiError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof CurrentsApiError, `a CurrentsApiError, got ${String(e)}`);
    return e;
  }
  return assert.fail('expected a rejection');
}

/** A msl file with the FINEST grid and a lat file with a coarser one, both over the box; a mllw file elsewhere. */
function mixedDir(): string {
  return dataDirOf({
    'A_wl_msl.grb2': levels([0, 1, 2, 3], 1, { n: 9, d: 0.05, la1: 52.9, lo1: 4.9 }),
    'B_wl_lat.grb2': levels([0, 1, 2, 3], 2, { n: 5, d: 0.1 }),
    'C_wl_mllw.grb2': levels([0, 1, 2, 3], 3, { n: 5, d: 0.1, la1: 40, lo1: 30 }),
  });
}

// ── Contract ──

test('capabilities: present, deep-frozen, and the handle stays apiVersion 1', () => {
  const api = apiOf(stateOf(null));
  assert.equal(api.apiVersion, 1);
  assert.deepEqual(api.capabilities, {
    s104: { opts: ['step'] },
    s104Levels: { opts: ['verticalDatum', 'signal', 'step'], fields: ['node', 'via', 'etag', 'issued'] },
  });
  assert.ok(Object.isFrozen(api.capabilities));
  assert.ok(Object.isFrozen(api.capabilities.s104Levels));
  assert.ok(Object.isFrozen(api.capabilities.s104Levels.opts));
  assert.ok(Object.isFrozen(api.capabilities.s104Levels.fields));
  assert.equal(typeof api.s104Levels, 'function');
});

test('validation: points, times and verticalDatum are refused with a 400', async () => {
  const api = apiOf(stateOf(mixedDir()));
  const ok: [number, number][] = [IN_BOX];
  const holey = [IN_BOX, IN_BOX, IN_BOX];
  delete holey[1];
  const cases: Array<[string, () => Promise<unknown>]> = [
    ['points not an array', () => api.s104Levels('x' as never, T(0), T(1))],
    ['no points', () => api.s104Levels([], T(0), T(1))],
    ['an entry that is no array', () => api.s104Levels([5 as never], T(0), T(1))],
    ['an entry of three numbers', () => api.s104Levels([[1, 2, 3] as never], T(0), T(1))],
    ['NaN', () => api.s104Levels([[NaN, 1]], T(0), T(1))],
    ['Infinity', () => api.s104Levels([[1, Infinity]], T(0), T(1))],
    ['a string coordinate', () => api.s104Levels([['1', 2] as never], T(0), T(1))],
    ['lon above 180', () => api.s104Levels([[180.1, 0]], T(0), T(1))],
    ['lon below -180', () => api.s104Levels([[-181, 0]], T(0), T(1))],
    ['lat above 90', () => api.s104Levels([[0, 90.5]], T(0), T(1))],
    ['a sparse array', () => api.s104Levels(new Array(3) as never, T(0), T(1))],
    ['a hole between points', () => api.s104Levels(holey as never, T(0), T(1))],
    ['no start', () => api.s104Levels(ok, undefined as never, T(1))],
    ['no end', () => api.s104Levels(ok, T(0), undefined as never)],
    ['unparseable start', () => api.s104Levels(ok, 'yesterday', T(1))],
    ['unparseable end', () => api.s104Levels(ok, T(0), '2026-02-30T00:00:00Z')],
    ['end before start', () => api.s104Levels(ok, T(2), T(1))],
    ['verticalDatum negative', () => api.s104Levels(ok, T(0), T(1), { verticalDatum: -1 })],
    ['verticalDatum fractional', () => api.s104Levels(ok, T(0), T(1), { verticalDatum: 2.5 })],
    ['verticalDatum a string', () => api.s104Levels(ok, T(0), T(1), { verticalDatum: '23' as never })],
    ['verticalDatum not a servable code', () => api.s104Levels(ok, T(0), T(1), { verticalDatum: 99 })],
  ];
  for (const [what, call] of cases) assert.equal((await rejects(call())).status, 400, what);
  // Every code the plugin can serve is accepted (3, 12, 23).
  for (const verticalDatum of [3, 12, 23]) await api.s104Levels(ok, T(0), T(1), { verticalDatum });
  const tooMany = await rejects(
    api.s104Levels(
      Array.from({ length: 401 }, () => IN_BOX),
      T(0),
      T(1),
    ),
  );
  assert.equal(tooMany.status, 400);
  assert.equal((tooMany.body as any).limit, 400);
  assert.equal((await rejects(api.s104Levels([], T(0), T(1)))).status, 400);
  const full = await api.s104Levels(
    Array.from({ length: 400 }, () => IN_BOX),
    T(0),
    T(1),
  );
  assert.equal(full.points.length, 400);
});

// ── Values ──

test('order, count, `at` echo, node, ISO times, rounding and the source description', async () => {
  const value = (h: number): number[] => Array.from({ length: 25 }, (_, k) => 1.2345 + 0.01 * k + 0.1 * h);
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2, 3], value) });
  const api = apiOf(stateOf(dir));
  const pts: [number, number][] = [IN_BOX, [50, 10], [5.3, 53.3]];
  const r = await api.s104Levels(pts, T(1), T(2));
  assert.match(r.etag, /^s104l-[0-9a-f]{20}$/);
  assert.equal(r.points.length, 3);
  assert.deepEqual(
    r.points.map((p) => p.at),
    pts,
  );
  assert.notEqual(r.points[0].at, pts[0], 'a new array');
  assert.equal(r.points[1].source, null);
  assert.deepEqual([r.points[1].times, r.points[1].heights, 'node' in r.points[1]], [[], [], false]);
  const p = r.points[0];
  assert.equal(p.source, 'wl:A_wl_lat.grb2');
  // (5.12, 53.13): nearest node (5.1, 53.1) = i 2, j 2.
  assert.ok(Math.abs(p.node![0] - 5.1) < 1e-9 && Math.abs(p.node![1] - 53.1) < 1e-9, JSON.stringify(p.node));
  assert.deepEqual(p.times, [T(1), T(2)], 'in the window; the edges are slots');
  const k = 2 * 5 + 2;
  p.heights.forEach((h, i) => {
    const raw = load(dir).series[0].slots[1 + i].values[k];
    const steps = Math.round(raw / S104_PRECISION);
    assert.equal(h, Number((steps * S104_PRECISION).toFixed(2)));
    assert.equal(Math.fround(h!), Math.fround(steps * S104_PRECISION), 'the file float32 of the same value');
  });
  // The window adds one bracketing slot on each side.
  const wide = await api.s104Levels([IN_BOX], new Date(T0 + 1.5 * HOUR).toISOString(), new Date(T0 + 2.5 * HOUR).toISOString());
  assert.deepEqual(wide.points[0].times, [T(1), T(2), T(3)]);

  const data = load(dir);
  const [src] = waterLevelSourcesOf(data, parseBboxWrap('4,52,6,54') as never);
  assert.equal(r.sources.length, 1);
  assert.deepEqual(r.sources[0], {
    id: 'wl:A_wl_lat.grb2',
    dataDynamicity: 5,
    s100VerticalDatum: 23,
    servedDatum: 'lat',
    datumValidated: false,
    etag: src.etag,
    issued: T(0), // the GRIB reference time (the model run), not the file time
  });
  const mtime = Math.floor(waterLevelSeriesMtime(data, data.series[0])!);
  // isoUtc: whole milliseconds, never a trailing '.000Z'.
  assert.equal(r.issued, mtime % 1000 === 0 ? new Date(mtime).toISOString().replace('.000Z', 'Z') : new Date(mtime).toISOString());
  assert.doesNotMatch(r.issued!, /\.000Z$/);
});

test('LWD is code 24 with its name; two lakes keep their own source; another datum never returns it', async () => {
  const dir = dataDirOf({
    'erie_wl_lwd.grb2': levels([0, 1], 0.5),
    'huron_wl_lwd.grb2': levels([0, 1], 0.2, { la1: 60 }),
  });
  const api = apiOf(stateOf(dir));
  const pts: [number, number][] = [IN_BOX, [5.12, 60.13]];
  for (const opts of [{}, { verticalDatum: 24 }]) {
    const r = await api.s104Levels(pts, T(0), T(1), opts);
    assert.deepEqual(
      r.sources.map((s) => [s.id, s.s100VerticalDatum, s.servedDatum]),
      [
        ['wl:erie_wl_lwd.grb2', 24, 'lwd'],
        ['wl:huron_wl_lwd.grb2', 24, 'lwd'],
      ],
    );
    assert.deepEqual(
      r.points.map((p) => [p.source, p.heights]),
      [
        ['wl:erie_wl_lwd.grb2', [0.5, 0.5]],
        ['wl:huron_wl_lwd.grb2', [0.2, 0.2]],
      ],
    );
  }
  for (const verticalDatum of [3, 12, 23, 44]) {
    const r = await api.s104Levels(pts, T(0), T(1), { verticalDatum });
    assert.deepEqual([r.sources, r.points.map((p) => p.source)], [[], [null, null]], String(verticalDatum));
  }
});

test('a separation grid shows as `via`, exactly as /coverage has it', async () => {
  const dir = dataDirOf({
    'B/B_wl_native.grb2': levels([0, 1], 1),
    [SEP]: levels([0], 0.5),
  });
  const r = await apiOf(stateOf(dir)).s104Levels([IN_BOX], T(0), T(1));
  const [cov] = waterLevelSourcesOf(load(dir), parseBboxWrap('4,52,6,54') as never);
  assert.deepEqual(r.sources[0].via, { toDatum: 'lat', grid: SEP });
  assert.deepEqual(r.sources[0].via, (cov as any).served.via);
  assert.equal(r.sources[0].servedDatum, 'lat');
  assert.equal(r.sources[0].etag, cov.etag);
  assert.deepEqual(r.points[0].heights, [1.5, 1.5]);
});

test('the nearest VALUED corner answers: a land corner is skipped, a land cell has no source', async () => {
  const land =
    (k: number[]): ((h: number) => number[]) =>
    (h) =>
      Array.from({ length: 25 }, (_, i) => (k.includes(i) ? NaN : 1 + 0.01 * i + h));
  // Node (i 2, j 2) = (5.1, 53.1) is land. Cell (i 3..4, j 3..4) is all land.
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], land([12, 18, 19, 23, 24])) });
  const api = apiOf(stateOf(dir));
  const r = await api.s104Levels(
    [
      [5.11, 53.11],
      [5.1, 53.1],
      [5.35, 53.35],
      [5.31, 53.31],
    ],
    T(0),
    T(1),
  );
  // Nearest valued neighbour of the land node: the east one (lon is shorter at this latitude).
  assert.ok(Math.abs(r.points[0].node![0] - 5.2) < 1e-9 && Math.abs(r.points[0].node![1] - 53.1) < 1e-9, JSON.stringify(r.points[0].node));
  assert.deepEqual(r.points[0].heights, [1.13, 2.13]);
  assert.notDeepEqual(r.points[1].node, [5.1, 53.1], 'on the land node itself: a valued neighbour, never the land node');
  assert.notEqual(r.points[1].heights[0], null);
  // (5.35, 53.35) is outside the 4.9..5.3 grid; (5.31, 53.31) too.
  assert.equal(r.points[2].source, null);
  assert.equal(r.points[3].source, null);
  const edge = await api.s104Levels(
    [
      [5.25, 53.25],
      [5.3, 53.3],
    ],
    T(0),
    T(1),
  );
  // Cell (i 3..4, j 3..4): corners 18 19 23 24 are land except nothing valued -> null; the cell below has valid corners.
  assert.equal(edge.points[0].source, null, 'a cell whose corners are all land');
  assert.equal(edge.points[1].source, null, 'the corner node itself is land');
});

/** Runs `s104Levels` and compares every answered point with the /s104 sampler (contributing series of a box covering the group). */
async function equalsS104(dir: string, pts: [number, number][], start: number, end: number, bbox = '4.5,52.5,6,54') {
  const data = load(dir);
  const c = s104Contributing(data, parseS104Query({ bbox, start: iso(start), end: iso(end) }, T0) as never) as any;
  assert.ok(!('status' in c), JSON.stringify(c));
  const s104 = await sampleS104Grid({
    box: parseBboxWrap(bbox) as never,
    start,
    end,
    series: c.series,
    ids: data.seriesIds,
    verticalDatum: c.verticalDatum,
    owned: c.owned,
  });
  const r = await apiOf(stateOf(dir)).s104Levels(pts, iso(start), iso(end));
  let compared = 0;
  const bySource = new Set<string>();
  const col = (inst: any, lon: number): number => Math.round(((((lon - inst.grid.origin[0]) % 360) + 360) % 360) / inst.grid.spacing[0]);
  r.points.forEach((p, i) => {
    if (!p.source) return;
    bySource.add(p.source);
    const [lon, lat] = p.node!;
    const hit = s104.instances.map((inst, n) => ({ inst, n })).filter(({ inst }) => inst.datasetId === p.source);
    assert.ok(hit.length > 0 || p.heights.every((h) => h === null), `point ${i}: an instance for ${p.source}`);
    const found = hit.find(({ inst }) => {
      const rr = Math.round((lat - inst.grid.origin[1]) / inst.grid.spacing[1]);
      return col(inst, lon) < inst.grid.columns && rr >= 0 && rr < inst.grid.rows;
    });
    assert.ok(found, `point ${i} node ${p.node}`);
    const { inst, n } = found!;
    const cc = col(inst, lon);
    const rr = Math.round((lat - inst.grid.origin[1]) / inst.grid.spacing[1]);
    assert.deepEqual(
      p.times,
      inst.times.map((t) => iso(t)),
    );
    inst.times.forEach((_, ti) => {
      const v = s104.values[n].heights[ti][rr * inst.grid.columns + cc];
      if (Number.isNaN(v)) assert.equal(p.heights[ti], null, `point ${i} t=${ti} FILL`);
      else {
        assert.notEqual(p.heights[ti], null, `point ${i} t=${ti}`);
        assert.equal(Math.fround(p.heights[ti]!), Math.fround(Math.round(v / S104_PRECISION) * S104_PRECISION), `point ${i} t=${ti}`);
        compared++;
      }
    });
  });
  return { r, compared, bySource };
}

test('equals /s104: same nodes, times and heights incl. the FILL of an owned node, merged', async () => {
  // H: fine, slots 0..2 h, with land. L: coarse, slots 0..6 h. Both lat: one group, H first. Points are everywhere in the box.
  const holes = (h: number): number[] =>
    Array.from({ length: 81 }, (_, k) => (k % 7 === 3 || (k > 40 && k < 46) ? NaN : 1 + 0.003 * k + 0.1 * h));
  const dir = dataDirOf({
    'H_wl_lat.grb2': levels([0, 1, 2], holes, { n: 9, d: 0.05, la1: 52.9, lo1: 4.9 }),
    'L_wl_lat.grb2': levels(
      [0, 1, 2, 3, 4, 5, 6],
      (h) => Array.from({ length: 49 }, (_, k) => (k === 24 ? NaN : 2 + 0.002 * k + 0.1 * h)),
      { n: 7, d: 0.1, la1: 52.8, lo1: 4.8 },
    ),
  });
  const pts: [number, number][] = [];
  for (let la = 52.77; la < 53.45; la += 0.037)
    for (let lo = 4.77; lo < 5.45; lo += 0.041) pts.push([Number(lo.toFixed(4)), Number(la.toFixed(4))]);
  const { r, compared, bySource } = await equalsS104(dir, pts, T0, T0 + 6 * HOUR);
  assert.ok(compared > 200, `compared ${compared} values`);
  assert.deepEqual([...bySource].sort(), ['wl:H_wl_lat.grb2', 'wl:L_wl_lat.grb2'], 'both sources answer some points');
  // Ownership shows as nulls in at least one point (a node that a higher series owns at some times).
  assert.ok(
    r.points.some((p) => p.heights.includes(null) && p.heights.some((h) => h !== null)),
    'a partly owned point',
  );
  assert.deepEqual(
    r.sources.map((s) => s.id),
    ['wl:H_wl_lat.grb2', 'wl:L_wl_lat.grb2'],
    'group order',
  );
});

// ── Datum groups ──

test('ONE datum group answers: lat by default, verticalDatum picks another, a point the group misses stays null', async () => {
  const api = apiOf(stateOf(mixedDir()));
  const far: [number, number] = [30.2, 40.2]; // only the mllw file covers it
  const r = await api.s104Levels([IN_BOX, far], T(0), T(3));
  assert.deepEqual(
    r.sources.map((s) => [s.id, s.s100VerticalDatum]),
    [['wl:B_wl_lat.grb2', 23]],
  );
  assert.equal(r.points[0].source, 'wl:B_wl_lat.grb2');
  assert.equal(r.points[1].source, null, 'never mixed: mllw does not fill in for the lat group');
  assert.deepEqual(r.points[0].heights, [2, 2, 2, 2]);
  const msl = await api.s104Levels([IN_BOX, far], T(0), T(3), { verticalDatum: 3 });
  assert.deepEqual(
    msl.sources.map((s) => [s.id, s.servedDatum]),
    [['wl:A_wl_msl.grb2', 'msl']],
  );
  assert.deepEqual(msl.points[0].heights, [1, 1, 1, 1]);
  const mllw = await api.s104Levels([IN_BOX, far], T(0), T(3), { verticalDatum: 12 });
  assert.deepEqual([mllw.points[0].source, mllw.points[1].source], [null, 'wl:C_wl_mllw.grb2']);
  // The default group is the first one in which SOME point gets a source (here lat has none for `far` alone).
  const onlyFar = await api.s104Levels([far], T(0), T(3));
  assert.equal(onlyFar.points[0].source, 'wl:C_wl_mllw.grb2');
  assert.notEqual(r.etag, msl.etag);
});

test('a datum with no data, no water level at all, or no points covered: 200 with sources [] and every point null', async () => {
  const empty = (r: Awaited<ReturnType<ReturnType<typeof apiOf>['s104Levels']>>, n: number): void => {
    assert.deepEqual(r.sources, []);
    assert.equal(r.issued, null);
    assert.match(r.etag, /^s104l-[0-9a-f]{20}$/);
    assert.equal(r.points.length, n);
    for (const p of r.points) assert.deepEqual([p.source, p.times, p.heights, 'node' in p], [null, [], [], false]);
  };
  // No water level holder at all.
  empty(await apiOf(stateOf(null)).s104Levels([IN_BOX, [1, 1]], T(0), T(1)), 2);
  // A data dir without a waterlevel folder.
  empty(await apiOf(stateOf(fs.mkdtempSync(path.join(ROOT, 'lv-none-')))).s104Levels([IN_BOX], T(0), T(1)), 1);
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], 1) });
  empty(await apiOf(stateOf(dir)).s104Levels([IN_BOX], T(0), T(1), { verticalDatum: 3 }), 1);
  // Window outside the data (more than the slack after the last slot) and a point outside every grid.
  empty(await apiOf(stateOf(dir)).s104Levels([[0, 0]], T(0), T(1)), 1);
});

test('the window bracket: a window that ends on the last slot keeps it, one after the data has no source', async () => {
  const api = apiOf(stateOf(dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2], 1) })));
  assert.deepEqual((await api.s104Levels([IN_BOX], T(2), T(3))).points[0].times, [T(2)]);
  const after = await api.s104Levels([IN_BOX], T(10), T(11));
  assert.deepEqual([after.points[0].source, after.sources], [null, []]);
});

// ── Caps ──

test('points are capped at 400 (400 with the limit); over 1000 distinct times is a 413 with a VERIFIED suggestion', async () => {
  const hours = Array.from({ length: 1100 }, (_, i) => i);
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels(hours, 1, { n: 2, d: 0.1, la1: 53, lo1: 5 }) });
  const api = apiOf(stateOf(dir));
  const p: [number, number][] = [[5.05, 53.05]];
  const ok = await api.s104Levels(p, T(0), T(999));
  assert.equal(ok.points[0].times.length, 1000, 'exactly 1000 times fits');
  const e = await rejects(api.s104Levels(p, T(0), T(1099)));
  assert.equal(e.status, 413);
  const body = e.body as any;
  assert.equal(body.limit, 1000);
  assert.ok(typeof body.error === 'string');
  assert.ok(body.suggestion.end >= T(0));
  const again = await api.s104Levels(p, T(0), body.suggestion.end);
  assert.ok(again.points[0].times.length <= 1000);
  assert.ok(again.points[0].times.length > 900, 'the suggestion is the latest end that fits, not a coarse guess');
  assert.equal(again.points[0].times.at(-1), body.suggestion.end);
  // The suggestion is the last one that fits: the next slot is over.
  const next = iso(Date.parse(body.suggestion.end) + HOUR);
  assert.equal((await rejects(api.s104Levels(p, T(0), next))).status, 413);
});

// ── Etag ──

test('the etag is stable for the same request, and changes with the request and with a source change', async () => {
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2], 1) });
  const api = apiOf(stateOf(dir));
  const a = await api.s104Levels([IN_BOX], T(0), T(2));
  assert.equal((await api.s104Levels([IN_BOX], T(0), T(2))).etag, a.etag);
  assert.equal((await apiOf(stateOf(dir)).s104Levels([IN_BOX], T(0), T(2))).etag, a.etag, 'a fresh load of the same files');
  for (const other of [
    () => api.s104Levels([IN_BOX], T(0), T(1)),
    () => api.s104Levels([IN_BOX], T(1), T(2)),
    () => api.s104Levels([[5.2, 53.2]], T(0), T(2)),
    () => api.s104Levels([IN_BOX, IN_BOX], T(0), T(2)),
    () => api.s104Levels([IN_BOX], T(0), T(2), { verticalDatum: 23 }),
  ])
    assert.notEqual((await other()).etag, a.etag);
  // The file is replaced (same size, new mtime and values): the source etag, and with it the answer's, moves.
  const file = path.join(dir, 'waterlevel', 'A_wl_lat.grb2');
  fs.writeFileSync(file, encodeGrib2File(levels([0, 1, 2], 1.5)));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  const b = await apiOf(stateOf(dir)).s104Levels([IN_BOX], T(0), T(2));
  assert.notEqual(b.etag, a.etag);
  assert.notEqual(b.sources[0].etag, a.sources[0].etag);
  assert.deepEqual(b.points[0].heights, [1.5, 1.5, 1.5]);
});

// ── Lifecycle ──

test('stop and restart: a stopped plugin, one that stops during the load, or restarts (a new holder) during it, is a 503', async () => {
  const dir = mixedDir();
  let running = false;
  const stopped = createS100Api(stateOf(dir), () => running);
  assert.equal((await rejects(stopped.s104Levels([IN_BOX], T(0), T(1)))).status, 503);

  // The holder's load is slow; the plugin stops while it runs.
  const slow = (inner: ReturnType<typeof createWaterLevelHolder>, ms = 30): ReturnType<typeof createWaterLevelHolder> => ({
    get: async () => {
      await new Promise((r) => setTimeout(r, ms));
      return inner.get();
    },
    invalidate: () => inner.invalidate(),
  });
  running = true;
  const st = stateOf(null, { waterLevel: slow(createWaterLevelHolder(dir, '')) });
  const api = createS100Api(st, () => running);
  const p1 = api.s104Levels([IN_BOX], T(0), T(1));
  running = false;
  const e1 = await rejects(p1);
  assert.deepEqual([e1.status, (e1.body as any).error], [503, 'signalk-tidal-currents is not running']);

  // Stop + start: the live flag is true again, but the holder it started with was replaced.
  running = true;
  const p2 = api.s104Levels([IN_BOX], T(0), T(1));
  await new Promise((r) => setTimeout(r, 10)); // the call has captured its holder and waits in its load
  st.waterLevel = createWaterLevelHolder(dir, '');
  assert.equal((await rejects(p2)).status, 503);
  assert.equal(
    (await api.s104Levels([IN_BOX], T(0), T(1))).points[0].source,
    'wl:B_wl_lat.grb2',
    'the next call runs against the new holder',
  );
});

test('an aborted signal rejects with an AbortError (before, and during the load), not a CurrentsApiError', async () => {
  const dir = mixedDir();
  const ac = new AbortController();
  ac.abort();
  const api = apiOf(stateOf(dir));
  await assert.rejects(
    api.s104Levels([IN_BOX], T(0), T(1), { signal: ac.signal }),
    (e: Error) => e.name === 'AbortError' && !(e instanceof CurrentsApiError),
  );
  const inner = createWaterLevelHolder(dir, '');
  const during = new AbortController();
  const slowState = stateOf(null, {
    waterLevel: {
      get: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return inner.get();
      },
      invalidate: () => undefined,
    },
  });
  const p = createS100Api(slowState, () => true).s104Levels([IN_BOX], T(0), T(1), { signal: during.signal });
  during.abort();
  await assert.rejects(p, (e: Error) => e.name === 'AbortError');
});

test('the work is time-sliced: timers and immediates run during a big call, and the answer is the same as without slicing', async () => {
  const hours = Array.from({ length: 300 }, (_, i) => i);
  const dir = dataDirOf({
    'H_wl_lat.grb2': levels(hours, (h) => Array.from({ length: 81 }, (_, k) => 1 + 0.001 * k + 0.001 * h), { n: 9, d: 0.05 }),
    'L_wl_lat.grb2': levels(hours, 2, { n: 5, d: 0.1 }),
  });
  const st = stateOf(dir);
  await st.waterLevel!.get();
  const pts: [number, number][] = Array.from({ length: 400 }, (_, i) => [4.95 + (i % 20) * 0.015, 52.95 + Math.floor(i / 20) * 0.015]);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  let immediates = 0;
  let spin = true;
  const loop = (): void => {
    if (!spin) return;
    immediates++;
    setImmediate(loop);
  };
  setImmediate(loop);
  let sliced: Awaited<ReturnType<typeof runS104Levels>>;
  try {
    sliced = await runS104Levels(st, pts, T(0), T(299), {}, () => true, { yieldMs: 0 });
  } finally {
    spin = false;
    clearInterval(timer);
  }
  assert.equal(sliced.points.length, 400);
  assert.equal(sliced.points[0].times.length, 300);
  assert.ok(immediates > 50, `immediates ran during the call (${immediates})`);
  assert.ok(ticks > 0, 'a timer ran during the call');
  const plain = await runS104Levels(st, pts, T(0), T(299), {}, () => true, { yieldMs: 1e9 });
  assert.deepEqual(plain, sliced);
  assert.ok(400 * 300 < S100_DEFAULT_BUDGET);
});

test('equals /s104 for a window past the last slot of a higher series: it does not shadow the bracketing slot (only contributors shadow)', async () => {
  const dir = dataDirOf({
    'H_wl_lat.grb2': levels([0, 1, 2], 1, { n: 9, d: 0.05, la1: 52.9, lo1: 4.9 }),
    'L_wl_lat.grb2': levels([0, 1, 2, 3, 4, 5, 6], 2, { n: 5, d: 0.1, la1: 52.9, lo1: 4.9 }),
  });
  const pts: [number, number][] = [
    [5.1, 53.1],
    [5.12, 53.14],
    [5.2, 53.2],
  ];
  const { r, compared } = await equalsS104(dir, pts, T0 + 2.5 * HOUR, T0 + 5 * HOUR);
  assert.deepEqual(r.points[0].heights, [2, 2, 2, 2]);
  assert.deepEqual(r.points[0].times, [T(2), T(3), T(4), T(5)]);
  assert.equal(compared, 12);
  // A window that does reach H: H shadows L where it has a value.
  const early = await equalsS104(dir, pts, T0, T0 + 5 * HOUR);
  assert.equal(early.r.points[0].source, 'wl:H_wl_lat.grb2');
});

test('equals /s104 across +-180: points on both sides of the antimeridian, nodes at -180..180, owned by a higher series', async () => {
  const dir = dataDirOf({
    'H_wl_lat.grb2': levels([0, 1, 2], (h) => Array.from({ length: 81 }, (_, k) => (k % 11 === 4 ? NaN : 1 + 0.003 * k + 0.1 * h)), {
      n: 9,
      d: 0.05,
      la1: 10,
      lo1: 179.8,
    }),
    'L_wl_lat.grb2': levels([0, 1, 2, 3, 4], (h) => Array.from({ length: 49 }, (_, k) => 2 + 0.002 * k + 0.1 * h), {
      n: 7,
      d: 0.1,
      la1: 9.9,
      lo1: 179.6,
    }),
  });
  const pts: [number, number][] = [
    [179.85, 10.15],
    [-179.95, 10.15],
    [-179.85, 10.25],
    [179.95, 10.35],
    [180, 10.2],
    [-180, 10.2],
    [-179.85, 9.95],
    [179.62, 9.95],
  ];
  const { r, compared } = await equalsS104(dir, pts, T0, T0 + 4 * HOUR, '179,9,-179,11.5');
  assert.ok(compared > 20, `compared ${compared}`);
  assert.ok(r.points.every((p) => p.source !== null));
  for (const p of r.points) assert.ok(p.node![0] >= -180 && p.node![0] < 180, `node lon ${p.node![0]}`);
  assert.deepEqual(r.points[4].node, r.points[5].node, '180 and -180 are the same meridian');
});

test('a grid stored 0..360 inclusive answers from the column the file keeps, not the duplicate wrap column', async () => {
  // lon 0, 60, ... 360 (7 columns, 360 = 0), lat 0, 5, 10. Column 6 holds a different value than column 0.
  const f: EncodeField = {
    ...fld(1, 0, 0, 0, 5, 3, 0),
    category: 3,
    decScale: 3,
    dLat: 5,
    dLon: 60,
    ni: 7,
    nj: 3,
    values: Array.from({ length: 21 }, (_, k) => (k % 7 === 6 ? 9 : 1 + 0.1 * (k % 7))),
  };
  const dir = dataDirOf({ 'G_wl_lat.grb2': [f] });
  const r = await apiOf(stateOf(dir)).s104Levels(
    [
      [-5, 4],
      [-1, 6],
    ],
    T(0),
    T(0),
  );
  for (const p of r.points) {
    assert.deepEqual(p.node, [0, 5], 'the kept column (lon 0), never the duplicate 360');
    assert.equal(p.heights[0], 1);
  }
});

test('a stop, a restart or an abort DURING the time-sliced computation is a 503 / AbortError', async () => {
  const hours = Array.from({ length: 200 }, (_, i) => i);
  const dir = dataDirOf({ 'H_wl_lat.grb2': levels(hours, 1, { n: 9, d: 0.05 }) });
  const pts: [number, number][] = Array.from({ length: 50 }, () => IN_BOX);
  const fresh = async (): Promise<ApiState> => {
    const st = stateOf(dir);
    await st.waterLevel!.get();
    return st;
  };
  const tune = { yieldMs: 0 };
  let running = true;
  const st1 = await fresh();
  const p1 = runS104Levels(st1, pts, T(0), T(199), {}, () => running, tune);
  setImmediate(() => void (running = false));
  const e1 = await rejects(p1);
  assert.equal(e1.status, 503);

  const st2 = await fresh();
  const p2 = runS104Levels(st2, pts, T(0), T(199), {}, () => true, tune);
  setImmediate(() => void (st2.waterLevel = createWaterLevelHolder(dir, '')));
  assert.equal((await rejects(p2)).status, 503);

  const st3 = await fresh();
  const ac = new AbortController();
  const p3 = runS104Levels(st3, pts, T(0), T(199), { signal: ac.signal }, () => true, tune);
  setImmediate(() => ac.abort());
  await assert.rejects(p3, (e: Error) => e.name === 'AbortError' && !(e instanceof CurrentsApiError));
});

test('a restart while the lazy import is pending is a 503, not an answer from the new lifecycle', async () => {
  const dir = mixedDir();
  const st = stateOf(dir);
  const api = apiOf(st);
  const p = api.s104Levels([IN_BOX], T(0), T(1));
  st.waterLevel = createWaterLevelHolder(dir, ''); // before the dynamic import has resolved
  assert.equal((await rejects(p)).status, 503);
  assert.notEqual((await api.s104Levels([IN_BOX], T(0), T(1))).points[0].source, null);
});

test('the request is taken as it was at the call: changing the caller’s points or options afterwards changes nothing', async () => {
  const api = apiOf(stateOf(mixedDir()));
  const pts: [number, number][] = [[IN_BOX[0], IN_BOX[1]]];
  const o: { verticalDatum?: number } = { verticalDatum: 23 };
  const p = api.s104Levels(pts, T(0), T(1), o);
  pts[0][0] = 30.12; // inside the mllw grid
  pts[0][1] = 40.13;
  o.verticalDatum = 12;
  const r = await p;
  assert.deepEqual(r.points[0].at, IN_BOX);
  assert.equal(r.sources.length, 1);
  assert.equal(r.sources[0].s100VerticalDatum, 23);
  assert.equal(r.points[0].heights[0], 2);
});

test('a water-level load that fails after an abort or a stop answers the AbortError / 503; otherwise the 500', async () => {
  const failing = (ms = 20) => ({
    get: async (): Promise<never> => {
      await new Promise((r) => setTimeout(r, ms));
      throw new Error('load failed');
    },
    invalidate: () => undefined,
  });
  const ac = new AbortController();
  const p1 = apiOf(stateOf(null, { waterLevel: failing() as never })).s104Levels([IN_BOX], T(0), T(1), { signal: ac.signal });
  setTimeout(() => ac.abort(), 5); // while the load runs
  await assert.rejects(p1, (e: Error) => e.name === 'AbortError');

  let running = true;
  const p2 = createS100Api(stateOf(null, { waterLevel: failing() as never }), () => running).s104Levels([IN_BOX], T(0), T(1));
  setTimeout(() => (running = false), 5);
  assert.equal((await rejects(p2)).status, 503);

  assert.equal((await rejects(apiOf(stateOf(null, { waterLevel: failing(0) as never })).s104Levels([IN_BOX], T(0), T(1)))).status, 500);
});

test('a higher series valued only in its duplicate 360° column shadows nothing (that column is not in the file)', async () => {
  // H (finer by cell area, so ranked first): lon 0..360 by 60 (column 6 = 360 = column 0), lat 4..6 by 0.1; only column 6 has values.
  const h: EncodeField = {
    ...fld(1, 0, 4, 0, 0.1, 3, 0),
    category: 3,
    decScale: 3,
    dLat: 0.1,
    dLon: 60,
    ni: 7,
    nj: 21,
    values: Array.from({ length: 7 * 21 }, (_, k) => (k % 7 === 6 ? 9 : NaN)),
  };
  // L: nodes at lon 269.5 and 359.5, lat 4..6 by 1.
  const l: EncodeField = {
    ...fld(1, 0, 4, 269.5, 1, 3, 0),
    category: 3,
    decScale: 3,
    dLat: 1,
    dLon: 90,
    ni: 2,
    nj: 3,
    values: new Array(6).fill(2),
  };
  const dir = dataDirOf({ 'H_wl_lat.grb2': [h], 'L_wl_lat.grb2': [l] });
  const data = load(dir);
  assert.equal(data.groups[0].series.length, 2);
  const r = await apiOf(stateOf(dir)).s104Levels([[-0.5, 5]], T(0), T(0));
  assert.deepEqual(r.points[0].node, [-0.5, 5]);
  assert.equal(r.points[0].source, data.seriesIds.get(data.groups[0].series[1]));
  assert.deepEqual(r.points[0].heights, [2]);
});

test('an over-long point list is refused by its length at the call, even when the caller shortens it afterwards', async () => {
  const pts: [number, number][] = Array.from({ length: 401 }, () => [IN_BOX[0], IN_BOX[1]]);
  const p = apiOf(stateOf(mixedDir())).s104Levels(pts, T(0), T(1));
  pts.length = 1;
  const e = await rejects(p);
  assert.equal(e.status, 400);
  assert.match((e.body as any).error, /got 401/);
});

// ── Issue time per source (#42) ──

test('sources[].issued is the GRIB reference time (the model run), not the file time; a copied file keeps it', async () => {
  const run = T0 - 6 * HOUR;
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([6, 7, 8], 1, { refTime: run }) }); // valid T0..T0+2h
  const file = path.join(dir, 'waterlevel', 'A_wl_lat.grb2');
  const old = new Date(Date.UTC(2001, 0, 1));
  fs.utimesSync(file, old, old); // a file time far from the run
  const r = await apiOf(stateOf(dir)).s104Levels([IN_BOX], T(0), T(2));
  assert.equal(r.sources[0].issued, iso(run));
  assert.equal(r.issued, iso(old.getTime()), 'the top-level issued stays the newest file time');

  // The same file copied elsewhere (file time now): the model run does not move.
  const copy = dataDirOf({});
  fs.mkdirSync(path.join(copy, 'waterlevel'), { recursive: true });
  // The bytes written anew (not copyFileSync: Windows keeps the source's file time on a copy).
  fs.writeFileSync(path.join(copy, 'waterlevel', 'A_wl_lat.grb2'), fs.readFileSync(file));
  const c = await apiOf(stateOf(copy)).s104Levels([IN_BOX], T(0), T(2));
  assert.equal(c.sources[0].issued, iso(run));
  assert.ok(Date.parse(c.issued!) > Date.parse(r.issued!) + 365 * 24 * HOUR, 'the file time moved, the run did not');
  assert.equal(c.points[0].heights.length, 3);
  // /coverage gives the same run per source.
  const [cov] = waterLevelSourcesOf(load(copy), parseBboxWrap('4,52,6,54') as never);
  assert.equal(cov.issued, iso(run));
});

test('significance 255 (run unknown): no issued on that source; another source keeps its own', async () => {
  const far: [number, number] = [5.12, 55.13];
  const dir = dataDirOf({
    'A_wl_lat.grb2': levels([0, 1], 1, { refSignificance: 255 }),
    'D_wl_lat.grb2': levels([0, 1], 2, { la1: 54.9, refTime: T0 - HOUR, refSignificance: 0 }), // 0 = analysis: a run too
  });
  const r = await apiOf(stateOf(dir)).s104Levels([IN_BOX, far], T(0), T(1));
  assert.deepEqual(
    r.points.map((p) => p.source),
    ['wl:A_wl_lat.grb2', 'wl:D_wl_lat.grb2'],
  );
  const by = new Map(r.sources.map((s) => [s.id, s]));
  assert.equal('issued' in by.get('wl:A_wl_lat.grb2')!, false, 'unknown: left out, not null and not the file time');
  assert.equal(by.get('wl:D_wl_lat.grb2')!.issued, iso(T0 - HOUR));
  assert.equal(by.get('wl:A_wl_lat.grb2')!.dataDynamicity, 5, 'still a forecast, with an unknown run time');
  assert.notEqual(r.issued, null, 'the top-level file time is still there');
  const cov = new Map(waterLevelSourcesOf(load(dir), parseBboxWrap('4,52,6,56') as never).map((s) => [s.id, s]));
  assert.equal('issued' in cov.get('wl:A_wl_lat.grb2')!, false);
  assert.equal(cov.get('wl:D_wl_lat.grb2')!.issued, iso(T0 - HOUR));
});

test('two runs on one grid: issued is the oldest run among the steps the answer uses', async () => {
  const dir = dataDirOf({
    'old_wl_lat.grb2': levels([6, 7, 8, 9], 1, { refTime: T0 - 6 * HOUR }), // valid T0..T0+3h
    'new_wl_lat.grb2': levels([2, 3], 2, { refTime: T0 }), // newer run wins T0+2h, T0+3h
  });
  const api = apiOf(stateOf(dir));
  const late = await api.s104Levels([IN_BOX], T(2), T(3));
  assert.deepEqual(late.points[0].times, [T(2), T(3)]);
  assert.equal(late.sources[0].issued, T(0), 'only the newer run answers');
  const all = await api.s104Levels([IN_BOX], T(0), T(3));
  assert.deepEqual(all.points[0].heights, [1, 1, 2, 2]);
  assert.equal(all.sources[0].issued, iso(T0 - 6 * HOUR), 'a mix is as old as its oldest part');
  // /coverage takes every step of the series, so it can be older than a late window's answer (by design).
  assert.equal(waterLevelSourcesOf(load(dir), parseBboxWrap('4,52,6,54') as never)[0].issued, iso(T0 - 6 * HOUR));
  assert.notEqual(all.etag, late.etag);
});

test('steps without a height (NaN) do not count toward issued', async () => {
  const dir = dataDirOf({
    'old_wl_lat.grb2': levels([6, 7], NaN, { refTime: T0 - 6 * HOUR }), // T0, T0+1h: no value anywhere
    'new_wl_lat.grb2': levels([2, 3], 2, { refTime: T0 }),
  });
  const r = await apiOf(stateOf(dir)).s104Levels([IN_BOX], T(0), T(3));
  assert.deepEqual(r.points[0].heights, [null, null, 2, 2]);
  assert.equal(r.sources[0].issued, T(0), 'the old run gives no height, so it is not the source of the answer');
});

test('a known run mixed with an unknown one: issued is left out, never the known (newer) run alone', async () => {
  const dir = dataDirOf({
    'old_wl_lat.grb2': levels([6, 7], 1, { refTime: T0 - 6 * HOUR, refSignificance: 255 }), // T0, T0+1h: run unknown
    'new_wl_lat.grb2': levels([2, 3], 2, { refTime: T0 }),
  });
  const api = apiOf(stateOf(dir));
  const all = await api.s104Levels([IN_BOX], T(0), T(3));
  assert.deepEqual(all.points[0].heights, [1, 1, 2, 2]);
  assert.equal('issued' in all.sources[0], false);
  const late = await api.s104Levels([IN_BOX], T(2), T(3));
  assert.equal(late.sources[0].issued, T(0), 'only known runs answer');
});

test('non-finite refTime / run is treated as unknown (never NaN or RangeError)', () => {
  assert.equal(runOfField({ refTime: Number.NaN, refTimeSignificance: 1 }), null);
  assert.equal(runOfField({ refTime: Number.POSITIVE_INFINITY, refTimeSignificance: 0 }), null);
  assert.equal(waterLevelRunOf([{ run: Number.NaN }]), null);
  assert.equal(waterLevelRunOf([{ run: T0 }, { run: Number.NaN }]), null);
});
