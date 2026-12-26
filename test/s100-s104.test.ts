// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s104` and the in-process `tidalCurrentsS100.s104` (src/s100S104Route.ts, src/s100S104.ts, src/s100SampleLevel.ts, the
 * stubs in src/api.ts, the handle in src/currentsS100Api.ts). Water-level fixtures are synthetic GRIB2 files in a temp
 * `waterlevel/` folder. The tests that read a file back use the real writer and skip without it; the others run the writer
 * child in `stub` mode (a fake writer, no package needed).
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { after, test as nodeTest, type TestContext } from 'node:test';

import { ApiState, registerS100Routes } from '../dist/api.js';
import { BboxWrap, parseBboxWrap } from '../dist/bbox.js';
import { CurrentsApiError } from '../dist/currentsApi.js';
import { createS100Api } from '../dist/currentsS100Api.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { LevelSeries, WaterLevelData, levelSeriesInRange, waterLevelSeriesSample } from '../dist/gribwaterlevel.js';
import { WATER_LEVEL_DATUM_VALIDATED, waterLevelSeriesMtime, waterLevelSourceEtag, waterLevelSourcesOf } from '../dist/s100Coverage.js';
import { generationStats } from '../dist/s100Generation.js';
import { prepareLevelSeries } from '../dist/s100SampleLevel.js';
import { S100BudgetError, S100NoDataError, columnRuns, rowIndexes } from '../dist/s100Sample.js';
import {
  levelCellMask,
  levelClaimedByHigher,
  levelHasValueInBoxWindow,
  levelWindowSlots,
  sampleS104Grid,
  type S104SampleRequest,
} from '../dist/s100SampleLevel.js';
import { parseS104Query, s104Contributing, s104Etag, s104FileName } from '../dist/s100S104.js';
import { NO_WATER_LEVEL_DATA, runS104 } from '../dist/s100S104Route.js';
import { s111Stats } from '../dist/s100S111Route.js';
import type { S104Data } from '../dist/s100Types.js';
import { s100WriterAvailable, s100WriterTestHooks as hooks } from '../dist/s100Writer.js';
import { createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { loadWaterLevelStore } from '../dist/waterLevelStore.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { HOUR, ROOT, T0, fld, gribDirOf, rng, uvFields } from './grid-testutil.js';

const avail = await s100WriterAvailable();
const skipReal = avail.ok ? false : `writer unavailable: ${avail.reason}`;
const readerOf = async (name: string): Promise<any> => import(`@dirkwa/s-100/${name}`);

const TEST_TIMEOUT_MS = 60_000;
type TestBody = (t: TestContext) => void | Promise<void>;
function test(name: string, a: { skip?: string | boolean } | TestBody, b?: TestBody): void {
  const [opts, fn] = typeof a === 'function' ? [{}, a] : [a, b as TestBody];
  void nodeTest(name, { timeout: TEST_TIMEOUT_MS, ...opts }, fn);
}

// A ref'd keep-alive so a test that only awaits unref'd timers (the writer's idle/stall timers) cannot let the process exit.
const keepAlive = setInterval(() => undefined, 1000);
after(() => clearInterval(keepAlive));
after(() => hooks.reset(), { timeout: 10_000 });

const tmpBase = fs.mkdtempSync(path.join(ROOT, 's104-tmp-'));
async function useWriter(mode: 'real' | 'stub'): Promise<void> {
  await hooks.reset();
  // Stub mode must not depend on the optional package: the route checks availability before it starts the child.
  hooks.configure({ tmpBase, ...(mode === 'stub' ? { stub: true, probe: () => ({ ok: true as const }) } : {}) });
}
const leftovers = (): string[] => fs.readdirSync(tmpBase);

const realNow = Date.now;
async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = realNow() + ms;
  while (!cond()) {
    if (realNow() > end) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const idle = (): boolean => !generationStats().queue.running && generationStats().queue.waiting === 0;

// ── Fixtures ──

interface LevelOpts {
  n?: number;
  d?: number;
  la1?: number;
  lo1?: number;
}
/** One water-level field (discipline 10, category 3, parameter 1) per forecast hour on an n x n grid, `value` uniform or per node (NaN = land). */
function levels(hours: number[], value: number | number[] | ((h: number) => number | number[]), o: LevelOpts = {}): EncodeField[] {
  const n = o.n ?? 5;
  return hours.map((h) => {
    const v = typeof value === 'function' ? value(h) : value;
    const f = fld(1, 0, o.la1 ?? 52.9, o.lo1 ?? 4.9, o.d ?? 0.1, n, h);
    return { ...f, category: 3, decScale: 3, values: Array.isArray(v) ? v : new Array(n * n).fill(v) };
  });
}

/** A data directory with `waterlevel/<files>` (paths relative to it). */
function dataDirOf(files: Record<string, EncodeField[]>): string {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'wd-'));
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

const BOX = '4.8,52.8,5.6,53.6';
const BOX_OBJ = { west: 4.8, south: 52.8, east: 5.6, north: 53.6 };
const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const win = (hours: number): string => `start=${iso(T0)}&end=${iso(T0 + hours * HOUR)}`;
const q = (hours: number, extra = '', box = BOX): string => `bbox=${box}&${win(hours)}${extra ? `&${extra}` : ''}`;
const toQuery = (s: string): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of new URLSearchParams(s)) out[k] = k in out ? [out[k] as string, v].flat() : v;
  return out;
};
const run = (state: ApiState, s: string, o: Parameters<typeof runS104>[2] = {}) => runS104(state, toQuery(s), o);
const errOf = (o: Awaited<ReturnType<typeof runS104>>): { status: number; body: any } => {
  if (o.kind === 'file') o.reader.destroy();
  assert.equal(o.kind, 'error', o.kind === 'error' ? '' : `got a ${o.kind}`);
  return o as any;
};
const box = (s: string): BboxWrap => {
  const b = parseBboxWrap(s);
  assert.ok(!('error' in b));
  return b as BboxWrap;
};
const near = (a: number, b: number, tol = 2e-3): void => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);

const load = (dataDir: string): WaterLevelData => loadWaterLevelStore(dataDir, '')!;
const sampleOf = (data: WaterLevelData, o: Partial<S104SampleRequest> & { series?: LevelSeries[] } = {}): S104SampleRequest => ({
  box: box(BOX),
  start: T0,
  end: T0 + 3 * HOUR,
  series: data.groups[0].series,
  ids: data.seriesIds,
  verticalDatum: data.groups[0].verticalDatum,
  owned: true,
  ...o,
});

// ── HTTP harness ──

interface Served {
  base: string;
  setRunning(v: boolean): void;
  close(): Promise<void>;
}

async function serve(state: ApiState): Promise<Served> {
  let running = true;
  const routes = new Map<string, (req: any, res: any) => void>();
  registerS100Routes({ get: (p, h) => routes.set(p, h) }, state, () => running);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const query: Record<string, unknown> = {};
    for (const k of new Set(u.searchParams.keys())) {
      const all = u.searchParams.getAll(k);
      query[k] = all.length > 1 ? all : all[0];
    }
    const r: any = res;
    r.status = (c: number) => {
      res.statusCode = c;
      return r;
    };
    r.json = (b: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(b));
    };
    const h = routes.get(u.pathname);
    if (!h) return void res.writeHead(404).end();
    h({ params: {}, query, headers: req.headers, method: req.method }, r);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    setRunning: (v) => void (running = v),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

interface Got {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json(): any;
}

function open(
  base: string,
  p: string,
  headers: http.OutgoingHttpHeaders = {},
  method = 'GET',
): { req: http.ClientRequest; result: Promise<Got | undefined> } {
  let req!: http.ClientRequest;
  const result = new Promise<Got | undefined>((resolve) => {
    req = http.request(base + p, { agent: false, headers, method }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        const body = Buffer.concat(parts);
        resolve({ status: res.statusCode!, headers: res.headers, body, json: () => JSON.parse(body.toString('utf8')) });
      });
      res.on('error', () => resolve(undefined));
      res.on('aborted', () => resolve(undefined));
    });
    req.on('error', () => resolve(undefined));
    req.end();
  });
  return { req, result };
}
async function get(base: string, p: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET'): Promise<Got> {
  const got = await open(base, p, headers, method).result;
  assert.ok(got, 'the request completed');
  return got;
}

const FILE_NAME = /^104TCSK_GRID(_[A-Z0-9]+)+_[0-9A-F]{8}\.h5$/;
const WEAK_ETAG = /^W\/"s104-[0-9a-f]{20}"$/;

