// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s111` and the in-process `tidalCurrentsS100.s111` (src/s100S111Route.ts, the stubs in src/api.ts, the handle in
 * src/currentsS100Api.ts). Synthetic fixtures; a real HTTP server on a loopback port. Tests that need real HDF5 use the
 * real writer and skip without it; the others run the writer child in `stub` mode (a fake writer, no package needed),
 * which also gives a deterministic stalled job (a series with 7 times hangs) for the queue tests.
 * No timing asserts: waits are "until the condition holds" with a generous deadline.
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { getEventListeners } from 'node:events';
import { Writable } from 'node:stream';
import { after, test as nodeTest, type TestContext } from 'node:test';

import { ApiState, handleS111, registerS100Routes } from '../dist/api.js';
import { createResolveCtxForBox, parseBboxWrap } from '../dist/bbox.js';
import { CurrentsApiError } from '../dist/currentsApi.js';
import { createS100Api } from '../dist/currentsS100Api.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { stationReachKm } from '../dist/resolve.js';
import { QueueFullError } from '../dist/s100Queue.js';
import { S100BudgetError, S100NoDataError, S100RequestError, sampleS111Grid } from '../dist/s100Sample.js';
import { sampleS111Stations } from '../dist/s100SampleStations.js';
import { mapS111Failure, plainDecimal, runS111, s111Stats } from '../dist/s100S111Route.js';
import type { S111Data } from '../dist/s100Types.js';
import { S100UnavailableError, pipeS100Stream, s100WriterAvailable, s100WriterTestHooks as hooks } from '../dist/s100Writer.js';
import { createUtcefSource } from '../dist/utcef.js';
import { encodeGrib2File } from './grib2-testutil.js';
import { HOUR, ROOT, T0, UtcefStationSpec, gribDirOf, uvFields, writeUtcefDir } from './grid-testutil.js';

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

const tmpBase = fs.mkdtempSync(path.join(ROOT, 's111-tmp-'));
async function useWriter(mode: 'real' | 'stub'): Promise<void> {
  await hooks.reset();
  hooks.configure({ tmpBase, ...(mode === 'stub' ? { stub: true } : {}) });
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
const idle = (): boolean => !s111Stats().queue.running && s111Stats().queue.waiting === 0;

// ── Fixtures ──

type Fields = ReturnType<typeof uvFields>;
const series = (hours: number[]): Fields => hours.flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.4, v: 0.2, forecastHours: h }));
/** 7 x 7 nodes; the first column is land (NaN) at every time. */
const landyU = Array.from({ length: 49 }, (_, i) => (i % 7 === 0 ? NaN : 0.3 + 0.01 * i));
const landyV = Array.from({ length: 49 }, (_, i) => (i % 7 === 0 ? NaN : -0.2 + 0.005 * i));
const landy = (hours: number[]): Fields => hours.flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: landyU, v: landyV, forecastHours: h }));
const allLand = (hours: number[]): Fields =>
  hours.flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: new Array(49).fill(NaN), v: new Array(49).fill(NaN), forecastHours: h }));

const stateOf = (o: { grib?: Record<string, Fields>; utcef?: Record<string, UtcefStationSpec[]>; stack?: any[] }): ApiState => ({
  data: null,
  error: null,
  preferGrib: true,
  grib: o.grib ? createGribSource(gribDirOf(o.grib), 0) : undefined,
  utcef: o.utcef ? createUtcefSource(writeUtcefDir(o.utcef), 0) : undefined,
  datasetRank: o.stack ? () => o.stack! : undefined,
});

const BOX = '4.8,52.8,5.6,53.6';
const BOX_OBJ = { west: 4.8, south: 52.8, east: 5.6, north: 53.6 };
const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const win = (hours: number): string => `start=${iso(T0)}&end=${iso(T0 + hours * HOUR)}`;
const gridQ = (hours: number, box = BOX): string => `/s111?bbox=${box}&${win(hours)}`;
const SPECS: UtcefStationSpec[] = [
  ['S1', 53.2, 5.2],
  ['S2', 53.4, 5.4],
  ['S3', 53.0, 5.3],
];
/** Ten hourly slots: a window of N slots gives the stub a series of N times (7 hangs, 9 = 300 kB, 10 = 10 MB). */
const TEN = (): Record<string, Fields> => ({ 'h.grb2': series([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) });
const HANG = 6; // hours: 7 times
const stubStack = [{ id: 'A', type: 'grib2', files: ['h.grb2'] }];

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

/** A request on its own connection; `result` never rejects (an aborted request gives `undefined`). */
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
async function get(base: string, p: string, headers: http.OutgoingHttpHeaders = {}): Promise<Got> {
  const got = await open(base, p, headers).result;
  assert.ok(got, 'the request completed');
  return got;
}

/** Holds the generation queue busy with a stalled job (stub: 7 times hang) until the returned `release()`. */
async function stall(base: string): Promise<{ req: http.ClientRequest; release: () => Promise<void> }> {
  const reached = s111Stats().reachedQueue;
  const c = open(base, `/s111?bbox=${BOX}&${win(HANG)}`);
  await until(() => s111Stats().reachedQueue === reached + 1 && s111Stats().queue.running, 'the stalled job runs');
  return {
    req: c.req,
    release: async () => {
      c.req.destroy();
      await c.result;
      await until(idle, 'the stalled job is gone');
    },
  };
}

// ── Read-back helpers (real writer) ──

const SPEED_TOL = 0.005 + 1e-6;
const angDiff = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);

async function assertFileEquals(bytes: Uint8Array, data: S111Data, what: string): Promise<number> {
  const { openS111 } = await readerOf('s111');
  const ds = await openS111(bytes);
  let compared = 0;
  try {
    assert.equal(ds.series.length, data.instances.length, what);
    data.instances.forEach((inst, k) => {
      const s = ds.series[k];
      assert.deepEqual(
        s.times,
        inst.times.map((t) => new Date(t).toISOString().replace('.000Z', 'Z')),
        what,
      );
      assert.equal(s.geometry.kind, inst.grid ? 'grid' : 'points');
      inst.times.forEach((_, t) => {
        const read = s.read(t);
        const sp = data.values[k].speeds[t];
        const di = data.values[k].directions[t];
        assert.equal(read.speed.length, sp.length, what);
        for (let i = 0; i < sp.length; i++) {
          if (Number.isNaN(sp[i])) assert.ok(Number.isNaN(read.speed[i]) && Number.isNaN(read.direction[i]), `${what}: node ${i} is FILL`);
          else {
            assert.ok(Math.abs(read.speed[i] - sp[i]) <= SPEED_TOL, `${what}: speed ${i}`);
            assert.ok(angDiff(read.direction[i], di[i]) <= 0.5 + 1e-4, `${what}: direction ${i}`);
            compared++;
          }
        }
      });
    });
  } finally {
    ds.close();
  }
  return compared;
}
const countNaN = (d: S111Data): number => d.values.reduce((a, v) => a + v.speeds.reduce((b, s) => b + s.filter(Number.isNaN).length, 0), 0);

const FILE_NAME = /^S111_tidal-currents_(grid|stations)_[a-z0-9.-]+_[a-z0-9-]+_[0-9a-f]{8}\.h5$/;
const WEAK_ETAG = /^W\/"s111-[0-9a-f]{20}"$/;

// ── 200: the file ──

test('200 grid: headers, and the file holds the sampler values (FILL on land)', { skip: skipReal }, async () => {
  await useWriter('real');
  const state = stateOf({ grib: { 'a.grb2': landy([0, 1, 2, 3]) } });
  const srv = await serve(state);
  try {
    const r = await get(srv.base, gridQ(3));
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/x-hdf5');
    assert.equal(Number(r.headers['content-length']), r.body.length, 'Content-Length is the number of bytes received');
    assert.match(String(r.headers.etag), WEAK_ETAG);
    assert.equal(r.headers['cache-control'], 'no-cache, no-transform');
    const cd = /^attachment; filename="([^"]+)"$/.exec(String(r.headers['content-disposition']));
    assert.ok(cd && FILE_NAME.test(cd[1]), String(r.headers['content-disposition']));
    assert.ok(cd[1].includes('_grid_'));

    const box = parseBboxWrap(BOX);
    assert.ok(!('error' in box));
    const expected = await sampleS111Grid(state, { box: box as any, start: T0, end: T0 + 3 * HOUR });
    assert.ok(countNaN(expected) > 0, 'the premise: land nodes are FILL');
    assert.ok((await assertFileEquals(r.body, expected, 'grid')) > 20);
    assert.equal(s111Stats().pool?.leased, false, 'the answer lease was released');
  } finally {
    await srv.close();
  }
  await until(() => leftovers().length === 0, 'the temp dir is gone');
});

test('200 stations: headers and the file holds the sampler values', { skip: skipReal }, async () => {
  await useWriter('real');
  const state = stateOf({ utcef: { 'u.utcef': SPECS } });
  const srv = await serve(state);
  try {
    const r = await get(srv.base, `/s111?bbox=${BOX}&layout=stations&step=PT1H&${win(3)}`);
    assert.equal(r.status, 200, r.body.toString());
    assert.equal(r.headers['content-type'], 'application/x-hdf5');
    assert.equal(Number(r.headers['content-length']), r.body.length);
    assert.match(String(r.headers.etag), WEAK_ETAG);
    assert.match(String(r.headers['content-disposition']), /filename="S111_tidal-currents_stations_surface_merged_[0-9a-f]{8}\.h5"/);
    const box = parseBboxWrap(BOX);
    const expected = await sampleS111Stations(state, { box: box as any, start: T0, end: T0 + 3 * HOUR, stepMs: HOUR });
    assert.ok((await assertFileEquals(r.body, expected, 'stations')) >= 3 * 4);
  } finally {
    await srv.close();
  }
});

// ── 304 ──

test('304: a matching If-None-Match (weak, stripped, listed, *) answers without generating', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ grib: { 'a.grb2': series([0, 1, 2, 3]) } }));
  try {
    const first = await get(srv.base, gridQ(3));
    assert.equal(first.status, 200);
    const etag = String(first.headers.etag);
    const cd = String(first.headers['content-disposition']);
    const before = s111Stats();
    for (const header of [etag, etag.replace(/^W\//, ''), `"nope", ${etag}`, `W/"other", ${etag.replace(/^W\//, '')}`, '*']) {
      const r = await get(srv.base, gridQ(3), { 'If-None-Match': header });
      assert.equal(r.status, 304, header);
      assert.equal(r.body.length, 0);
      assert.equal(r.headers.etag, etag);
      assert.equal(r.headers['content-disposition'], cd, 'the 304 carries the 200 file name');
      assert.equal(r.headers['cache-control'], 'no-cache, no-transform');
    }
    const after = s111Stats();
    assert.equal(after.generations, before.generations, 'no generation ran');
    assert.equal(after.reachedQueue, before.reachedQueue, 'nothing reached the queue');
    const other = await get(srv.base, gridQ(3), { 'If-None-Match': '"s111-0000000000000000000"' });
    assert.equal(other.status, 200, 'a different tag is a 200');
  } finally {
    await srv.close();
  }
});

// ── Errors ──