// ── Query parsing ──

test('parse: defaults, normalisation and every refusal', () => {
  const now = Date.UTC(2026, 0, 10, 5, 30);
  const ok = parseS104Query({ bbox: BOX }, now) as any;
  assert.equal(ok.source, 'merged');
  assert.equal(ok.res, 1);
  assert.equal(ok.start, Date.UTC(2026, 0, 10, 5), 'the current UTC hour');
  assert.equal(ok.end, ok.start + 96 * HOUR);
  assert.ok(ok.startDefaulted && ok.endDefaulted);
  assert.equal(ok.verticalDatum, undefined);
  const full = parseS104Query(
    { bbox: BOX, start: iso(T0), end: iso(T0 + HOUR), res: '3', source: 'x', verticalDatum: '23', layout: 'grid' },
    now,
  ) as any;
  assert.deepEqual([full.res, full.source, full.verticalDatum, full.startDefaulted, full.endDefaulted], [3, 'x', 23, false, false]);
  assert.equal((parseS104Query({ bbox: '179,10,-179,12', verticalDatum: '0' }, now) as any).verticalDatum, 0);
  assert.equal((parseS104Query({ bbox: BOX, unknown: 'x' }, now) as any).source, 'merged', 'unknown parameters are ignored');

  const refused: Array<[Record<string, unknown>, RegExp]> = [
    [{}, /bbox is required/],
    [{ bbox: BOX, layout: 'stations' }, /layout=stations/],
    [{ bbox: BOX, layout: 'x' }, /layout/],
    [{ bbox: BOX, step: '1h' }, /step must be an ISO 8601 duration/],
    [{ bbox: BOX, step: 'PT0S' }, /step must be an ISO 8601 duration/],
    [{ bbox: BOX, depth: '5' }, /depth/],
    [{ bbox: BOX, verticalDatum: 'x' }, /verticalDatum/],
    [{ bbox: BOX, verticalDatum: '-1' }, /verticalDatum/],
    [{ bbox: BOX, verticalDatum: '2.5' }, /verticalDatum/],
    [{ bbox: BOX, verticalDatum: '' }, /verticalDatum/],
    [{ bbox: BOX, res: '0' }, /res/],
    [{ bbox: BOX, source: '' }, /source/],
    [{ bbox: BOX, start: 'x' }, /start/],
    [{ bbox: BOX, start: iso(T0 + HOUR), end: iso(T0) }, /end must not be before start/],
    [{ bbox: [BOX, BOX] }, /bbox must be given once/],
    [{ bbox: BOX, res: ['1', '2'] }, /res must be given once/],
    [{ bbox: BOX, verticalDatum: ['1', '2'] }, /verticalDatum must be given once/],
    [{ bbox: BOX, source: ['a', 'b'] }, /source must be given once/],
    [{ bbox: BOX, start: [iso(T0), iso(T0)] }, /start must be given once/],
    [{ bbox: BOX, step: ['a', 'b'] }, /step must be given once/],
  ];
  for (const [query, re] of refused) {
    const r = parseS104Query(query, now) as any;
    assert.equal(r.status, 400, JSON.stringify(query));
    assert.match(r.error, re, JSON.stringify(query));
  }
  assert.throws(() => parseS104Query({ bbox: BOX }, NaN), RangeError);
});

// ── Datum groups ──

/** A msl file with the FINEST grid and a lat file with a coarser one, both over the box; a mllw file elsewhere. */
function mixedDir(): string {
  return dataDirOf({
    'A_wl_msl.grb2': levels([0, 1, 2, 3], 1, { n: 9, d: 0.05, la1: 52.9, lo1: 4.9 }),
    'B_wl_lat.grb2': levels([0, 1, 2, 3], 2, { n: 5, d: 0.1 }),
    'C_wl_mllw.grb2': levels([0, 1, 2, 3], 3, { n: 5, d: 0.1, la1: 40, lo1: 30 }),
  });
}

test('merged picks the highest-priority datum group (lat over a finer msl grid); verticalDatum picks another; never mixed', async () => {
  await useWriter('stub');
  const state = stateOf(mixedDir());
  const data = load(mixedDir());
  assert.deepEqual(
    data.groups.map((g) => g.verticalDatum),
    [23, 12, 3],
  );
  const merged = await run(state, q(3));
  assert.equal(merged.kind, 'file');
  if (merged.kind !== 'file') return;
  assert.equal(merged.verticalDatum, 23);
  assert.equal(merged.servedDatum, 'lat');
  assert.match(merged.fileName, /^104TCSK_GRID_LAT_MERGED_[0-9A-F]{8}\.h5$/);
  assert.equal(merged.datumValidated, WATER_LEVEL_DATUM_VALIDATED);
  merged.reader.destroy();

  const msl = await run(state, q(3, 'verticalDatum=3'));
  assert.equal(msl.kind === 'file' && msl.verticalDatum, 3);
  assert.match((msl as any).fileName, /_MSL_MERGED_/);
  if (msl.kind === 'file') msl.reader.destroy();
  // mllw has no value in the box.
  const mllw = errOf(await run(state, q(3, 'verticalDatum=12')));
  assert.equal(mllw.status, 404);
  assert.match(mllw.body.error, /vertical datum 12/);
  const unknown = errOf(await run(state, q(3, 'verticalDatum=77')));
  assert.equal(unknown.status, 404);
  // Sampler level: the chosen group's series only (one datum per file).
  const c = s104Contributing(data, parseS104Query(toQuery(q(3)), T0) as any) as any;
  assert.deepEqual(
    c.series.map((s: LevelSeries) => data.seriesIds.get(s)),
    ['wl:B_wl_lat.grb2'],
  );
  assert.equal(c.verticalDatum, 23);
});

test('the datum group is chosen by values in the box AND the window, so the 304 path, the name and the job agree', async () => {
  await useWriter('stub');
  // lat only has values late; msl all the time.
  const dir = dataDirOf({
    'A_wl_lat.grb2': levels([10, 11], 2),
    'B_wl_msl.grb2': levels([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 1),
  });
  const state = stateOf(dir);
  const early = await run(state, q(3));
  assert.equal(early.kind === 'file' && early.verticalDatum, 3, 'lat has no value in the window: msl answers');
  if (early.kind === 'file') early.reader.destroy();
  const earlyHead = await run(state, q(3), { headOnly: true });
  assert.deepEqual([earlyHead.kind, (earlyHead as any).fileName], ['head', (early as any).fileName]);
  const late = await run(state, `bbox=${BOX}&start=${iso(T0 + 10 * HOUR)}&end=${iso(T0 + 11 * HOUR)}`);
  assert.equal(late.kind === 'file' && late.verticalDatum, 23, 'in the later window lat wins');
  if (late.kind === 'file') late.reader.destroy();
  assert.notEqual((early as any).etag, (late as any).etag);
});

test('explicit source: unknown, current-source id, not eligible and datum mismatch are 400; no value in the box is 404', async () => {
  await useWriter('stub');
  const dir = dataDirOf({
    'A_wl_lat.grb2': levels([0, 1, 2, 3], 2),
    'N_wl_native.grb2': levels([0, 1, 2, 3], 5), // model-native, no separation grid: not eligible
    'F_wl_msl.grb2': levels([0, 1], 1, { la1: 40, lo1: 30 }),
  });
  const grib = createGribSource(gribDirOf({ 'cur.grb2': uvFields(52.9, 4.9, 0.1, 5, { forecastHours: 0 }) }), 0);
  const state = stateOf(dir, { grib });
  const ok = await run(state, q(3, 'source=wl:A_wl_lat.grb2'));
  assert.equal(ok.kind === 'file' && ok.source, 'wl:A_wl_lat.grb2');
  assert.match((ok as any).fileName, /^104TCSK_GRID_LAT_WL_A_WL_LAT_GRB2_[0-9A-F]{8}\.h5$/);
  if (ok.kind === 'file') ok.reader.destroy();
  const same = await run(state, q(3, 'source=wl:A_wl_lat.grb2&verticalDatum=23'));
  assert.equal(same.kind, 'file', 'a matching datum is fine');
  if (same.kind === 'file') same.reader.destroy();

  const mismatch = errOf(await run(state, q(3, 'source=wl:A_wl_lat.grb2&verticalDatum=3')));
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.body.error, /vertical datum 23/);

  const unknown = errOf(await run(state, q(3, 'source=nope')));
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /unknown source/);

  const current = errOf(await run(state, q(3, 'source=grib:cur.grb2')));
  assert.equal(current.status, 400);
  assert.match(current.body.error, /use \/s111/);

  // The ineligible series: exactly the reason /coverage shows as notEligibleReason.
  const data = load(dir);
  const cov = waterLevelSourcesOf(data, box(BOX)).find((s) => s.id === 'wl:N_wl_native.grb2')!;
  assert.equal(cov.served!.eligible, false);
  const inel = errOf(await run(state, q(3, 'source=wl:N_wl_native.grb2')));
  assert.equal(inel.status, 400);
  assert.equal(inel.body.error, cov.served!.reason);

  const none = errOf(await run(state, q(3, 'source=wl:F_wl_msl.grb2')));
  assert.equal(none.status, 404);
  assert.match(none.body.error, /no water level in the requested box and window/);
});