test('400, 404 and 503 answers (no data, bad parameters, nothing in the box)', async () => {
  await useWriter('stub');
  const srv = await serve(
    stateOf({
      grib: { 'a.grb2': series([0, 1, 2, 3]), 'land.grb2': allLand([0, 1, 2]) },
      stack: [{ id: 'A', type: 'grib2', files: ['a.grb2'] }],
    }),
  );
  const empty = await serve({ data: null, error: null });
  try {
    const bad = await get(srv.base, '/s111');
    assert.equal(bad.status, 400);
    assert.match(bad.json().error, /bbox is required/);
    assert.equal((await get(srv.base, `/s111?bbox=${BOX}&step=PT1H`)).status, 400, 'step with a grid');
    assert.equal((await get(srv.base, `/s111?bbox=${BOX}&start=${iso(T0)}&start=${iso(T0)}`)).status, 400, 'a repeated parameter');
    assert.equal((await get(srv.base, `/s111?bbox=${BOX}&source=nope`)).status, 400, 'an unknown source');

    const off = await get(srv.base, gridQ(3, '8,56,9,57'));
    assert.equal(off.status, 404, 'a box off the grid');
    assert.match(off.json().error, /no GRIB/);
    const none = await get(srv.base, `/s111?bbox=8,56,9,57&source=A&${win(3)}`);
    assert.equal(none.status, 404, 'a known dataset with nothing in the box');
    assert.match(none.json().error, /no GRIB|no data in the requested box/);

    const noData = await get(empty.base, gridQ(3));
    assert.equal(noData.status, 503);
    assert.deepEqual(noData.json(), { error: 'no current data loaded' });
    assert.equal(s111Stats().pool?.leased ?? false, false, 'no lease left behind');
  } finally {
    await srv.close();
    await empty.close();
  }
});

test('404 when the box holds only land values', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ grib: { 'land.grb2': allLand([0, 1, 2]) } }));
  try {
    const r = await get(srv.base, gridQ(2));
    assert.equal(r.status, 404, r.body.toString());
    assert.match(r.json().error, /no GRIB values/);
    assert.equal(s111Stats().pool?.leased ?? false, false, 'the lease is released on an error');
  } finally {
    await srv.close();
  }
});

test('413: the body carries values, budget, steps and a suggestion in the wire vocabulary', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ utcef: { 'u.utcef': SPECS } }));
  try {
    const q = `/s111?bbox=${BOX}&layout=stations&step=PT1S&start=${iso(T0)}&end=${iso(T0 + 24 * HOUR)}`;
    const r = await get(srv.base, q);
    assert.equal(r.status, 413, r.body.toString());
    const b = r.json();
    assert.equal(b.steps, 86_401);
    assert.equal(b.values, 3 * 86_401);
    assert.equal(b.budget, 4_000_000);
    assert.equal(b.suggestion.step, 'PT8S');
    assert.equal(b.suggestion.end, new Date(T0 + 19_999_000).toISOString());
    assert.equal(b.suggestion.res, undefined);
    assert.equal(b.bound, undefined);
    assert.match(b.error, /time steps in one instance/);
  } finally {
    await srv.close();
  }
});

test('error mapping: 413 with bound and res, 404/400/501, queue full, abort, anything else is a bare 500', () => {
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (m: unknown) => void logged.push(String(m));
  try {
    const b = mapS111Failure(
      new S100BudgetError(100, 10, { stride: 2, end: T0 + 2 * HOUR, stepMs: 7_200_000 }, 30_000, { stride: 4, end: T0, stepMs: 3_600_000 }),
    ) as any;
    assert.equal(b.status, 413);
    assert.deepEqual(b.body.suggestion, { res: 2, end: new Date(T0 + 2 * HOUR).toISOString(), step: 'PT2H' });
    assert.deepEqual(b.body.bound, { res: 4, end: new Date(T0).toISOString(), step: 'PT1H' });
    assert.equal(b.body.steps, 30_000);
    assert.deepEqual((mapS111Failure(new S100BudgetError(100, 10, {})) as any).body.suggestion, {});
    assert.equal((mapS111Failure(new S100NoDataError('x')) as any).status, 404);
    assert.equal((mapS111Failure(new S100RequestError('x')) as any).status, 400);
    assert.deepEqual(mapS111Failure(new S100UnavailableError('no h5')), { kind: 'error', status: 501, body: { error: 'no h5' } });
    const full = mapS111Failure(new QueueFullError(7)) as any;
    assert.equal(full.status, 503);
    assert.equal(full.retryAfterSec, 7);
    assert.equal(full.body.retryAfterSec, 7);
    assert.throws(() => mapS111Failure(new DOMException('gone', 'AbortError')), { name: 'AbortError' });
    assert.deepEqual(mapS111Failure(new Error('secret path /etc/x')), { kind: 'error', status: 500, body: { error: 's111 unavailable' } });
    assert.ok(
      logged.some((l) => l.includes('[signalk-tidal-currents]') && l.includes('secret path')),
      'the cause is logged, not sent',
    );
  } finally {
    console.warn = warn;
  }
});

test('501 from the writer availability hook, 503 while stopped', async () => {
  await hooks.reset();
  hooks.configure({ tmpBase, probe: () => ({ ok: false, reason: 'S-100 output needs the optional package (test)' }) });
  const state = stateOf({ grib: { 'a.grb2': series([0, 1]) } });
  const srv = await serve(state);
  try {
    const r = await get(srv.base, gridQ(1));
    assert.equal(r.status, 501);
    assert.deepEqual(r.json(), { error: 'S-100 output needs the optional package (test)' });
    await assert.rejects(
      createS100Api(state, () => true).s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + HOUR) }),
      (e: any) => e instanceof CurrentsApiError && e.status === 501,
    );

    srv.setRunning(false);
    const stopped = await get(srv.base, gridQ(1));
    assert.equal(stopped.status, 503);
    assert.deepEqual(stopped.json(), { error: 'signalk-tidal-currents is not running' });
    await assert.rejects(createS100Api(state, () => false).s111(BOX_OBJ), (e: any) => e.status === 503);
    // The core itself also checks (a request that was already inside when the plugin stopped).
    const out = await runS111(state, { bbox: BOX }, { isRunning: () => false });
    assert.equal(out.kind === 'error' && out.status, 503);
  } finally {
    await srv.close();
  }
});

// ── The queue ──

test('503 + Retry-After when the queue is full; clients leaving frees everything', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ grib: TEN(), stack: stubStack }));
  const waiters: http.ClientRequest[] = [];
  try {
    const running = await stall(srv.base);
    let first: ReturnType<typeof open> | undefined;
    for (let k = 0; k < 4; k++) {
      const reached = s111Stats().reachedQueue;
      const c = open(srv.base, `/s111?bbox=${BOX}&${win(k)}`);
      if (k === 0) first = c;
      waiters.push(c.req);
      await until(() => s111Stats().reachedQueue === reached + 1, `waiter ${k} reached the queue`);
    }
    assert.equal(s111Stats().queue.waiting, 4);
    const full = await get(srv.base, `/s111?bbox=${BOX}&${win(4)}`);
    assert.equal(full.status, 503, full.body.toString());
    assert.match(String(full.headers['retry-after']), /^\d+$/);
    assert.equal(full.json().retryAfterSec, Number(full.headers['retry-after']));
    // An identical request to a waiting one joins it (never counts against the limit).
    const reached = s111Stats().reachedQueue;
    const dup = open(srv.base, `/s111?bbox=${BOX}&${win(0)}`);
    waiters.push(dup.req);
    await until(() => s111Stats().reachedQueue === reached + 1, 'a joiner reached the queue');
    assert.equal(s111Stats().queue.waiting, 4);

    // The gate opens: the stalled request leaves, the queue moves on, and BOTH the original waiter and the duplicate get the file.
    for (const w of waiters.slice(1, 4)) w.destroy(); // the other distinct waiters are not needed
    await running.release();
    const [a, b] = [await first!.result, await dup.result];
    assert.equal(a?.status, 200);
    assert.equal(b?.status, 200);
    assert.deepEqual(a!.body, b!.body, 'one shared run');
    await until(idle, 'the queue is idle');
  } finally {
    for (const w of waiters) w.destroy();
    await srv.close();
  }
  await until(() => leftovers().length === 0, 'the temp dirs are gone');
});

test('concurrent identical requests, HTTP and in-process, share ONE generation and get the same bytes', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: TEN(), stack: stubStack });
  const srv = await serve(state);
  const api = createS100Api(state, () => true);
  try {
    const running = await stall(srv.base);
    const g0 = s111Stats().generations;
    const reached = s111Stats().reachedQueue;
    const q = `bbox=${BOX}&start=${iso(T0)}&end=${iso(T0 + 3 * HOUR)}`;
    const a = open(srv.base, `/s111?${q}`);
    const b = open(srv.base, `/s111?${q}`);
    const c = api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR) });
    await until(() => s111Stats().reachedQueue === reached + 3, 'all three reached the queue');
    assert.equal(s111Stats().queue.waiting, 1, 'one entry');
    await running.release();
    const [ra, rb, rc] = [await a.result, await b.result, await c];
    assert.ok(ra && rb && rc && !rc.notModified);
    assert.equal(ra.status, 200);
    assert.equal(s111Stats().generations - g0, 1, 'one generation for the three requests (the stalled one is before g0)');
    assert.deepEqual(ra.body, rb.body);
    const inproc = await rc.bytes();
    assert.deepEqual(Buffer.from(inproc), ra.body, 'the in-process bytes are the HTTP bytes of the shared run');
    assert.equal(rc.etag, ra.headers.etag);
    assert.equal(rc.size, ra.body.length);
    assert.equal(`attachment; filename="${rc.fileName}"`, ra.headers['content-disposition']);
    assert.equal(rc.layout, 'grid');
    assert.equal(rc.dataCodingFormat, 2);
    assert.equal(rc.source, 'merged');
    assert.equal(rc.depth, null);
  } finally {
    await srv.close();
  }
  await until(() => leftovers().length === 0, 'the temp dirs are gone');
});

test('a data change while a request waits: the answer carries the recomputed ETag', async () => {
  await useWriter('stub');
  const dir = gribDirOf({ 'h.grb2': series([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) });
  const state: ApiState = {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(dir, 60_000),
    datasetRank: () => stubStack as any,
  };
  const srv = await serve(state);
  try {
    const running = await stall(srv.base);
    const reached = s111Stats().reachedQueue;
    const waiting = open(srv.base, gridQ(3));
    await until(() => s111Stats().reachedQueue === reached + 1, 'the request waits');
    const file = path.join(dir, 'h.grb2');
    const bumped = new Date(fs.statSync(file).mtimeMs + 5000);
    fs.writeFileSync(file, encodeGrib2File(series([0, 1, 2, 3, 4, 5, 6, 7, 8, 10])));
    fs.utimesSync(file, bumped, bumped);
    state.grib!.invalidate();
    await running.release();
    const r = await waiting.result;
    assert.equal(r?.status, 200);
    const lateEtag = String(r!.headers.etag);
    // The same request now (after the reload) names the same data: 304.
    assert.equal(
      (await get(srv.base, gridQ(3), { 'If-None-Match': lateEtag })).status,
      304,
      'the ETag names the data the file was made from',
    );
  } finally {
    await srv.close();
  }
});

test('the ETag follows a data change: the old ETag then gets a 200', async () => {
  await useWriter('stub');
  const dir = gribDirOf({ 'a.grb2': series([0, 1, 2, 3]) });
  const state: ApiState = { data: null, error: null, preferGrib: true, grib: createGribSource(dir, 60_000) };
  const srv = await serve(state);
  try {
    const first = await get(srv.base, gridQ(3));
    assert.equal(first.status, 200);
    const etag = String(first.headers.etag);
    const file = path.join(dir, 'a.grb2');
    // Same size, other values, the next whole second as mtime (the loader keys its per-file cache on size + mtime).
    fs.writeFileSync(file, encodeGrib2File(series([0, 1, 2, 3]).map((f) => ({ ...f, values: f.values.map((v: number) => v + 0.25) }))));
    const bumped = new Date(Math.floor(fs.statSync(file).mtimeMs / 1000) * 1000 + 5000);
    fs.utimesSync(file, bumped, bumped);
    assert.equal(
      (await get(srv.base, gridQ(3), { 'If-None-Match': etag })).status,
      304,
      'the loaded data lags the disk until the re-check',
    );
    state.grib!.invalidate();
    const second = await get(srv.base, gridQ(3), { 'If-None-Match': etag });
    assert.equal(second.status, 200, 'the old ETag no longer matches');
    assert.notEqual(second.headers.etag, etag);
    assert.equal((await get(srv.base, gridQ(3), { 'If-None-Match': String(second.headers.etag) })).status, 304);
  } finally {
    await srv.close();
  }
});

// ── Disconnects ──

test('a client that leaves before the answer is detached; the last one aborts the generation and the temp dir is cleaned', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ grib: TEN(), stack: stubStack }));
  try {
    const q = `/s111?bbox=${BOX}&${win(HANG)}`;
    const reached = s111Stats().reachedQueue;
    const c1 = open(srv.base, q);
    await until(() => s111Stats().reachedQueue === reached + 1 && s111Stats().queue.running, 'the job runs');
    const c2 = open(srv.base, q);
    await until(() => s111Stats().reachedQueue === reached + 2, 'the second joined');
    c1.req.destroy();
    assert.equal(await c1.result, undefined);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.ok(s111Stats().queue.running, 'one waiter is left: the generation goes on');
    c2.req.destroy();
    await c2.result;
    await until(idle, 'the generation was aborted');
    await until(() => leftovers().length === 0, 'the temp dir is gone');
  } finally {
    await srv.close();
  }
});