test('503 without water level (also with current data), a failing load is a fixed 500 with the cause logged, 404 for an empty box and the ineligible hint', async () => {
  await useWriter('stub');
  const grib = createGribSource(gribDirOf({ 'cur.grb2': uvFields(52.9, 4.9, 0.1, 5, { forecastHours: 0 }) }), 0);
  for (const st of [
    stateOf(null),
    stateOf(null, { grib }),
    { data: null, error: null } as ApiState,
    stateOf(fs.mkdtempSync(path.join(ROOT, 'empty-'))),
  ]) {
    const r = errOf(await run(st, q(3)));
    assert.deepEqual([r.status, r.body], [503, { error: NO_WATER_LEVEL_DATA }]);
  }

  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (...a: unknown[]) => void logged.push(a.join(' '));
  try {
    const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], 1) });
    const failing = stateOf(null, {
      waterLevel: createWaterLevelHolder(dir, '', async () => {
        throw new Error('secret /path/boom');
      }),
    });
    const r = errOf(await run(failing, q(3)));
    assert.deepEqual([r.status, r.body], [500, { error: 's104 unavailable' }]);
    assert.ok(
      logged.some((l) => l.includes('[signalk-tidal-currents]') && l.includes('secret /path/boom')),
      'the cause is logged, not sent',
    );
  } finally {
    console.warn = warn;
  }

  const state = stateOf(dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], 1), 'N_wl_native.grb2': levels([0, 1], 5, { la1: 40, lo1: 30 }) }));
  const off = errOf(await run(state, q(1, '', '8,56,9,57')));
  assert.equal(off.status, 404);
  assert.doesNotMatch(off.body.error, /coverage/);
  const hint = errOf(await run(state, q(1, '', '30,40,31,41')));
  assert.equal(hint.status, 404);
  assert.match(hint.body.error, /without a served vertical datum.*\/coverage/);
  const hintLate = errOf(await run(state, `bbox=30,40,31,41&start=${iso(T0 + 50 * HOUR)}&end=${iso(T0 + 60 * HOUR)}`));
  assert.equal(hintLate.status, 404);
  assert.match(hintLate.body.error, /in the box/, 'the hint is box-only, like /coverage: a window with no values still points to it');
  assert.match(hintLate.body.error, /without a served vertical datum.*\/coverage/);
  const late = errOf(await run(state, `bbox=${BOX}&start=${iso(T0 + 50 * HOUR)}&end=${iso(T0 + 60 * HOUR)}`));
  assert.equal(late.status, 404, 'a window after the data');
});

// ── Values ──

test('values equal the slot values after a separation grid, and the series sample at the node and slot time', async () => {
  const dir = dataDirOf({
    'B/B_wl_native.grb2': levels([0, 1, 2], (h) => Array.from({ length: 25 }, (_, k) => (k === 6 ? NaN : 1 + 0.01 * k + 0.1 * h))),
    [SEP]: levels([0], 0.5),
  });
  const data = load(dir);
  assert.equal(data.groups[0].series[0].datum.servedDatum, 'lat');
  assert.equal(data.groups[0].series[0].datum.via?.grid, SEP);
  const out = await sampleS104Grid(sampleOf(data, { end: T0 + 2 * HOUR }));
  assert.equal(out.verticalDatum, 23);
  assert.equal(out.instances.length, 1);
  const [inst] = out.instances;
  assert.deepEqual(inst.times, [T0, T0 + HOUR, T0 + 2 * HOUR]);
  assert.equal(inst.dataDynamicity, 5);
  assert.equal(inst.datasetId, 'wl:B/B_wl_native.grb2');
  const series = data.groups[0].series[0];
  let compared = 0;
  inst.times.forEach((t, ti) => {
    const heights = out.values[0].heights[ti];
    for (let r = 0; r < inst.grid.rows; r++)
      for (let c = 0; c < inst.grid.columns; c++) {
        const n = r * inst.grid.columns + c;
        const k = r * 5 + c;
        if (k === 6) {
          assert.ok(Number.isNaN(heights[n]), 'a NaN node is FILL, never interpolated');
          continue;
        }
        near(heights[n], 1 + 0.01 * k + 0.1 * ti + 0.5, 1e-5);
        assert.equal(heights[n], series.slots[ti].values[k], 'straight from the slot array');
        const s = waterLevelSeriesSample(
          series,
          inst.grid.origin[1] + r * inst.grid.spacing[1],
          inst.grid.origin[0] + c * inst.grid.spacing[0],
          t,
        )!;
        near(heights[n], s, 1e-4);
        compared++;
      }
  });
  assert.equal(compared, 3 * 24);
});

test('res keeps every res-th node from index 0, and the window brings in the bracketing slots', async () => {
  const data = load(dataDirOf({ 'A_wl_lat.grb2': levels([0, 2, 4, 6], (h) => Array.from({ length: 25 }, (_, k) => k + 100 * h)) }));
  const out = await sampleS104Grid(sampleOf(data, { stride: 2, start: T0 + 3 * HOUR, end: T0 + 3 * HOUR }));
  const [inst] = out.instances;
  assert.deepEqual(inst.times, [T0 + 2 * HOUR, T0 + 4 * HOUR], 'a window between two slots still gets times that cover it');
  assert.deepEqual([inst.grid.columns, inst.grid.rows], [3, 3]);
  near(inst.grid.spacing[0], 0.2, 1e-9);
  near(inst.grid.spacing[1], 0.2, 1e-9);
  assert.deepEqual(
    Array.from(out.values[0].heights[0]),
    [0, 2, 4, 10, 12, 14, 20, 22, 24].map((v) => v + 200),
  );
});

// ── Ownership ──

test('inside a group a higher series owns a node while it has a value; the lower one takes over when its range (plus slack) ends', async () => {
  // H: fine grid, slots 0..2 h. L: coarse grid on the same nodes, slots 0..6 h. Both lat, so one group; H ranks first.
  const dir = dataDirOf({
    'H_wl_lat.grb2': levels([0, 1, 2], 1, { n: 9, d: 0.05, la1: 52.9, lo1: 4.9 }),
    'L_wl_lat.grb2': levels([0, 1, 2, 3, 4, 5, 6], 2, { n: 5, d: 0.1 }),
  });
  const data = load(dir);
  assert.deepEqual(
    data.groups[0].series.map((s) => data.seriesIds.get(s)),
    ['wl:H_wl_lat.grb2', 'wl:L_wl_lat.grb2'],
  );
  const out = await sampleS104Grid(sampleOf(data, { end: T0 + 6 * HOUR }));
  assert.equal(out.instances.length, 2);
  const lo = out.instances[1];
  assert.equal(lo.datasetId, 'wl:L_wl_lat.grb2');
  lo.times.forEach((t, i) => {
    const h = out.values[1].heights[i];
    // H is in range until 2 h + 30 min of slack: L is FILL everywhere H covers (all L nodes), and owns every node after.
    if (t <= T0 + 2 * HOUR + 30 * 60_000) assert.ok(Array.from(h).every(Number.isNaN), `L must be FILL at ${(t - T0) / HOUR} h`);
    else
      assert.ok(
        Array.from(h).every((x) => Math.abs(x - 2) < 1e-6),
        `L owns ${(t - T0) / HOUR} h`,
      );
  });
  const hi = out.values[0].heights;
  assert.equal(hi.length, 3, 'H has only its own three times');
  assert.ok(hi.every((a) => Array.from(a).every((x) => Math.abs(x - 1) < 1e-6)));
  // An explicit source skips ownership: L alone answers everywhere.
  const alone = await sampleS104Grid(sampleOf(data, { series: [data.groups[0].series[1]], owned: false, end: T0 + 6 * HOUR }));
  assert.ok(alone.values[0].heights.every((a) => Array.from(a).every((x) => Math.abs(x - 2) < 1e-6)));
});