test('a client that leaves while streaming destroys only its own reader; the other gets the whole file', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ grib: TEN(), stack: stubStack }));
  try {
    const running = await stall(srv.base);
    const reached = s111Stats().reachedQueue;
    const q = `/s111?bbox=${BOX}&${win(9)}`; // 10 times: the stub writes 10 MB
    const quitter = new Promise<http.ClientRequest>((resolve) => {
      const req = http.get(srv.base + q, { agent: false }, (res) => {
        res.once('data', () => {
          res.pause(); // stop reading: the server's writes back up
          resolve(req);
        });
      });
      req.on('error', () => undefined);
    });
    const stayer = open(srv.base, q);
    await until(() => s111Stats().reachedQueue === reached + 2, 'both are queued');
    await running.release();
    const req = await quitter;
    req.destroy();
    const r = await stayer.result;
    assert.equal(r?.status, 200);
    assert.equal(r!.body.length, 10_000_000);
    assert.equal(Number(r!.headers['content-length']), 10_000_000);
    assert.equal(r!.body[251], 0, 'the stub pattern');
    await until(() => leftovers().length === 0, 'the temp dir is gone after both readers ended');
  } finally {
    await srv.close();
  }
});

// ── In-process ──

test('in-process: bytes(), pipeTo(), chunks() work once; a second consume fails; destroy() cleans up', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: TEN(), stack: stubStack });
  const api = createS100Api(state, () => true);
  const opts = { start: iso(T0), end: iso(T0 + 8 * HOUR) }; // 9 times: 300 kB, several 64 KB chunks
  const ask = async () => {
    const r = await api.s111(BOX_OBJ, opts);
    assert.ok(!r.notModified);
    return r as Extract<typeof r, { notModified: false }>;
  };

  const a = await ask();
  assert.equal(a.size, 300_000);
  assert.match(a.etag, WEAK_ETAG);
  assert.match(a.fileName, FILE_NAME);
  const bytes = await a.bytes();
  assert.equal(bytes.length, 300_000);
  assert.equal(bytes[251], 0);
  await assert.rejects(a.bytes(), /already consumed/);
  await assert.rejects(a.pipeTo(new Writable({ write: (_c, _e, cb) => cb() })), /already consumed/);
  assert.throws(() => a.chunks(), /already consumed/);

  const b = await ask();
  const sink: Buffer[] = [];
  await b.pipeTo(new Writable({ write: (c, _e, cb) => (sink.push(Buffer.from(c)), cb()) }));
  assert.deepEqual(Buffer.concat(sink), Buffer.from(bytes), 'the stub writes a fixed pattern');
  await assert.rejects(b.bytes(), /already consumed/);

  const c = await ask();
  const copies: Buffer[] = [];
  for await (const chunk of c.chunks()) {
    assert.ok(chunk.length <= 64 * 1024);
    copies.push(Buffer.from(chunk)); // chunks are views on one reused buffer: copy
  }
  assert.equal(Buffer.concat(copies).length, 300_000);
  assert.throws(() => c.chunks(), /already consumed/);

  const d = await ask();
  d.destroy();
  d.destroy();
  await assert.rejects(d.bytes(), /already consumed/);
  await until(() => leftovers().length === 0, 'destroy() removed the temp dir');
  assert.equal(s111Stats().pool?.leased, false);
});