test('ownership parity: the cell-mask sampler gives the same owners as the naive per-node definition (land, partial cells, different ranges)', async () => {
  const rand = rng(7);
  const noisy =
    (n: number, base: number, land: number): ((h: number) => number[]) =>
    (h) =>
      Array.from({ length: n * n }, (_, k) => (rand() < land ? NaN : base + 0.001 * k + 0.01 * h));
  const dir = dataDirOf({
    // Finest first: three overlapping grids, with land and with different time ranges and offsets.
    'A_wl_lat.grb2': levels([0, 1, 2, 3], noisy(9, 1, 0.25), { n: 9, d: 0.05, la1: 52.95, lo1: 4.95 }),
    'B_wl_lat.grb2': levels([2, 3, 4, 5, 6], noisy(7, 2, 0.2), { n: 7, d: 0.07, la1: 52.9, lo1: 4.9 }),
    'C_wl_lat.grb2': levels([0, 1, 2, 3, 4, 5, 6, 7], noisy(5, 3, 0.3), { n: 5, d: 0.12, la1: 52.85, lo1: 4.85 }),
    'D_wl_lat.grb2': levels([5], 4, { n: 4, d: 0.2, la1: 52.8, lo1: 4.8 }), // a single slot: its own slack
  });
  const data = load(dir);
  const list = data.groups[0].series;
  assert.equal(list.length, 4);
  // Only contributing series shadow (here all four have values in the box): the route passes exactly this list.
  assert.deepEqual(
    list.filter((s) => levelHasValueInBoxWindow(s, box(BOX), 1, T0, T0 + 7 * HOUR)),
    list,
    'the premise: every series contributes',
  );
  const counters = { samples: 0, nodes: 0, values: 0, claimPasses: 0, recheckSamples: 0 };
  const out = await sampleS104Grid(sampleOf(data, { end: T0 + 7 * HOUR, series: list }), { counters });
  let owned = 0;
  let shadowed = 0;
  for (const [k, series] of list.entries()) {
    const inst = out.instances.find((i) => i.datasetId === data.seriesIds.get(series));
    const higher = list.slice(0, k);
    const g = series.grid;
    const slots = series.slots;
    if (!inst) {
      // Dropped: for every planned node and window slot the series' own value is NaN or a higher series claims it.
      const slotIdx = levelWindowSlots(series, T0, T0 + 7 * HOUR);
      const bx = box(BOX);
      for (const j of rowIndexes(g, bx, 1))
        for (const run of columnRuns(g, bx, 1))
          for (const cell of run)
            for (const si of slotIdx) {
              const own = slots[si].values[j * g.ni + cell.k];
              assert.ok(
                Number.isNaN(own) || levelClaimedByHigher(higher, series, g.lat0 + j * g.dj, cell.lon, slots[si].time),
                `${data.seriesIds.get(series)} was dropped but owns node ${j},${cell.k} at slot ${si}`,
              );
            }
      continue;
    }
    inst.times.forEach((t, ti) => {
      const slot = slots.find((s) => s.time === t)!;
      for (let r = 0; r < inst.grid.rows; r++)
        for (let c = 0; c < inst.grid.columns; c++) {
          const lat = inst.grid.origin[1] + r * inst.grid.spacing[1];
          const lon = inst.grid.origin[0] + c * inst.grid.spacing[0];
          const si = Math.round((lat - g.lat0) / g.dj);
          const ci = Math.round((lon - g.lon0) / g.di);
          const own = slot.values[si * g.ni + ci];
          const claimed = levelClaimedByHigher(higher, series, lat, lon, t);
          const got: number = out.values[out.instances.indexOf(inst)].heights[ti][r * inst.grid.columns + c];
          const want = claimed ? NaN : own;
          if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `${data.seriesIds.get(series)} t=${ti} node ${r},${c} must be FILL`);
          else assert.equal(got, want, `${data.seriesIds.get(series)} t=${ti} node ${r},${c}`);
          if (!Number.isNaN(want)) owned++;
          else if (claimed && !Number.isNaN(own)) shadowed++;
        }
    });
  }
  assert.ok(owned > 200 && shadowed > 50, `the premise: ${owned} owned, ${shadowed} shadowed`);
  assert.ok(counters.recheckSamples > 0, 'partially defined cells were re-checked with the real sample');
  assert.ok(counters.recheckSamples < counters.values, 'the cell mask settles most nodes without a sample');
  // The mask is built once per series and kept per series object.
  assert.equal(levelCellMask(list[0]), levelCellMask(list[0]));
  assert.ok(
    levelSeriesInRange(list[0], T0 + 3 * HOUR) && !levelSeriesInRange(list[0], T0 + 5 * HOUR) && levelSeriesInRange(list[2], T0 + 5 * HOUR),
    'the premise: ranges differ',
  );
});

test('ownership parity near the antimeridian: a 0..360 higher grid, a lower grid on the -180 side, and a disjoint higher grid', async () => {
  const rand = rng(11);
  const noisy =
    (n: number, base: number): ((h: number) => number[]) =>
    (h) =>
      Array.from({ length: n * n }, (_, k) => (rand() < 0.2 ? NaN : base + 0.001 * k + 0.01 * h));
  const dir = dataDirOf({
    // Finest first: a grid far outside the box (disjoint from the plan), then H (lon 179..183, i.e. crossing 180), then L (-180..-175).
    'A_wl_lat.grb2': levels([0, 1, 2, 3], 9, { n: 5, d: 0.5, la1: 40, lo1: 30 }),
    'B_wl_lat.grb2': levels([0, 1, 2, 3], noisy(5, 1), { n: 5, d: 1, la1: 10, lo1: 179 }),
    'C_wl_lat.grb2': levels([0, 1, 2, 3], noisy(6, 2), { n: 6, d: 1.0000001, la1: 9, lo1: -180 }),
  });
  const data = load(dir);
  const list = data.groups[0].series;
  assert.equal(list.length, 3);
  const bx = box('177,10,-177,13');
  const out = await sampleS104Grid(sampleOf(data, { box: bx, end: T0 + 3 * HOUR, series: list }));
  const wrap = (x: number): number => ((x % 360) + 360) % 360;
  let owned = 0;
  let shadowed = 0;
  for (const [k, series] of list.entries()) {
    const id = data.seriesIds.get(series);
    // A crossing grid emits several runs with the same id: every one of them is compared with the naive reference.
    const runs = out.instances.filter((i) => i.datasetId === id);
    const higher = list.slice(0, k);
    const g = series.grid;
    if (k === 0) assert.equal(runs.length, 0, 'the disjoint grid contributes nothing');
    let ownedHere = 0;
    for (const inst of runs) {
      inst.times.forEach((t, ti) => {
        const slot = series.slots.find((x) => x.time === t)!;
        for (let r = 0; r < inst.grid.rows; r++)
          for (let c = 0; c < inst.grid.columns; c++) {
            const lat = inst.grid.origin[1] + r * inst.grid.spacing[1];
            const lon = inst.grid.origin[0] + c * inst.grid.spacing[0];
            const si = Math.round((lat - g.lat0) / g.dj);
            const ci = Math.round(wrap(lon - g.lon0) / g.di);
            const own = slot.values[si * g.ni + ci];
            const claimed = levelClaimedByHigher(higher, series, lat, lon, t);
            const got: number = out.values[out.instances.indexOf(inst)].heights[ti][r * inst.grid.columns + c];
            const want = claimed ? NaN : own;
            if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `${id} t=${ti} node ${r},${c} must be FILL`);
            else assert.equal(got, want, `${id} t=${ti} node ${r},${c}`);
            if (!Number.isNaN(want)) {
              owned++;
              ownedHere++;
            } else if (claimed && !Number.isNaN(own)) shadowed++;
          }
      });
    }
    // No planned run with an owned value is missing: every grid overlapping the box emitted a run with owned values.
    if (k > 0) assert.ok(runs.length >= 1 && ownedHere > 0, `${id} must emit a run with owned values`);
    if (k === 1) assert.ok(runs.length >= 2, 'the grid crossing the antimeridian emits two runs');
  }
  assert.ok(owned > 20 && shadowed > 5, `the premise: ${owned} owned, ${shadowed} shadowed`);
});

// ── Geometry ──

test('a box crossing +-180 gives one instance per side, longitudes in -180..180', async () => {
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], 1, { n: 5, d: 1, la1: 10, lo1: 178 }) }); // lon 178..182
  const data = load(dir);
  const out = await sampleS104Grid(sampleOf(data, { box: box('177,10,-177,14'), end: T0 + HOUR }));
  assert.equal(out.instances.length, 2);
  const [east, west] = out.instances;
  assert.deepEqual([east.grid.origin[0], east.grid.columns], [178, 3]);
  assert.deepEqual([west.grid.origin[0], west.grid.columns], [-179, 2]);
  for (const i of out.instances) {
    assert.equal(i.grid.rows, 5);
    for (let c = 0; c < i.grid.columns; c++) {
      const lon = i.grid.origin[0] + c * i.grid.spacing[0];
      assert.ok(lon >= -180 && lon <= 180);
    }
  }
});

// ── Budget ──

test('over the budget: S100BudgetError with verified suggestions for res and end (no step)', async () => {
  const data = load(dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2, 3], 1) }));
  const req = sampleOf(data);
  await assert.rejects(sampleS104Grid(req, { budget: 60 }), (e: any) => {
    assert.ok(e instanceof S100BudgetError);
    assert.equal(e.values, 100);
    assert.deepEqual(e.suggestion, { stride: 2, end: T0 + HOUR });
    assert.equal(e.bound, undefined);
    return true;
  });
  // A candidate that fits but would hold no value is a bound.
  const land = load(
    dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2, 3], (h) => (h < 2 ? Array.from({ length: 25 }, (_, k) => (k % 2 ? NaN : 1)) : NaN)) }),
  );
  await assert.rejects(sampleS104Grid(sampleOf(land), { budget: 60 }), (e: any) => e instanceof S100BudgetError);
  // The only value is at node (1, 1) of slot 3: res=2 skips the node and the shortened end skips the slot, so both fitting
  // candidates would hold nothing: they are in `bound`, none in `suggestion`.
  const only = load(
    dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2, 3], (h) => Array.from({ length: 25 }, (_, k) => (h === 3 && k === 6 ? 1 : NaN))) }),
  );
  await assert.rejects(sampleS104Grid(sampleOf(only), { budget: 60 }), (e: any) => {
    assert.ok(e instanceof S100BudgetError);
    assert.deepEqual(e.suggestion, {});
    assert.deepEqual(e.bound, { stride: 2, end: T0 + HOUR });
    return true;
  });
  // The ok path with the suggestion.
  const out = await sampleS104Grid({ ...req, stride: 2 }, { budget: 60 });
  assert.equal(out.instances[0].grid.columns, 3);
  const empty = load(dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], NaN) }));
  await assert.rejects(sampleS104Grid(sampleOf(empty)), S100NoDataError);
});

test('413 over the HTTP budget carries suggestion res / end (never step) that retry successfully', async () => {
  await useWriter('stub');
  // 60 x 60 nodes x 1200 hours = 4.3 M values (> the 4 M budget).
  const hours = Array.from({ length: 1200 }, (_, i) => i);
  const state = stateOf(dataDirOf({ 'A_wl_lat.grb2': levels(hours, 1, { n: 60, d: 0.01, la1: 52.9, lo1: 4.9 }) }));
  const query = `bbox=4.8,52.8,5.6,53.6&start=${iso(T0)}&end=${iso(T0 + 1199 * HOUR)}`;
  const r = errOf(await run(state, query));
  assert.equal(r.status, 413);
  assert.equal(r.body.values, 4_320_000);
  assert.equal(r.body.budget, 4_000_000);
  assert.deepEqual(Object.keys(r.body.suggestion).sort(), ['end', 'res']);
  assert.equal(r.body.suggestion.res, 2);
  assert.equal(r.body.step, undefined);
  for (const retry of [`${query}&res=${r.body.suggestion.res}`, `bbox=4.8,52.8,5.6,53.6&start=${iso(T0)}&end=${r.body.suggestion.end}`]) {
    const ok = await run(state, retry);
    assert.equal(ok.kind, 'file', retry);
    if (ok.kind === 'file') ok.reader.destroy();
  }
});

// ── ETag, 304, HEAD, file name ──

test('304 and HEAD answer without generating, with the same ETag and file name as the 200', async () => {
  await useWriter('stub');
  const state = stateOf(mixedDir());
  const srv = await serve(state);
  try {
    const first = await get(srv.base, `/s104?${q(3)}`);
    assert.equal(first.status, 200);
    const etag = String(first.headers.etag);
    assert.match(etag, WEAK_ETAG);
    assert.equal(first.headers['cache-control'], 'no-cache, no-transform');
    assert.equal(first.headers['content-type'], 'application/x-hdf5');
    const cd = String(first.headers['content-disposition']);
    const name = /^attachment; filename="([^"]+)"$/.exec(cd)![1];
    assert.match(name, FILE_NAME);
    assert.match(name, /_LAT_MERGED_/);
    const before = generationStats();
    for (const header of [etag, etag.replace(/^W\//, ''), `"nope", ${etag}`, '*']) {
      const r = await get(srv.base, `/s104?${q(3)}`, { 'If-None-Match': header });
      assert.equal(r.status, 304, header);
      assert.equal(r.body.length, 0);
      assert.equal(r.headers.etag, etag);
      assert.equal(r.headers['content-disposition'], cd, 'the 304 carries the 200 file name');
      assert.equal(r.headers['cache-control'], 'no-cache, no-transform');
    }
    const head = await get(srv.base, `/s104?${q(3)}`, {}, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers.etag, etag);
    assert.equal(head.headers['content-disposition'], cd, 'HEAD and 200 agree on the file name');
    assert.equal(head.headers['content-type'], 'application/x-hdf5');
    const after = generationStats();
    assert.equal(after.generations, before.generations, 'nothing was generated');
    assert.equal(after.reachedQueue, before.reachedQueue);
    // The 304 outcome carries the 200's file name.
    const nm = await run(state, q(3), { ifNoneMatch: etag });
    assert.deepEqual(nm, { kind: 'notModified', etag, fileName: name });
    assert.equal((await get(srv.base, `/s104?${q(3)}`, { 'If-None-Match': '"s104-0000000000000000000"' })).status, 200);
    // Errors go through HEAD too.
    assert.equal((await get(srv.base, `/s104?${q(3, '', '8,56,9,57')}`, {}, 'HEAD')).status, 404);
    assert.equal((await get(srv.base, `/s104?bbox=${BOX}&layout=stations`)).status, 400);
  } finally {
    await srv.close();
  }
});

test('file name: stable without an explicit window, distinct per box, source, verticalDatum, res and explicit window', () => {
  const now = T0;
  const name = (query: Record<string, unknown>, datum = 'lat', at = now): string =>
    s104FileName(parseS104Query({ bbox: BOX, ...query }, at) as any, datum);
  assert.match(name({}), FILE_NAME);
  assert.equal(name({}, 'lat', T0), name({}, 'lat', T0 + 5 * HOUR), 'the defaulted window is left out: stable from hour to hour');
  const base = name({});
  const others = [
    name({ bbox: '4.8,52.8,5.6,53.7' }),
    name({ source: 'wl:x' }),
    name({ verticalDatum: '23' }),
    name({ res: '2' }),
    name({ start: iso(T0) }),
    name({ end: iso(T0 + HOUR) }),
  ];
  assert.equal(new Set([base, ...others]).size, 7);
  assert.match(name({}, 'msl'), /_MSL_MERGED_/);
  assert.notEqual(name({}, 'msl'), base, 'distinct per served datum');
  assert.match(name({ source: 'wl:Some File/X.grb2' }), /^104TCSK_GRID_LAT_WL_SOME_FILE_X_GRB2_[0-9A-F]{8}\.h5$/);
  assert.match(name({}, ' Chart datum (local) '), /^104TCSK_GRID_CHART_DATUM_LOCAL_MERGED_/);
});