test('in-process: errors are CurrentsApiError with the HTTP status and body; 304; AbortError', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: { 'a.grb2': series([0, 1, 2, 3]) }, utcef: { 'u.utcef': SPECS } });
  const srv = await serve(state);
  const api = createS100Api(state, () => true);
  try {
    const cases: Array<[string, Parameters<typeof api.s111>]> = [
      [`/s111?bbox=${BOX}&step=PT1H`, [BOX_OBJ, { step: 'PT1H' }]],
      [
        gridQ(3, '8,56,9,57'),
        [
          { west: 8, south: 56, east: 9, north: 57 },
          { start: iso(T0), end: iso(T0 + 3 * HOUR) },
        ],
      ],
      [
        `/s111?bbox=${BOX}&layout=stations&step=PT1S&start=${iso(T0)}&end=${iso(T0 + 24 * HOUR)}`,
        [BOX_OBJ, { layout: 'stations', step: 'PT1S', start: iso(T0), end: iso(T0 + 24 * HOUR) }],
      ],
    ];
    for (const [url, args] of cases) {
      const viaHttp = await get(srv.base, url);
      await assert.rejects(api.s111(...args), (e: any) => {
        assert.ok(e instanceof CurrentsApiError);
        assert.equal(e.status, viaHttp.status);
        assert.deepEqual(e.body, viaHttp.json());
        return true;
      });
    }
    // 304 by the in-process ETag.
    const first = await api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR) });
    assert.ok(!first.notModified);
    first.destroy();
    const again = await api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), ifNoneMatch: first.etag });
    assert.deepEqual(again, { notModified: true, etag: first.etag, fileName: first.fileName });
    // A signal that is already aborted: the AbortError, nothing generated.
    const ac = new AbortController();
    ac.abort();
    const g0 = s111Stats().generations;
    await assert.rejects(api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 2 * HOUR), signal: ac.signal }), { name: 'AbortError' });
    assert.equal(s111Stats().generations, g0);
  } finally {
    await srv.close();
  }
});

test('in-process: a signal aborted while waiting rejects with AbortError and aborts a lone generation', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: TEN(), stack: stubStack });
  const api = createS100Api(state, () => true);
  const ac = new AbortController();
  const reached = s111Stats().reachedQueue;
  const p = api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + HANG * HOUR), signal: ac.signal });
  p.catch(() => undefined);
  await until(() => s111Stats().reachedQueue === reached + 1 && s111Stats().queue.running, 'the job runs');
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  await until(idle, 'the generation was aborted');
  await until(() => leftovers().length === 0, 'the temp dir is gone');
});

// ── Samplers with a prebuilt context ──

test('samplers with a prebuilt ctx give the same answer, and really use it', async () => {
  const state = stateOf({ grib: { 'a.grb2': landy([0, 1, 2]) } });
  const stations = stateOf({ utcef: { 'u.utcef': SPECS } });
  const box = parseBboxWrap(BOX) as any;
  const ctx = (st: ApiState = state) => createResolveCtxForBox(st, stationReachKm(st), box);
  const fixed = (d: S111Data): S111Data => ({ ...d, issued: 0 });
  const grid = { box, start: T0, end: T0 + 2 * HOUR };
  assert.deepEqual(fixed(await sampleS111Grid(state, grid, { ctx: ctx() })), fixed(await sampleS111Grid(state, grid)));
  const st = { box, start: T0, end: T0 + 2 * HOUR, stepMs: HOUR };
  assert.deepEqual(fixed(await sampleS111Stations(stations, st, { ctx: ctx(stations) })), fixed(await sampleS111Stations(stations, st)));
  // The context decides: another state's data is sampled when its ctx is passed.
  const other = stateOf({ grib: { 'a.grb2': landy([0, 1, 2]).map((f) => ({ ...f, values: f.values.map((v: number) => v * 2) })) } });
  const viaCtx = await sampleS111Grid(other, grid, { ctx: ctx() });
  assert.deepEqual(fixed(viaCtx), fixed(await sampleS111Grid(state, grid)));
  assert.notDeepEqual(fixed(viaCtx), fixed(await sampleS111Grid(other, grid)));
  // No values / no data are the 404 class (still a request error, same messages).
  const land = stateOf({ grib: { 'l.grb2': allLand([0, 1]) } });
  await assert.rejects(
    sampleS111Grid(land, { box, start: T0, end: T0 + HOUR }),
    (e) => e instanceof S100NoDataError && e instanceof S100RequestError && /no GRIB values/.test((e as Error).message),
  );
  await assert.rejects(sampleS111Stations(stateOf({ utcef: { 'u.utcef': [['FAR', 10, 10]] } }), st, {}), S100NoDataError);
  await assert.rejects(
    sampleS111Grid(state, { ...grid, stride: 0 }),
    (e) => e instanceof S100RequestError && !(e instanceof S100NoDataError),
  );
});

// ── Review follow-ups ──

test('HEAD answers the 200 headers after the ETag step and generates nothing', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ grib: { 'a.grb2': series([0, 1, 2, 3]) } }));
  try {
    const before = s111Stats();
    const head = await open(srv.base, gridQ(3), {}, 'HEAD').result;
    assert.equal(head?.status, 200);
    assert.match(String(head!.headers.etag), WEAK_ETAG);
    assert.equal(head!.headers['content-type'], 'application/x-hdf5');
    assert.match(String(head!.headers['content-disposition']), /^attachment; filename="S111_/);
    assert.equal(head!.headers['cache-control'], 'no-cache, no-transform');
    assert.equal(head!.headers['content-length'], undefined);
    assert.equal(head!.body.length, 0);
    const after = s111Stats();
    assert.equal(after.generations, before.generations);
    assert.equal(after.reachedQueue, before.reachedQueue, 'no queue');
    const m = await open(srv.base, gridQ(3), { 'If-None-Match': String(head!.headers.etag) }, 'HEAD').result;
    assert.equal(m?.status, 304);
    assert.equal((await open(srv.base, '/s111', {}, 'HEAD').result)?.status, 400, 'the checks still run');
  } finally {
    await srv.close();
  }
});