test('ETag: changes when a water-level file or a separation grid changes (load signatures); agrees with the /coverage source ETags', async () => {
  const files = {
    'B/B_wl_native.grb2': levels([0, 1, 2], 1),
    [SEP]: levels([0], 0.5),
    'A_wl_lat.grb2': levels([0, 1, 2], 2, { n: 5, d: 0.2 }),
  };
  const dir = dataDirOf(files);
  const d1 = load(dir);
  const req = parseS104Query(toQuery(q(2)), T0) as any;
  const c1 = s104Contributing(d1, req) as any;
  assert.equal(c1.series.length, 2);
  const e1 = s104Etag(d1, req, c1);
  assert.match(e1, WEAK_ETAG);
  const again = load(dir);
  assert.equal(s104Etag(again, req, s104Contributing(again, req) as any), e1, 'the same files give the same ETag');
  // Every contributing series' /coverage etag is what the ETag is built from.
  const cov = waterLevelSourcesOf(d1, box(BOX));
  for (const s of c1.series) assert.equal(cov.find((x) => x.id === d1.seriesIds.get(s))!.etag, waterLevelSourceEtag(d1, s));
  // Touch the separation grid (applied to B): the loaded data is unchanged, so is the ETag; after a reload it changes.
  const sep = path.join(dir, 'waterlevel', SEP);
  fs.utimesSync(sep, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  assert.equal(s104Etag(d1, req, c1), e1, 'the live disk is not read');
  const d2 = load(dir);
  const e2 = s104Etag(d2, req, s104Contributing(d2, req) as any);
  assert.notEqual(e2, e1, 'a changed separation grid changes the ETag');
  // A changed water-level file.
  const wl = path.join(dir, 'waterlevel', 'A_wl_lat.grb2');
  fs.writeFileSync(wl, encodeGrib2File(levels([0, 1, 2], 3, { n: 5, d: 0.2 })));
  fs.utimesSync(wl, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  const d3 = load(dir);
  assert.notEqual(s104Etag(d3, req, s104Contributing(d3, req) as any), e2);
  // The coverage etag of one contributing series changes -> the file ETag changes (even with the same fileSigs elsewhere).
  const tweaked = { ...d3, fileSigs: new Map(d3.fileSigs).set('A_wl_lat.grb2', '1:1') } as WaterLevelData;
  assert.notEqual(s104Etag(tweaked, req, s104Contributing(tweaked, req) as any), s104Etag(d3, req, s104Contributing(d3, req) as any));
  // The request is part of it.
  assert.notEqual(
    s104Etag(d3, { ...req, res: 2 }, s104Contributing(d3, { ...req, res: 2 }) as any),
    s104Etag(d3, req, s104Contributing(d3, req) as any),
  );
});

test('the job recomputes after a reload: the answer carries the new ETag', async () => {
  await useWriter('stub');
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2, 3], 1) });
  const state = stateOf(dir);
  const first = await run(state, q(3));
  assert.equal(first.kind, 'file');
  if (first.kind !== 'file') return;
  first.reader.destroy();
  const wl = path.join(dir, 'waterlevel', 'A_wl_lat.grb2');
  fs.writeFileSync(wl, encodeGrib2File(levels([0, 1, 2, 3], 2)));
  fs.utimesSync(wl, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  state.waterLevel!.invalidate();
  const second = await run(state, q(3));
  assert.equal(second.kind, 'file');
  if (second.kind !== 'file') return;
  second.reader.destroy();
  assert.notEqual(second.etag, first.etag);
  assert.equal(second.fileName, first.fileName, 'the name does not follow the data');
});

test('waterLevelSeriesMtime: an unstable load signature is ignored, an ordinary one is read', () => {
  const data = load(dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], 1) }));
  const series = data.series[0];
  const [file] = series.files;
  data.fileSigs.set(file, '1234:1700000000000');
  assert.equal(waterLevelSeriesMtime(data, series), 1700000000000);
  data.fileSigs.set(file, 'unstable:1234:1700000000000');
  assert.equal(waterLevelSeriesMtime(data, series), null, 'not the size (1234) read as a time');
});

test('a generation that loaded before a stop and restart is not served: 503 and the reader is destroyed', async () => {
  await useWriter('stub');
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1], 1) });
  const state = stateOf(dir);
  const real = state.waterLevel!;
  let gets = 0;
  // The plugin restarts while the job runs: the second get() (the job's) installs a NEW holder, as start() does, and the live
  // `running` flag stays true throughout.
  const wrapper = {
    ...real,
    get: async () => {
      const level = await real.get();
      if (++gets === 2) state.waterLevel = createWaterLevelHolder(dir, '');
      return level;
    },
  } as typeof real;
  state.waterLevel = wrapper;
  const out = await run(state, q(1), { isRunning: () => true });
  assert.equal(gets, 2, 'the job loaded from the old holder');
  assert.equal(out.kind, 'error');
  assert.equal(out.kind === 'error' && out.status, 503);
  assert.deepEqual(out.kind === 'error' && out.body, { error: 'signalk-tidal-currents is not running' });
  await until(() => leftovers().length === 0, 'the unserved file is released');
  const again = await run(state, q(1), { isRunning: () => true });
  assert.equal(again.kind, 'file', 'the new holder serves');
  if (again.kind === 'file') again.reader.destroy();
});

test('a queued job recomputes after a reload: the in-queue answer carries the NEW ETag and equals a fresh computation', async () => {
  await useWriter('stub');
  // 7 hourly times: the stub writer hangs on the first job (6 h window = 7 times) until it is aborted.
  const dir = dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2, 3, 4, 5, 6], 1) });
  const state = stateOf(dir);
  const wl = path.join(dir, 'waterlevel', 'A_wl_lat.grb2');
  const reached = generationStats().reachedQueue;
  const ac = new AbortController();
  const stalled = run(state, q(6), { signal: ac.signal }).catch((e) => e);
  await until(() => generationStats().reachedQueue === reached + 1 && generationStats().queue.running, 'the first job runs');
  const second = run(state, q(2));
  await until(() => generationStats().queue.waiting === 1, 'the second request waits in the queue');
  // The ETag the second request queued under = the one of the data as loaded now.
  const req = parseS104Query(toQuery(q(2)), T0) as any;
  const before = load(dir);
  const queued = s104Etag(before, req, s104Contributing(before, req) as any);
  fs.writeFileSync(wl, encodeGrib2File(levels([0, 1, 2, 3, 4, 5, 6], 2)));
  fs.utimesSync(wl, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  state.waterLevel!.invalidate();
  ac.abort();
  assert.ok((await stalled) instanceof Error, 'the stalled request was aborted');
  const out = await second;
  assert.equal(out.kind, 'file');
  if (out.kind !== 'file') return;
  out.reader.destroy();
  const after = load(dir);
  const fresh = s104Etag(after, req, s104Contributing(after, req) as any);
  assert.notEqual(out.etag, queued, 'not the ETag computed at queue time');
  assert.equal(out.etag, fresh, 'the fresh computation');
  await until(idle, 'the queue is idle');
});