test('waiters that joined under one ETag each get the file name of their own request, also after a data change', async () => {
  await useWriter('stub');
  const dir = gribDirOf(TEN());
  const state: ApiState = {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(dir, 60_000),
    datasetRank: () => stubStack as any,
  };
  const srv = await serve(state);
  const clock = T0 + 30 * 60_000;
  const spy = Date.now;
  try {
    const running = await stall(srv.base);
    Date.now = () => clock; // the defaulted window is then T0 .. T0 + 96 h
    const explicit = `/s111?bbox=${BOX}&start=${iso(T0)}&end=${iso(T0 + 96 * HOUR)}`;
    const defaulted = `/s111?bbox=${BOX}`;
    const nameOf = async (q: string): Promise<string> => {
      const o = await runS111(state, Object.fromEntries(new URL(q, 'http://x').searchParams), { ifNoneMatch: '*' });
      assert.equal(o.kind, 'notModified');
      return (o as any).fileName;
    };
    const [nA, nB] = [await nameOf(explicit), await nameOf(defaulted)];
    assert.notEqual(nA, nB, 'the premise: the two requests name different files');
    const reached = s111Stats().reachedQueue;
    const a = open(srv.base, explicit);
    const b = open(srv.base, defaulted);
    await until(() => s111Stats().reachedQueue === reached + 2, 'both are queued');
    assert.equal(s111Stats().queue.waiting, 1, 'one entry for both');
    const file = path.join(dir, 'h.grb2');
    fs.writeFileSync(file, encodeGrib2File(series([0, 1, 2, 3, 4, 5, 6, 7, 8, 10])));
    const bumped = new Date(fs.statSync(file).mtimeMs + 5000);
    fs.utimesSync(file, bumped, bumped);
    state.grib!.invalidate();
    await running.release();
    const [ra, rb] = [await a.result, await b.result];
    assert.equal(ra?.status, 200);
    assert.equal(rb?.status, 200);
    assert.equal(ra!.headers.etag, rb!.headers.etag);
    assert.equal(ra!.headers['content-disposition'], `attachment; filename="${nA}"`);
    assert.equal(rb!.headers['content-disposition'], `attachment; filename="${nB}"`);
  } finally {
    Date.now = spy;
    await srv.close();
  }
});

test('in-process: an abort after the answer ends a pipe with AbortError and never ends the writable', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: TEN(), stack: stubStack });
  const api = createS100Api(state, () => true);
  const ac = new AbortController();
  const r = await api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 9 * HOUR), signal: ac.signal }); // 10 MB
  assert.ok(!r.notModified);
  let got = 0;
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  let firstWrite!: () => void;
  const first = new Promise<void>((res) => (firstWrite = res));
  const w = new Writable({
    highWaterMark: 1,
    write(c, _e, cb) {
      got += c.length;
      firstWrite();
      void gate.then(() => cb());
    },
  });
  const piped = r.pipeTo(w);
  piped.catch(() => undefined);
  await first;
  ac.abort();
  release();
  await assert.rejects(piped, { name: 'AbortError' });
  assert.equal(w.writableEnded, false, 'the destination was not ended');
  assert.ok(got < 10_000_000);
  await until(() => leftovers().length === 0, 'the temp dir is gone');
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

test('in-process: after an abort every consume method rejects with AbortError', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: TEN(), stack: stubStack });
  const api = createS100Api(state, () => true);
  for (const method of ['bytes', 'pipeTo', 'chunks'] as const) {
    const ac = new AbortController();
    const r = await api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), signal: ac.signal });
    assert.ok(!r.notModified);
    ac.abort();
    if (method === 'chunks') assert.throws(() => r.chunks(), { name: 'AbortError' });
    else if (method === 'bytes') await assert.rejects(r.bytes(), { name: 'AbortError' });
    else await assert.rejects(r.pipeTo(new Writable({ write: (_c, _e, cb) => cb() })), { name: 'AbortError' });
  }
  await until(() => leftovers().length === 0, 'the temp dirs are gone');
});

test('in-process: the abort listener goes with an unconsumed body (stall guard, chunks() returned unread)', async () => {
  await useWriter('stub');
  hooks.configure({ tmpBase, stub: true, stallMs: 50 });
  const state = stateOf({ grib: TEN(), stack: stubStack });
  const api = createS100Api(state, () => true);
  const ac = new AbortController();
  const listeners = (): number => getEventListeners(ac.signal, 'abort').length;
  const r = await api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), signal: ac.signal });
  assert.ok(!r.notModified);
  assert.equal(listeners(), 1);
  await until(() => listeners() === 0, 'the stalled reader dropped its listener');
  await assert.rejects(r.bytes(), /stalled|discarded/);

  hooks.configure({ tmpBase, stub: true, stallMs: 60_000 });
  const r2 = await api.s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), signal: ac.signal });
  assert.ok(!r2.notModified);
  assert.equal(listeners(), 1);
  const it = r2.chunks()[Symbol.asyncIterator]();
  await it.return!();
  assert.equal(listeners(), 0, 'return() without a single next() releases it');
  await until(() => leftovers().length === 0, 'the temp dir is gone');
});

test('in-process: depth and res numbers are sent as plain decimals; non-finite is a 400', async () => {
  await useWriter('stub');
  const api = createS100Api(stateOf({ grib: { 'a.grb2': series([0, 1, 2, 3]) } }), () => true);
  const win2 = { start: iso(T0), end: iso(T0 + HOUR) };
  const r = await api.s111(BOX_OBJ, { ...win2, depth: 1e-7 });
  assert.ok(!r.notModified, 'a depth under 1e-6 m is the surface');
  r.destroy();
  await assert.rejects(api.s111(BOX_OBJ, { ...win2, depth: NaN }), (e: any) => e.status === 400);
  await assert.rejects(api.s111(BOX_OBJ, { ...win2, res: Infinity }), (e: any) => e.status === 400);
});

test('pipeS100Stream never ends the destination on a short file', async () => {
  const short = {
    size: 10,
    destroy() {},
    async *[Symbol.asyncIterator]() {
      yield Uint8Array.of(1, 2, 3, 4, 5);
    },
  };
  let ended = false;
  const w = new Writable({
    write: (_c, _e, cb) => cb(),
    final: (cb) => {
      ended = true;
      cb();
    },
  });
  await assert.rejects(pipeS100Stream(short as any, w), /ended early/);
  assert.equal(ended, false);
});

test('a plugin stop during a running generation answers 503 and releases the file', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: TEN(), stack: stubStack });
  // The writer creates its temp dir while the job runs: the plugin "stops" from then on, after every earlier check passed.
  const out = await runS111(
    state,
    { bbox: BOX, ...Object.fromEntries(new URLSearchParams(win(3))) },
    { isRunning: () => leftovers().length === 0 },
  );
  assert.deepEqual(out, { kind: 'error', status: 503, body: { error: 'signalk-tidal-currents is not running' } });
  await until(() => leftovers().length === 0, 'the temp dir is gone');
});

test('in-process: a signal that aborts between the queue hand-over and the adapter resuming rejects with AbortError', async () => {
  await useWriter('stub');
  const state = stateOf({ grib: TEN(), stack: stubStack });
  const ac = new AbortController();
  // isRunning calls: the handle, the core (twice), the job, and last the post-queue re-check: abort from that one, so the
  // answer is already handed over when the adapter resumes.
  let calls = 0;
  const r = createS100Api(state, () => {
    if (++calls >= 5) ac.abort();
    return true;
  }).s111(BOX_OBJ, { start: iso(T0), end: iso(T0 + 3 * HOUR), signal: ac.signal });
  await assert.rejects(r, { name: 'AbortError' });
  assert.equal(calls, 5, 'the abort came from the post-queue check');
  await until(() => leftovers().length === 0, 'the file was released');
});

test('HEAD and If-None-Match: * check the plan first: an empty window is a 404, an over-budget one goes the normal way to a 413', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ grib: { 'a.grb2': series([0, 1, 2, 3]) }, utcef: { 'u.utcef': SPECS } }));
  try {
    const before = s111Stats();
    const noSlots = `/s111?bbox=${BOX}&start=2030-01-01T00:00:00Z&end=2030-01-01T03:00:00Z`;
    assert.equal((await open(srv.base, noSlots, {}, 'HEAD').result)?.status, 404, 'HEAD, nothing in the window');
    assert.equal((await get(srv.base, noSlots, { 'If-None-Match': '*' })).status, 404, '* , nothing in the window');
    const over = `/s111?bbox=${BOX}&layout=stations&step=PT1S&start=${iso(T0)}&end=${iso(T0 + 24 * HOUR)}`;
    const head = await open(srv.base, over, {}, 'HEAD').result;
    assert.equal(head?.status, 413, 'HEAD of an over-budget request is not a 200');
    const star = await get(srv.base, over, { 'If-None-Match': '*' });
    assert.equal(star.status, 413, '* of an over-budget request is not a 304');
    assert.ok(star.json().suggestion, 'the 413 has its verified suggestion');
    assert.equal(s111Stats().generations, before.generations + 2, 'only the two over-budget requests ran the job (and wrote nothing)');
    // A request that fits keeps the shortcut.
    assert.equal((await open(srv.base, gridQ(3), {}, 'HEAD').result)?.status, 200);
    assert.equal((await get(srv.base, gridQ(3), { 'If-None-Match': '*' })).status, 304);
  } finally {
    await srv.close();
  }
});

test('413 near year 9999: no suggested end serialises past what the parser accepts; following the suggestion works', async () => {
  await useWriter('stub');
  const srv = await serve(stateOf({ utcef: { 'u.utcef': SPECS } }));
  try {
    const q = `/s111?bbox=${BOX}&layout=stations&step=PT1S&start=9999-12-31T00:00:00Z&end=9999-12-31T23:59:59Z`;
    const r = await get(srv.base, q);
    assert.equal(r.status, 413, r.body.toString());
    const sg = r.json().suggestion;
    const offered = Object.entries(sg).filter(([, v]) => v !== undefined) as [string, string][];
    assert.ok(offered.length >= 1, 'the 413 offers at least one suggestion');
    for (const [k, v] of offered) assert.ok(!String(v).startsWith('+') && !String(v).startsWith('-'), `${k}=${v}`);
    // Each offered option, applied on its own, gives a file.
    for (const [k, v] of offered) {
      const p = { end: '9999-12-31T23:59:59Z', step: 'PT1S', [k]: v };
      const next = `/s111?bbox=${BOX}&layout=stations&start=9999-12-31T00:00:00Z&end=${p.end}&step=${p.step}`;
      assert.equal((await get(srv.base, next)).status, 200, `${k}=${v}`);
    }
  } finally {
    await srv.close();
  }
});

test('plainDecimal: exponents are expanded exactly, without rounding (also for large values)', () => {
  assert.equal(plainDecimal(1e-7), '0.0000001');
  assert.equal(plainDecimal(1.5e-7), '0.00000015');
  assert.equal(plainDecimal(1.2345e-13), '0.00000000000012345');
  assert.equal(plainDecimal(1e21), '1000000000000000000000');
  assert.equal(plainDecimal(1.5e22), '15000000000000000000000');
  assert.equal(plainDecimal(12.5), '12.5');
  assert.equal(plainDecimal(0), '0');
  assert.equal(plainDecimal(NaN), 'NaN');
});

test('handleS111: a client that hung up while the handler module was being imported starts nothing', async () => {
  const before = s111Stats().generations;
  let answered = false;
  const res: any = {
    on: (_e: string, cb: () => void) => cb(), // the close fires before the import resolves
    off: () => undefined,
    status: () => res,
    json: () => (answered = true),
    setHeader: () => undefined,
    setTimeout: () => undefined,
    end: () => (answered = true),
  };
  await handleS111(stateOf({ utcef: { 'u.utcef': SPECS } }), { query: { bbox: BOX }, headers: {} } as any, res);
  assert.equal(answered, false);
  assert.equal(s111Stats().generations, before);
});