test('contributors: the ETag follows every examined series (a non-contributor can turn into one); the contributing list is exact', async () => {
  const files = (aValue: number, cValue: number): Record<string, EncodeField[]> => ({
    // Rank = finest grid first: A, B, C. A has ONE slot, at 2 h (inside the 0..2 h window).
    'A_wl_lat.grb2': levels([2], aValue, { n: 9, d: 0.05, la1: 52.9, lo1: 4.9 }),
    'B_wl_lat.grb2': levels([0, 1, 2], 2, { n: 5, d: 0.1 }),
    'C_wl_lat.grb2': levels([0, 1, 2], cValue, { n: 4, d: 0.2, la1: 52.8, lo1: 4.8 }),
  });
  const req = parseS104Query(toQuery(q(2)), T0) as any;
  const idsOf = (data: WaterLevelData, cs: any): string[] => cs.series.map((s: LevelSeries) => data.seriesIds.get(s));
  // C is all land: it does not contribute (and shadows nothing).
  const dirC = dataDirOf(files(1, NaN));
  const d1 = load(dirC);
  const c1 = s104Contributing(d1, req) as any;
  assert.deepEqual(idsOf(d1, c1), ['wl:A_wl_lat.grb2', 'wl:B_wl_lat.grb2']);
  assert.equal(c1.examined.length, 3, 'C took part in the decision');
  const e1 = s104Etag(d1, req, c1);
  // C's file changes (all land still): it could have become a contributor, so the ETag follows it.
  const wlC = path.join(dirC, 'waterlevel', 'C_wl_lat.grb2');
  fs.writeFileSync(wlC, encodeGrib2File(levels([0, 1, 2, 3], NaN, { n: 4, d: 0.2, la1: 52.8, lo1: 4.8 })));
  fs.utimesSync(wlC, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  const d2 = load(dirC);
  assert.notEqual(d2.fileSigs.get('C_wl_lat.grb2'), d1.fileSigs.get('C_wl_lat.grb2'), 'the premise: C changed on disk');
  assert.notEqual(s104Etag(d2, req, s104Contributing(d2, req) as any), e1, 'a changed non-contributor can flip: the ETag changes');
  // ... and when C then really has values it contributes.
  fs.writeFileSync(wlC, encodeGrib2File(levels([0, 1, 2], 7, { n: 4, d: 0.2, la1: 52.8, lo1: 4.8 })));
  fs.utimesSync(wlC, new Date(Date.now() + 19000), new Date(Date.now() + 19000));
  const d3 = load(dirC);
  assert.deepEqual(idsOf(d3, s104Contributing(d3, req)), ['wl:A_wl_lat.grb2', 'wl:B_wl_lat.grb2', 'wl:C_wl_lat.grb2']);
  // A contributes and shadows B, so a change of A changes the file.
  const dirA = dataDirOf(files(1, NaN));
  const a1 = load(dirA);
  const ea1 = s104Etag(a1, req, s104Contributing(a1, req) as any);
  const wlA = path.join(dirA, 'waterlevel', 'A_wl_lat.grb2');
  fs.writeFileSync(wlA, encodeGrib2File(levels([2], 5, { n: 9, d: 0.05, la1: 52.9, lo1: 4.9 })));
  fs.utimesSync(wlA, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  const a2 = load(dirA);
  assert.notEqual(s104Etag(a2, req, s104Contributing(a2, req) as any), ea1, 'A contributes: its file changes the ETag');
});

test('a higher series without a node in a small box does not blank the lower one: values of the lower series, HEAD / 304 agree with the 200', async () => {
  await useWriter('stub');
  const SMALL = '5.05,53.05,5.15,53.15';
  const dir = dataDirOf({
    // H: direct (lat), COARSE, ranks first; its nodes (4.5 / 5.5 / 6.5 x 52.5 / 53.5 / 54.5) miss the box, its bilinear covers it.
    'H_wl_lat.grb2': levels([0, 1, 2], 1, { n: 3, d: 1, la1: 52.5, lo1: 4.5 }),
    // S: converted (native + separation grid), fine, ranks after H; one node (5.1, 53.1) lies in the box.
    'B/B_wl_native.grb2': levels([0, 1, 2], 2),
    [SEP]: levels([0], 0.5),
  });
  const data = load(dir);
  assert.deepEqual(
    data.groups[0].series.map((s) => data.seriesIds.get(s)),
    ['wl:H_wl_lat.grb2', 'wl:B/B_wl_native.grb2'],
    'the premise: H ranks first',
  );
  const req = parseS104Query(toQuery(q(2, '', SMALL)), T0) as any;
  const c = s104Contributing(data, req) as any;
  assert.deepEqual(
    c.series.map((s: LevelSeries) => data.seriesIds.get(s)),
    ['wl:B/B_wl_native.grb2'],
    'H has no node in the box: not a contributor',
  );
  assert.equal(c.verticalDatum, data.groups[0].verticalDatum, 'the same datum group');
  const out = await sampleS104Grid(
    sampleOf(data, { box: box(SMALL), end: T0 + 2 * HOUR, series: c.series, verticalDatum: c.verticalDatum }),
  );
  assert.equal(out.instances.length, 1);
  assert.equal(out.instances[0].datasetId, 'wl:B/B_wl_native.grb2');
  assert.ok(out.values[0].heights.every((h) => Array.from(h).some((x) => Math.abs(x - 2.5) < 1e-6)));
  // The whole route: 200, HEAD and If-None-Match agree.
  const state = stateOf(dir);
  const query = q(2, '', SMALL);
  const head = await run(state, query, { headOnly: true });
  assert.equal(head.kind, 'head');
  const nm = await run(state, query, { ifNoneMatch: (head as any).etag });
  assert.equal(nm.kind, 'notModified');
  const file = await run(state, query);
  assert.equal(file.kind, 'file');
  if (file.kind !== 'file') return;
  file.reader.destroy();
  assert.equal(file.etag, (head as any).etag);
  assert.equal(file.fileName, (head as any).fileName);
  assert.equal(file.verticalDatum, c.verticalDatum);
  await until(idle, 'the queue is idle');
});

// ── Writer ──

test('501 without the writer, 503 while stopped', async () => {
  await hooks.reset();
  hooks.configure({ tmpBase, probe: () => ({ ok: false, reason: 'S-100 output needs the optional package (test)' }) });
  const state = stateOf(mixedDir());
  const srv = await serve(state);
  try {
    const r = await get(srv.base, `/s104?${q(3)}`);
    assert.equal(r.status, 501);
    assert.deepEqual(r.json(), { error: 'S-100 output needs the optional package (test)' });
    await assert.rejects(
      createS100Api(state, () => true).s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + HOUR) }),
      (e: any) => e instanceof CurrentsApiError && e.status === 501,
    );
    srv.setRunning(false);
    const stopped = await get(srv.base, `/s104?${q(3)}`);
    assert.equal(stopped.status, 503);
    assert.deepEqual(stopped.json(), { error: 'signalk-tidal-currents is not running' });
    await assert.rejects(createS100Api(state, () => false).s104(BOX_OBJ), (e: any) => e.status === 503);
    const out = await runS104(state, { bbox: BOX }, { isRunning: () => false });
    assert.equal(out.kind === 'error' && out.status, 503);
  } finally {
    await srv.close();
  }
});

// ── The shared queue ──

test('/s111 and /s104 share ONE queue: a busy /s111 generation holds an /s104 request back', async () => {
  await useWriter('stub');
  // A current file with 7 hourly times: the stub writer hangs on a series of 7 times.
  const grib = createGribSource(
    gribDirOf({ 'cur.grb2': [0, 1, 2, 3, 4, 5, 6].flatMap((h) => uvFields(52.9, 4.9, 0.1, 5, { forecastHours: h })) }),
    0,
  );
  const state = stateOf(dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2], 1) }), { grib });
  const srv = await serve(state);
  try {
    const reached = s111Stats().reachedQueue;
    const stalled = open(srv.base, `/s111?bbox=${BOX}&${win(6)}`);
    await until(() => s111Stats().reachedQueue === reached + 1 && s111Stats().queue.running, 'the /s111 job runs');
    const gens = generationStats().generations;
    const mine = open(srv.base, `/s104?${q(2)}`);
    await until(() => generationStats().reachedQueue === reached + 2, 'the /s104 request reached the queue');
    assert.equal(generationStats().queue.waiting, 1, 'it waits behind the /s111 job');
    assert.equal(generationStats().generations, gens, 'no second generation runs concurrently');
    stalled.req.destroy();
    await stalled.result;
    const r = await mine.result;
    assert.equal(r?.status, 200, 'it runs once the queue is free');
    await until(idle, 'the queue is idle');
    assert.equal(generationStats().pool?.leased, false, 'the one pool was released');
    assert.equal(s111Stats().generations, generationStats().generations);
  } finally {
    await srv.close();
  }
});

// ── In-process ──

test('in-process: metadata and bytes equal the HTTP answer; errors are CurrentsApiError; 304; AbortError; destroy()', async () => {
  await useWriter('stub');
  const state = stateOf(mixedDir());
  const srv = await serve(state);
  const api = createS100Api(state, () => true);
  try {
    const http200 = await get(srv.base, `/s104?${q(3)}`);
    const r = await api.s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR) });
    assert.ok(!r.notModified);
    if (r.notModified) return;
    assert.equal(r.etag, http200.headers.etag);
    assert.equal(r.fileName, /filename="([^"]+)"/.exec(String(http200.headers['content-disposition']))![1]);
    assert.deepEqual(
      [r.layout, r.dataCodingFormat, r.verticalDatum, r.servedDatum, r.datumValidated, r.source],
      ['grid', 2, 23, 'lat', false, 'merged'],
    );
    assert.equal(r.size, http200.body.length);
    const bytes = await r.bytes();
    assert.deepEqual(Buffer.from(bytes), http200.body, 'the stub writes a fixed answer');
    await assert.rejects(r.bytes(), /already consumed/);
    assert.match(r.etag, WEAK_ETAG);

    const nm = await api.s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), ifNoneMatch: r.etag });
    assert.deepEqual(nm, { notModified: true, etag: r.etag, fileName: r.fileName });

    const other = await api.s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), verticalDatum: 3, res: 2 });
    assert.ok(!other.notModified && other.verticalDatum === 3 && other.servedDatum === 'msl');
    const chunks: Buffer[] = [];
    if (!other.notModified) for await (const c of other.chunks()) chunks.push(Buffer.from(c));
    assert.ok(Buffer.concat(chunks).length > 0);

    const d = await api.s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR) });
    if (!d.notModified) d.destroy();

    for (const [opts, status] of [
      [{ verticalDatum: -1 }, 400],
      [{ res: 0 }, 400],
      [{ source: 'nope' }, 400],
      [{ verticalDatum: 12 }, 404],
    ] as const)
      await assert.rejects(
        api.s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + HOUR), ...opts }),
        (e: any) => e instanceof CurrentsApiError && e.status === status,
      );
    await assert.rejects(
      createS100Api(stateOf(null), () => true).s104(BOX_OBJ),
      (e: any) => e instanceof CurrentsApiError && e.status === 503 && (e.body as any).error === NO_WATER_LEVEL_DATA,
    );
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(api.s104(BOX_OBJ, { signal: ac.signal }), { name: 'AbortError' });
    await until(() => leftovers().length === 0, 'the temp dirs are gone');
    assert.equal(generationStats().pool?.leased, false);
  } finally {
    await srv.close();
  }
});

// ── Real writer round trip ──

test('real writer: the file reads back with verticalDatum and the sampled heights (within 0.01 m)', { skip: skipReal }, async () => {
  await useWriter('real');
  const dir = dataDirOf({
    'B/B_wl_native.grb2': levels([0, 1, 2, 3], (h) => Array.from({ length: 25 }, (_, k) => (k === 6 ? NaN : 1 + 0.0137 * k + 0.1 * h))),
    [SEP]: levels([0], 0.5),
    'A_wl_msl.grb2': levels([0, 1, 2, 3], 9),
  });
  const state = stateOf(dir);
  const api = createS100Api(state, () => true);
  const r = await api.s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR) });
  assert.ok(!r.notModified);
  if (r.notModified) return;
  const bytes = await r.bytes();
  assert.equal(bytes.length, r.size);
  const data = load(dir);
  const series = data.groups[0].series;
  assert.equal(data.groups[0].verticalDatum, 23);
  const expected: S104Data = await sampleS104Grid({ ...sampleOf(data), series, ids: data.seriesIds });
  const { openS104 } = await readerOf('s104');
  const ds = await openS104(bytes);
  let compared = 0;
  try {
    assert.equal(ds.verticalDatum, 23);
    assert.equal(ds.series.length, expected.instances.length);
    expected.instances.forEach((inst, k) => {
      const s = ds.series[k];
      assert.deepEqual(s.times, inst.times.map(iso));
      assert.equal(s.geometry.kind, 'grid');
      inst.times.forEach((_, t) => {
        const read = s.read(t).height as Float32Array;
        const want = expected.values[k].heights[t];
        assert.equal(read.length, want.length);
        for (let i = 0; i < want.length; i++) {
          if (Number.isNaN(want[i])) assert.ok(Number.isNaN(read[i]), `node ${i} is FILL`);
          else {
            assert.ok(Math.abs(read[i] - want[i]) <= 0.01, `h ${t}/${i}: ${read[i]} vs ${want[i]}`);
            compared++;
          }
        }
      });
    });
  } finally {
    ds.close();
  }
  assert.equal(compared, 4 * 24);
  // A second datum is a second, separate file.
  const msl = await api.s104(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), verticalDatum: 3 });
  assert.ok(!msl.notModified);
  if (msl.notModified) return;
  const mds = await openS104(await msl.bytes());
  try {
    assert.equal(mds.verticalDatum, 3);
    assert.ok(Math.abs((mds.series[0].read(0).height as Float32Array)[0] - 9) <= 0.01);
  } finally {
    mds.close();
  }
  await until(() => leftovers().length === 0, 'the temp dirs are gone');
});

/** Two lakes, each on its own Low Water Datum, and a finer MSL level over the first one. */
const lakesDir = (): string =>
  dataDirOf({
    'erie_wl_lwd.grb2': levels([0, 1], 0.5),
    'huron_wl_lwd.grb2': levels([0, 1], 0.2, { la1: 53.5 }),
    'sea_wl_msl.grb2': levels([0, 1], 9, { n: 9, d: 0.05 }),
  });

test('LWD: /coverage lists it as eligible with its name; verticalDatum=24 picks it; no other datum ever returns it', async () => {
  await useWriter('stub');
  const state = stateOf(lakesDir());
  const api = createS100Api(state, () => true);
  const cov = await api.coverage({ west: 4.8, south: 52.8, east: 5.4, north: 54 }, { quantity: 'waterLevel' });
  assert.deepEqual(
    cov.files.map((f) => [f.product, (f as { verticalDatum: number }).verticalDatum, f.sources]),
    [
      ['S-104', 24, ['wl:erie_wl_lwd.grb2', 'wl:huron_wl_lwd.grb2']],
      ['S-104', 3, ['wl:sea_wl_msl.grb2']],
    ],
  );
  const erie = cov.sources.find((s) => s.id === 'wl:erie_wl_lwd.grb2')!;
  assert.deepEqual([erie.datum, erie.servedDatum, erie.s100VerticalDatum, erie.s104Eligible], ['lwd', 'lwd', 24, true]);

  for (const extra of ['', 'verticalDatum=24', 'source=wl:erie_wl_lwd.grb2']) {
    const o = await run(state, q(1, extra));
    assert.equal(o.kind, 'file', extra);
    if (o.kind !== 'file') continue;
    o.reader.destroy();
    assert.deepEqual([o.verticalDatum, o.servedDatum], [24, 'lwd'], extra);
    assert.match(o.fileName, /_LWD_/);
  }
  const msl = await run(state, q(1, 'verticalDatum=3'));
  assert.equal(msl.kind, 'file');
  if (msl.kind === 'file') {
    msl.reader.destroy();
    assert.equal(msl.servedDatum, 'msl');
  }
  for (const code of [12, 23, 44]) assert.equal(errOf(await run(state, q(1, `verticalDatum=${code}`))).status, 404, String(code));
  // Only LWD in the box: MSL is a 404, and the LWD source itself refuses to be MSL.
  assert.equal(errOf(await run(state, q(1, 'verticalDatum=3', '4.8,53.6,5.6,54'))).status, 404);
  const mismatch = errOf(await run(state, q(1, 'source=wl:erie_wl_lwd.grb2&verticalDatum=3')));
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.body.error, /24 \(lwd\), not 3/);
});

test(
  'real writer: a box over two lakes is one LWD file with code 24 and one instance per lake, values unshifted',
  { skip: skipReal },
  async () => {
    await useWriter('real');
    const api = createS100Api(stateOf(lakesDir()), () => true);
    const r = await api.s104({ west: 4.8, south: 52.8, east: 5.4, north: 54 }, { start: iso(T0), end: iso(T0 + HOUR) });
    assert.ok(!r.notModified);
    if (r.notModified) return;
    const bytes = await r.bytes();
    const { openS104 } = await readerOf('s104');
    const { openH5 } = await readerOf('hdf5');
    const { attrs } = (await openH5(bytes)).file;
    assert.deepEqual(
      [attrs.verticalDatum, attrs.verticalDatumReference].map((a) => Number(a.value)),
      [24, 1],
    );
    const ds = await openS104(bytes);
    try {
      assert.equal(ds.verticalDatum, 24);
      assert.equal(ds.series.length, 2);
      const heights = ds.series.map((s: any) => [...(s.read(0).height as Float32Array)].filter((v) => !Number.isNaN(v)));
      for (const v of heights[0]) near(v, 0.5, 0.011);
      for (const v of heights[1]) near(v, 0.2, 0.011);
      assert.ok(heights[0].length > 0 && heights[1].length > 0);
    } finally {
      ds.close();
    }
  },
);

test('prepareLevelSeries rejects with AbortError when the signal aborts between chunks, and before a series', async () => {
  const data = load(dataDirOf({ 'A_wl_lat.grb2': levels([0, 1, 2], 1, { n: 60, d: 0.01 }) }));
  const ac = new AbortController();
  let turns = 0;
  await assert.rejects(
    prepareLevelSeries(
      data.series,
      async () => {
        if (++turns === 2) ac.abort();
      },
      ac.signal,
    ),
    (e: any) => e.name === 'AbortError',
  );
  assert.equal(turns, 2, 'it stopped at the first check after the abort');
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(prepareLevelSeries(data.series, undefined, pre.signal), (e: any) => e.name === 'AbortError');
});
