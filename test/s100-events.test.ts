// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * S-100 change events (subproject 7): the hub in src/changeEvents.ts, the snapshot / diff in src/s100Events.ts, the
 * `onReload` hook of the loaders, `tidalCurrentsS100.onChange` and `GET /s100/events`. Synthetic fixtures only.
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as module from 'node:module';
import * as path from 'node:path';
import { mock, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ApiState, registerRoutes, registerS100Routes } from '../dist/api.js';
import { parseBboxWrap } from '../dist/bbox.js';
import { S100ChangeEvent, S100EventsModule, createChangeHub } from '../dist/changeEvents.js';
import { createS100Api } from '../dist/currentsS100Api.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadHarmonicsDir } from '../dist/harmonics.js';
import { pluginConstructor } from '../dist/index.js';
import { buildCoverage, waterLevelSourcesOf } from '../dist/s100Coverage.js';
import { diffSnapshots, takeSnapshot, unionExtent } from '../dist/s100Events.js';
import { MAX_PUBLIC_SSE_CLIENTS, createSseAdmission } from '../dist/sseAdmission.js';
import { createUtcefSource } from '../dist/utcef.js';
import { writeManifestAtomic } from '../dist/manifest.js';
import { createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { loadWaterLevelStore } from '../dist/waterLevelStore.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { ROOT, T0, UtcefStationSpec, fld, gribDirOf, uvFields, writeUtcefDir } from './grid-testutil.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const legacyData = loadHarmonicsDir(path.join(HERE, 'fixtures'));

type Fields = ReturnType<typeof uvFields>;
const series = (la1: number, lo1: number, d: number, n: number, hours: number[]): Fields =>
  hours.flatMap((h) => uvFields(la1, lo1, d, n, { u: 0.4, v: 0.2, forecastHours: h }));
const A = (hours = [0, 1, 2]) => series(52.9, 4.9, 0.1, 7, hours);
/** A grid straddling the antimeridian (lon 178..182). */
const X = () => series(10, 178, 1, 5, [0, 1]);

interface StackEntry {
  id: string;
  type: 'grib2' | 'utcef' | 'harmonic';
  files: string[];
}
const entry = (id: string): StackEntry => ({ id: id.toUpperCase(), type: 'grib2', files: [`${id}.grb2`] });

interface Rig {
  state: ApiState;
  dir: string;
  stack: StackEntry[];
  hub: ReturnType<typeof createChangeHub>;
  events: S100ChangeEvent[];
  running: { value: boolean };
  loads: { n: number };
  write(name: string, fields: Fields): void;
}

/** A state over a mutable GRIB directory with a mutable stack, and a hub on it (500 ms debounce, mock setTimeout). */
function rig(files: Record<string, Fields>, stack: StackEntry[], extra: Partial<ApiState> = {}): Rig {
  const dir = gribDirOf(files);
  const r = { stack } as Rig;
  r.dir = dir;
  r.state = {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(dir, 0),
    datasetRank: () => r.stack,
    ...extra,
  };
  r.running = { value: true };
  r.loads = { n: 0 };
  r.hub = createChangeHub(r.state, () => r.running.value, {
    load: async () => {
      r.loads.n++;
      return import('../dist/s100Events.js');
    },
    warn: () => {},
  });
  r.events = [];
  let stamp = 0;
  r.write = (name, fields) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, encodeGrib2File(fields));
    // The loader skips a file written moments ago as unstable: date it back (distinct per write, so a rewrite always shows).
    const t = new Date(Date.now() - 120_000 + ++stamp * 1000);
    fs.utimesSync(f, t, t);
  };
  return r;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await new Promise((res) => setImmediate(res));
};
/** Advance the mock clock and let the async run finish. */
const settle = async (ms: number): Promise<void> => {
  mock.timers.tick(ms);
  await flush();
};

/** Subscribe and take the baseline (the first listener's deferred run). */
async function listen(r: Rig): Promise<() => void> {
  const un = r.hub.subscribe((e) => r.events.push(e));
  await settle(1);
  assert.equal(r.events.length, 0, 'the baseline is not an event');
  return un;
}

const W = parseBboxWrap('4.5,52.5,6,54') as Exclude<ReturnType<typeof parseBboxWrap>, { error: string }>;
const cover = (state: ApiState) => buildCoverage(state, W, { quantity: 'current' });

function withTimers(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await fn();
    } finally {
      mock.timers.reset();
    }
  };
}

// ── Zero cost ──

test(
  'events: with no listener every trigger is a no-op: no timer, no import, no snapshot',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    for (const reason of ['download', 'delete', 'priority', 'reload', 'restart'] as const) r.hub.notify(reason);
    await settle(2000);
    assert.equal(r.loads.n, 0);
    assert.deepEqual(r.hub.stats, { listeners: 0, timerArmed: false, snapshotHeld: false, runs: 0 });
    assert.equal(mock.timers.constructor.name, 'MockTimers');
  }),
);

test('events: the core module imports S-100 code dynamically only, never statically', () => {
  const text = fs.readFileSync(path.join(HERE, '..', 'src', 'changeEvents.ts'), 'utf8');
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const staticValue = (code.match(/^\s*(?:import|export)\b[^;]*?from\s*['"][^'"]+['"]/gm) ?? []).filter(
    (s) => !/^\s*(?:import|export)\s+type\b/.test(s),
  );
  assert.deepEqual(
    staticValue.map((s) => /['"]([^'"]+)['"]/.exec(s)![1]),
    ['node:crypto'],
  );
  assert.deepEqual(
    [...code.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((s) => s.includes('s100')),
    ['./s100Events.js', './s100Events.js', './s100Events.js'],
  );
});

// ── Diffs ──

test(
  'events: added, updated, removed and reranked entries, with the etag /coverage reports and the right bbox',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
    await listen(r);

    // Added (a download).
    r.write('c.grb2', series(52.9, 4.9, 0.1, 7, [0, 1]));
    r.stack = [...r.stack, entry('c')];
    r.hub.notify('download');
    await settle(499);
    assert.equal(r.events.length, 0, 'debounced');
    await settle(1);
    assert.equal(r.events.length, 1);
    let ev = r.events[0];
    assert.equal(ev.seq, 1);
    assert.equal(ev.instance, r.hub.instance);
    assert.deepEqual(ev.reasons, ['download']);
    assert.equal(ev.changes.length, 1);
    let ch = ev.changes[0];
    assert.deepEqual([ch.id, ch.quantity, ch.depth, ch.change, ch.rank], ['C', 'current', null, 'added', 2]);
    let c = cover(r.state).sources.find((s) => s.id === 'C')!;
    assert.equal(ch.etag, c.etag, 'the etag is the /coverage entry etag');
    assert.deepEqual(ch.bbox, c.extent);

    // Updated (a file rewritten on a wider grid): old + new extent.
    r.write('a.grb2', series(52.9, 4.9, 0.1, 9, [0, 1, 2]));
    r.hub.notify('download');
    await settle(500);
    ev = r.events[1];
    assert.equal(ev.seq, 2);
    assert.equal(ev.changes.length, 1);
    ch = ev.changes[0];
    assert.deepEqual([ch.id, ch.change], ['A', 'updated']);
    c = cover(r.state).sources.find((s) => s.id === 'A')!;
    assert.equal(ch.etag, c.etag);
    assert.deepEqual(ch.bbox, c.extent, 'the new extent contains the old one');

    // Reranked: a reorder leaves every etag as it is.
    const before = new Map(cover(r.state).sources.map((s) => [s.id, s.etag]));
    r.stack = [entry('c'), entry('a'), entry('b')];
    r.hub.notify('priority');
    await settle(500);
    ev = r.events[2];
    assert.deepEqual(ev.reasons, ['priority']);
    assert.deepEqual(
      ev.changes.map((x) => [x.id, x.change, x.rank]),
      [
        ['C', 'reranked', 0],
        ['A', 'reranked', 1],
        ['B', 'reranked', 2],
      ],
    );
    for (const x of ev.changes) {
      assert.equal(x.etag, before.get(x.id), 'a priority change keeps the source etag');
      assert.deepEqual(x.bbox, cover(r.state).sources.find((s) => s.id === x.id)!.extent);
    }

    // Removed (a delete): old extent, etag and rank null.
    const oldB = cover(r.state).sources.find((s) => s.id === 'B')!.extent;
    fs.unlinkSync(path.join(r.dir, 'b.grb2'));
    r.stack = [entry('c'), entry('a')];
    r.hub.notify('delete');
    await settle(500);
    ev = r.events[3];
    assert.deepEqual(ev.reasons, ['delete']);
    assert.deepEqual(ev.changes, [{ id: 'B', quantity: 'current', depth: null, change: 'removed', etag: null, rank: null, bbox: oldB }]);
  }),
);

test(
  'events: removing the top entry shifts ranks but does not rerank the rest; a failed delete or a no-op reload emits nothing',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A(), 'c.grb2': A() }, [entry('a'), entry('b'), entry('c')]);
    await listen(r);
    r.hub.notify('delete'); // a delete that failed: nothing changed
    r.hub.notify('reload'); // a reload of identical data
    await settle(500);
    assert.deepEqual(r.events, []);
    assert.equal(r.hub.seq, 0);
    fs.unlinkSync(path.join(r.dir, 'a.grb2'));
    r.stack = [entry('b'), entry('c')];
    r.hub.notify('delete');
    await settle(500);
    assert.deepEqual(
      (r.events as S100ChangeEvent[])[0].changes.map((x) => [x.id, x.change]),
      [['A', 'removed']],
    );
  }),
);

test(
  'events: a stack reorder is reranked even when it is the only change; a type-order change too',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
    await listen(r);
    r.stack = [entry('b'), entry('a')];
    r.hub.notify('priority');
    await settle(500);
    assert.deepEqual(
      r.events[0].changes.map((x) => [x.id, x.change, x.rank]),
      [
        ['B', 'reranked', 0],
        ['A', 'reranked', 1],
      ],
    );
  }),
);

test(
  'events: an entry crossing +-180 reports west > east, and an update unions old and new across it',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    await listen(r);
    r.write('x.grb2', X());
    r.stack = [...r.stack, entry('x')];
    r.hub.notify('download');
    await settle(500);
    const added = r.events[0].changes[0];
    assert.equal(added.id, 'X');
    assert.ok(added.bbox && added.bbox.west > added.bbox.east, JSON.stringify(added.bbox));
    assert.deepEqual(added.bbox, { west: 178, south: 10, east: -178, north: 14 });
    // The same dataset rewritten on a grid shifted east: the union stays one arc over the antimeridian.
    r.write('x.grb2', series(10, 179, 1, 6, [0, 1]));
    r.hub.notify('download');
    await settle(500);
    const upd = r.events[1].changes[0];
    assert.equal(upd.change, 'updated');
    assert.deepEqual(upd.bbox, { west: 178, south: 10, east: -176, north: 15 });
    // unionExtent: the cases around the antimeridian.
    assert.deepEqual(unionExtent({ west: 170, south: 0, east: 180, north: 1 }, { west: -180, south: 2, east: -170, north: 3 }), {
      west: 170,
      south: 0,
      east: -170,
      north: 3,
    });
    assert.deepEqual(unionExtent({ west: -180, south: 0, east: 180, north: 1 }, { west: 10, south: 0, east: 20, north: 1 }), {
      west: -180,
      south: 0,
      east: 180,
      north: 1,
    });
    assert.deepEqual(unionExtent({ west: 10, south: 0, east: 20, north: 1 }, { west: 50, south: 0, east: 60, north: 1 }), {
      west: 10,
      south: 0,
      east: 60,
      north: 1,
    });
  }),
);

test('events: the snapshot etags and ranks equal /coverage for a box over the fixtures (grids, UTCEF stations, legacy stations)', () => {
  const dir = gribDirOf({ 'a.grb2': A(), 'b.grb2': A([0, 1]) });
  const u: Record<string, UtcefStationSpec[]> = { 'u.utcef': [['S1', 53.0, 5.0]] };
  const state: ApiState = {
    data: legacyData,
    error: null,
    preferGrib: true,
    grib: createGribSource(dir, 0),
    utcef: createUtcefSource(writeUtcefDir(u), 0),
    datasetRank: () => [
      { id: 'B', type: 'grib2', files: ['b.grb2'] },
      { id: 'U', type: 'utcef', files: ['u.utcef'] },
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
    ],
  };
  const box = parseBboxWrap('-180,-90,180,90') as Exclude<ReturnType<typeof parseBboxWrap>, { error: string }>;
  const cov = buildCoverage(state, box, { quantity: 'current' });
  const snap = takeSnapshot(state);
  assert.ok(cov.sources.length >= 3);
  assert.deepEqual(
    [...snap.values()].map((s) => [s.id, s.etag, s.rank, s.extent]),
    cov.sources.map((s) => [s.id, s.etag, s.rank, s.extent]),
  );
  // The unowned-file / orphan listing is the same too (no stack).
  const orphans: ApiState = { ...state, datasetRank: undefined };
  assert.deepEqual(
    [...takeSnapshot(orphans).values()].map((s) => [s.id, s.etag]),
    buildCoverage(orphans, box, { quantity: 'current' }).sources.map((s) => [s.id, s.etag]),
  );
  assert.deepEqual([...diffSnapshots(snap, snap)], []);
  assert.deepEqual(takeSnapshot({ data: null, error: 'none' }).size, 0);
});

// ── Debounce, serialization, listeners ──

test(
  'events: the debounce is trailing: 500 ms after the LAST notify, with the union of reasons, capped at 2 s from the first',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
    await listen(r);
    r.hub.notify('download');
    await settle(200);
    r.stack = [entry('b'), entry('a')];
    r.hub.notify('priority');
    await settle(499);
    assert.equal(r.events.length, 0, '499 ms after the last notify');
    await settle(1);
    assert.equal(r.events.length, 1);
    assert.deepEqual(r.events[0].reasons, ['download', 'priority']);
    // A steady stream (every 400 ms) cannot postpone the event beyond 2 s from the first pending notify.
    r.stack = [entry('a'), entry('b')];
    r.hub.notify('priority');
    for (let i = 0; i < 4; i++) {
      await settle(400);
      r.hub.notify('priority');
    }
    await settle(399); // t = 1999
    assert.equal(r.events.length, 1);
    await settle(1); // t = 2000
    assert.equal(r.events.length, 2);
  }),
);

test(
  'events: runs never overlap; a change that lands during a run is reported by the next one',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    let injected = false;
    const slow = createChangeHub(r.state, () => true, {
      load: async () => {
        const mod = await import('../dist/s100Events.js');
        return {
          ...mod,
          diffSnapshots(prev, next) {
            const out = mod.diffSnapshots(prev, next);
            if (prev !== null && !injected) {
              // After this run's snapshot was taken: a change only the follow-up run can see.
              injected = true;
              r.write('c.grb2', A());
              r.stack = [...r.stack, entry('c')];
              slow.notify('delete');
              assert.equal(slow.stats.timerArmed, false, 'no second run while this one is busy');
            }
            return out;
          },
        } as S100EventsModule;
      },
      warn: () => {},
    });
    const got: S100ChangeEvent[] = [];
    slow.subscribe((e) => {
      got.push(e);
    });
    await settle(1); // baseline
    r.write('b.grb2', A());
    r.stack = [entry('a'), entry('b')];
    slow.notify('download');
    await settle(500); // run 1 reports B and, while busy, C appears
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].reasons, ['download']);
    assert.deepEqual(
      got[0].changes.map((c) => [c.id, c.change]),
      [['B', 'added']],
    );
    assert.equal(slow.stats.timerArmed, true, 'the follow-up run is armed');
    await settle(500);
    assert.equal(got.length, 2);
    assert.deepEqual(got[1].reasons, ['delete']);
    assert.deepEqual(
      got[1].changes.map((c) => [c.id, c.change]),
      [['C', 'added']],
    );
  }),
);

test(
  'events: unsubscribe is idempotent; the last one cancels the timer and frees the snapshot; a throwing listener is isolated',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const warnings: string[] = [];
    const hub = createChangeHub(r.state, () => true, { warn: (m) => warnings.push(m) });
    const good: S100ChangeEvent[] = [];
    const unBad = hub.subscribe(() => {
      throw new Error('boom');
    });
    const unGood = hub.subscribe((e) => good.push(e));
    await settle(1);
    assert.equal(hub.stats.snapshotHeld, true);
    r.write('b.grb2', A());
    r.stack = [entry('a'), entry('b')];
    hub.notify('download');
    await settle(500);
    assert.equal(good.length, 1, 'the other listener still gets the event');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /listener threw/);
    unBad();
    unBad();
    assert.equal(hub.stats.listeners, 1);
    hub.notify('priority');
    assert.equal(hub.stats.timerArmed, true);
    unGood();
    unGood();
    assert.deepEqual(hub.stats.listeners, 0);
    assert.equal(hub.stats.timerArmed, false, 'the last unsubscribe cancels the pending timer');
    assert.equal(hub.stats.snapshotHeld, false, 'and drops the snapshot');
    hub.notify('download');
    assert.equal(hub.stats.timerArmed, false);
    await settle(1000);
    assert.equal(good.length, 1);
  }),
);

// ── Lifecycle ──

test(
  'events: listeners survive stop/start, nothing fires while stopped, start gives a new instance, seq 1 and a restart event',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
    await listen(r);
    const first = r.hub.instance;
    r.write('c.grb2', A());
    r.stack = [...r.stack, entry('c')];
    r.hub.notify('download');
    await settle(500);
    assert.equal(r.hub.seq, 1);
    // stop(): a pending timer is cancelled, notifies are ignored.
    r.hub.notify('priority');
    let stopped = 0;
    r.hub.onStopped(() => stopped++);
    r.running.value = false;
    r.hub.onStop();
    assert.equal(stopped, 1);
    assert.equal(r.hub.stats.timerArmed, false);
    assert.equal(r.hub.stats.snapshotHeld, false);
    r.hub.notify('download');
    await settle(2000);
    assert.equal(r.events.length, 1);
    // start(): new instance, seq restarts, one event listing everything as added.
    r.running.value = true;
    r.hub.onStart();
    assert.notEqual(r.hub.instance, first);
    assert.equal(r.hub.seq, 0);
    await settle(1);
    assert.equal(r.events.length, 2);
    const ev = r.events[1];
    assert.equal(ev.instance, r.hub.instance);
    assert.equal(ev.seq, 1);
    assert.deepEqual(ev.reasons, ['restart']);
    assert.deepEqual(
      ev.changes.map((x) => [x.id, x.change, x.rank]),
      [
        ['A', 'added', 0],
        ['B', 'added', 1],
        ['C', 'added', 2],
      ],
    );
    // And diffs continue from that snapshot.
    r.stack = [entry('c'), entry('b'), entry('a')];
    r.hub.notify('priority');
    await settle(500);
    assert.equal(r.events[2].seq, 2);
  }),
);

test('events: the plugin lifecycle: onChange survives stop/start', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'ev-plugin-'));
  fs.writeFileSync(path.join(dir, 'a.grb2'), encodeGrib2File(A()));
  const emitted: Record<string, any> = {};
  const plugin = pluginConstructor({
    getDataDirPath: () => dir,
    setPluginStatus() {},
    setPluginError() {},
    handleMessage() {},
    emitPropertyValue(n: string, v: unknown) {
      emitted[n] = v;
    },
  });
  const cfg = { dataDir: dir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' };
  plugin.start(cfg);
  const api = emitted.tidalCurrentsS100 as ReturnType<typeof createS100Api>;
  assert.equal(typeof api.onChange, 'function');
  const got: S100ChangeEvent[] = [];
  const un = api.onChange((e) => got.push(e));
  const until = async (n: number) => {
    for (let i = 0; i < 1000 && got.length < n; i++) await new Promise((res) => setTimeout(res, 10)); // up to 10 s: slow runners
  };
  // Subscribing while running takes a baseline only: no event.
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(got.length, 0);
  plugin.stop();
  plugin.start(cfg);
  await until(1);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].reasons, ['restart']);
  assert.equal(got[0].seq, 1);
  assert.deepEqual(
    got[0].changes.map((c) => [c.change, c.id.startsWith('orphan:grib:')]),
    [['added', true]],
  );
  const firstInstance = got[0].instance;
  plugin.stop();
  plugin.start(cfg);
  await until(2);
  assert.notEqual(got[1].instance, firstInstance);
  assert.equal(got[1].seq, 1);
  un();
  un();
  plugin.stop();
  assert.throws(() => api.onChange('nope' as any), TypeError);
});

// ── The loaders' onReload hook ──

test('events: onReload fires when the GRIB / UTCEF source reloaded, not when the signature is unchanged', () => {
  const gdir = gribDirOf({ 'a.grb2': A() });
  let g = 0;
  const grib = createGribSource(gdir, 0, () => g++);
  grib.get();
  assert.equal(g, 1, 'the first load');
  grib.get();
  grib.get();
  assert.equal(g, 1, 'same signature: no reload, no call');
  fs.writeFileSync(path.join(gdir, 'b.grb2'), encodeGrib2File(A()));
  grib.get();
  assert.equal(g, 2);
  grib.invalidate();
  grib.get();
  assert.equal(g, 2, 'invalidate alone re-stats; an unchanged directory is not a reload');
  fs.unlinkSync(path.join(gdir, 'b.grb2'));
  grib.get();
  assert.equal(g, 3);

  const udir = writeUtcefDir({ 'u.utcef': [['S1', 53, 5]] });
  let u = 0;
  const utcef = createUtcefSource(udir, 0, () => u++);
  utcef.get();
  utcef.get();
  assert.equal(u, 1);
  fs.writeFileSync(path.join(udir, 'v.utcef'), fs.readFileSync(path.join(udir, 'u.utcef')));
  utcef.get();
  assert.equal(u, 2);
  // Without the hook nothing changes.
  createGribSource(gdir, 0).get();
  createUtcefSource(udir, 0).get();
});

test(
  'events: a loader reload inside the hub run is part of that run, not a new trigger; a hand-dropped file is a reload event',
  withTimers(async () => {
    const dir = gribDirOf({ 'a.grb2': A() });
    const state: ApiState = { data: null, error: null, preferGrib: true };
    const hub = createChangeHub(state, () => true, { warn: () => {} });
    state.grib = createGribSource(dir, 0, () => hub.notify('reload'));
    const got: S100ChangeEvent[] = [];
    hub.subscribe((e) => got.push(e));
    await settle(1); // baseline: the first load runs inside the run and does not arm anything
    assert.equal(hub.stats.timerArmed, false);
    fs.writeFileSync(path.join(dir, 'b.grb2'), encodeGrib2File(A()));
    state.grib.get(); // somebody (a request) re-reads: the loader reports it
    assert.equal(hub.stats.timerArmed, true);
    await settle(500);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].reasons, ['reload']);
    assert.deepEqual(
      got[0].changes.map((c) => [c.id, c.change]),
      [['grib:b.grb2', 'added']],
    );
    assert.equal(hub.stats.timerArmed, false);
  }),
);

// ── SSE ──

class FakeRes {
  head: { status: number; headers: Record<string, string> } | null = null;
  chunks: string[] = [];
  ended = 0;
  code = 200;
  body: unknown;
  private closers: Array<() => void> = [];
  writeHead(status: number, headers: Record<string, string>) {
    this.head = { status, headers };
  }
  write(c: string) {
    this.chunks.push(c);
    return true;
  }
  end() {
    this.ended++;
  }
  on(_e: 'close', cb: () => void) {
    this.closers.push(cb);
  }
  status(c: number) {
    this.code = c;
    return this;
  }
  json(b: unknown) {
    this.body = b;
  }
  close() {
    for (const c of this.closers) c();
  }
  get text() {
    return this.chunks.join('');
  }
}

function sseRig(opts: { secure?: boolean } = {}) {
  const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
  const admission = createSseAdmission(opts.secure ? () => true : undefined);
  const routes = new Map<string, (req: any, res: any) => void>();
  registerS100Routes({ get: (p, h) => routes.set(p, h) }, r.state, () => r.running.value, { hub: r.hub, admission });
  const connect = (permissions?: string) => {
    const res = new FakeRes();
    routes.get('/s100/events')!({ params: {}, query: {}, skPrincipal: permissions ? { permissions } : undefined }, res);
    return res;
  };
  return { r, admission, routes, connect };
}

test(
  'sse: framing: :connected, ready {instance, seq}, then change events with id and the same JSON; heartbeat per connection',
  withTimers(async () => {
    const { r, connect } = sseRig();
    const res = connect();
    assert.equal(res.head!.status, 200);
    assert.deepEqual(res.head!.headers, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    assert.deepEqual(res.chunks, [':connected\n\n'], '`ready` waits for the baseline');
    await settle(1); // the connection is the first listener: baseline
    assert.equal(res.chunks[1], `event: ready\ndata: ${JSON.stringify({ instance: r.hub.instance, seq: 0 })}\n\n`);
    r.write('c.grb2', A());
    r.stack = [...r.stack, entry('c')];
    r.hub.notify('download');
    await settle(500);
    const frame = res.chunks[2];
    const m = /^event: change\nid: 1\ndata: (.*)\n\n$/s.exec(frame);
    assert.ok(m, frame);
    const ev = JSON.parse(m[1]);
    assert.equal(ev.seq, 1);
    assert.equal(ev.instance, r.hub.instance);
    assert.deepEqual(
      ev.changes.map((c: any) => [c.id, c.change]),
      [['C', 'added']],
    );
    // Heartbeat: every 15 s, on this connection only. (mock only setTimeout: use a real interval check via the source of truth)
    res.close();
    assert.equal(res.ended, 1);
  }),
);

test('sse: the heartbeat is a 15 s interval per connection and stops with it', () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    const { connect, r } = sseRig();
    const a = connect();
    const b = connect();
    mock.timers.tick(15_000);
    assert.equal(a.chunks.filter((c) => c === ':hb\n\n').length, 1);
    assert.equal(b.chunks.filter((c) => c === ':hb\n\n').length, 1);
    a.close();
    mock.timers.tick(15_000);
    assert.equal(a.chunks.filter((c) => c === ':hb\n\n').length, 1, 'closed: no more');
    assert.equal(b.chunks.filter((c) => c === ':hb\n\n').length, 2);
    b.close();
    assert.equal(r.hub.stats.listeners, 0);
  } finally {
    mock.timers.reset();
  }
});

test(
  'sse: public viewers share ONE cap with /downloads/events; admins are not capped; a close releases once',
  withTimers(async () => {
    const { admission, connect, r } = sseRig({ secure: true });
    // 31 slots taken as the manager's /downloads/events would.
    const held: Array<() => void> = [];
    for (let i = 0; i < MAX_PUBLIC_SSE_CLIENTS - 1; i++)
      held.push(admission.admit({ skPrincipal: { permissions: 'readonly' } }, new FakeRes())!);
    const one = connect('readonly');
    assert.equal(one.head!.status, 200);
    const over = connect('readonly');
    assert.equal(over.head, null);
    assert.equal(over.code, 503);
    const admin = connect('admin');
    assert.equal(admin.head!.status, 200, 'admins are never capped');
    one.close();
    one.close(); // idempotent: the slot is released once
    assert.equal(one.ended, 1);
    const again = connect('readonly');
    assert.equal(again.head!.status, 200);
    const full = connect('readonly');
    assert.equal(full.code, 503, 'only one slot came back');
    held.forEach((h) => h());
    again.close();
    admin.close();
    assert.equal(r.hub.stats.listeners, 0);
  }),
);

test(
  'sse: stop sends event: stopped and ends every connection, releasing listener, heartbeat and slot; a connection while stopped is 503',
  withTimers(async () => {
    const { r, connect, admission } = sseRig({ secure: true });
    const a = connect('readonly');
    const b = connect('admin');
    r.running.value = false;
    r.hub.onStop();
    for (const res of [a, b]) {
      assert.equal(res.chunks[res.chunks.length - 1], 'event: stopped\ndata: {}\n\n');
      assert.equal(res.ended, 1);
    }
    assert.equal(r.hub.stats.listeners, 0);
    a.close(); // the socket close after our end(): nothing is released twice
    assert.equal(a.ended, 1);
    const late = connect('readonly');
    assert.equal(late.code, 503);
    assert.deepEqual(late.body, { error: 'signalk-tidal-currents is not running' });
    // The slot of `a` was returned: the cap is intact.
    const slots = Array.from({ length: MAX_PUBLIC_SSE_CLIENTS }, () =>
      admission.admit({ skPrincipal: { permissions: 'readonly' } }, new FakeRes()),
    );
    assert.ok(slots.every((s) => typeof s === 'function'));
  }),
);

test('sse: /s100/events is on the plugin router (behind access readonly), not on the v2 mount, and is declared in the spec', () => {
  const registered: Array<{ method: string; path: string; level: string }> = [];
  const rec = (level: string) => (method: string) => (p: string) => void registered.push({ method, path: p, level });
  const group = (level: string) => ({
    get: rec(level)('GET'),
    post: rec(level)('POST'),
    put: rec(level)('PUT'),
    delete: rec(level)('DELETE'),
  });
  const plugin = pluginConstructor({});
  plugin.registerWithRouter({ ...group('admin'), access: (l: string) => group(l) } as any);
  const events = registered.filter((x) => x.path === '/s100/events');
  assert.deepEqual(events, [{ method: 'GET', path: '/s100/events', level: 'readonly' }]);
  const v2: string[] = [];
  registerRoutes({ get: (p: string) => void v2.push(p) }, { data: null, error: null });
  assert.ok(!v2.some((p) => p.includes('s100')));
  const spec = plugin.getOpenApi();
  assert.ok(spec.paths['/s100/events'].get.responses['200']);
  assert.ok(spec.components.schemas.S100ChangeEvent);
});

test('sse: through the real wiring, /downloads/events and /s100/events share ONE cap of public viewers', () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'ev-cap-'));
  fs.writeFileSync(path.join(dir, 'a.grb2'), encodeGrib2File(A()));
  const plugin = pluginConstructor({
    getDataDirPath: () => dir,
    setPluginStatus() {},
    setPluginError() {},
    handleMessage() {},
    securityStrategy: { isDummy: () => false },
  });
  const routes = new Map<string, (req: any, res: any) => void>();
  const rec = (m: string) => (p: string, h: (req: any, res: any) => void) => void routes.set(`${m} ${p}`, h);
  const group = { get: rec('GET'), post: rec('POST'), put: rec('PUT'), delete: rec('DELETE') };
  plugin.registerWithRouter({ ...group, access: () => group } as any);
  plugin.start({ dataDir: dir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  try {
    const open = (route: string) => {
      const res = new FakeRes();
      routes.get(route)!({ params: {}, query: {}, skPrincipal: { permissions: 'readonly' } }, res);
      return res;
    };
    const downloads = Array.from({ length: MAX_PUBLIC_SSE_CLIENTS }, () => open('GET /downloads/events'));
    assert.ok(downloads.every((d) => d.head?.status === 200));
    const refused = open('GET /s100/events');
    assert.equal(refused.code, 503);
    assert.equal(refused.head, null);
    downloads[0].close();
    const admitted = open('GET /s100/events');
    assert.equal(admitted.head?.status, 200);
    admitted.close();
    for (const d of downloads.slice(1)) d.close();
  } finally {
    plugin.stop();
  }
});

// ── Water level ──

const level = (value: number): EncodeField => ({
  ...fld(1, 0, 52.9, 4.9, 0.1, 5, 0, T0),
  category: 3,
  decScale: 3,
  values: new Array(25).fill(value),
});
const SEP = `datum/s-1/B_sep_native_lat_${'a'.repeat(12)}.grb2`;

function levelRig() {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'evwl-'));
  const manifestPath = path.join(dataDir, 'install-manifest.json');
  const put = (rel: string, f: EncodeField) => {
    const target = path.join(dataDir, 'waterlevel', rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, encodeGrib2File([f]));
  };
  writeManifestAtomic(manifestPath, { manifest_version: 1, installs: [] });
  const r = rig({ 'a.grb2': A() }, [entry('a')]);
  let gets = 0;
  const clock = { t: 1_000_000 };
  const inner = createWaterLevelHolder(
    dataDir,
    manifestPath,
    undefined,
    () => clock.t,
    () => r.hub.notify('reload'),
  );
  const holder = {
    get: () => {
      gets++;
      return inner.get();
    },
    invalidate: () => inner.invalidate(),
  };
  r.state.waterLevel = holder;
  const wlEtags = async () => {
    const data = await inner.get();
    const sources = data ? waterLevelSourcesOf(data, W) : [];
    return new Map(buildCoverage(r.state, W, { quantity: 'waterLevel', waterLevelSources: sources }).sources.map((x) => [x.id, x]));
  };
  return { r, put, clock, holder, dataDir, manifestPath, wlEtags, gets: () => gets };
}

test(
  'events: water level: a download, a rewrite and a delete are added / updated / removed with the /coverage etag, ranked after the currents',
  withTimers(async () => {
    const { r, put, holder, dataDir, wlEtags } = levelRig();
    await listen(r);
    put('A_wl_lat.grb2', level(1));
    holder.invalidate();
    r.hub.notify('download');
    await settle(500);
    let ch = r.events[0].changes;
    assert.equal(ch.length, 1);
    const cov = await wlEtags();
    assert.deepEqual([ch[0].quantity, ch[0].depth, ch[0].change, ch[0].rank], ['waterLevel', null, 'added', 1]);
    assert.equal(ch[0].etag, cov.get(ch[0].id)!.etag);
    assert.deepEqual(ch[0].bbox, cov.get(ch[0].id)!.extent);
    // Rewritten on a larger grid: updated.
    const bigger: EncodeField = { ...fld(1, 0, 52.9, 4.9, 0.1, 6, 0, T0), category: 3, decScale: 3, values: new Array(36).fill(2) };
    put('A_wl_lat.grb2', bigger);
    holder.invalidate();
    r.hub.notify('download');
    await settle(500);
    ch = r.events[1].changes;
    assert.deepEqual([ch[0].quantity, ch[0].change], ['waterLevel', 'updated']);
    assert.equal(ch[0].etag, (await wlEtags()).get(ch[0].id)!.etag);
    // Deleted: removed.
    fs.rmSync(path.join(dataDir, 'waterlevel'), { recursive: true });
    holder.invalidate();
    r.hub.notify('delete');
    await settle(500);
    ch = r.events[2].changes;
    assert.deepEqual([ch[0].quantity, ch[0].change, ch[0].etag, ch[0].rank], ['waterLevel', 'removed', null, null]);
  }),
);

test(
  'events: water level: a changed separation grid updates the converted source only; a hand-dropped file is a reload event',
  withTimers(async () => {
    const { r, put, clock, holder, dataDir, manifestPath, wlEtags } = levelRig();
    put('B/B_wl_native.grb2', level(3));
    put(SEP, level(0.5));
    put('A_wl_lat.grb2', level(1));
    writeManifestAtomic(manifestPath, {
      manifest_version: 1,
      installs: [
        {
          id: 'cur-wl:B:forecast',
          catalogSourceId: 'cur-wl',
          type: 'grib2-waterlevel',
          files: ['waterlevel/B/B_wl_native.grb2'],
          size_bytes: 1,
          downloaded_at: '2026-01-01T00:00:00Z',
          verticalDatum: 'model_native',
          datumMethod: 'raw',
          regionId: 'B',
        },
        {
          id: 'sep-grids:B_native_to_lat',
          catalogSourceId: 'sep-grids',
          type: 'grib2-datum-separation',
          files: [`waterlevel/${SEP}`],
          size_bytes: 1,
          downloaded_at: '2026-01-01T00:00:00Z',
          regionId: 'B',
          fromDatum: 'model_native',
          toDatum: 'lat',
          datumMethod: 'official_grid',
        },
      ],
    });
    await listen(r);
    const before = await wlEtags();
    const sepFile = path.join(dataDir, 'waterlevel', SEP);
    fs.writeFileSync(sepFile, encodeGrib2File([level(0.75)]));
    fs.utimesSync(sepFile, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    holder.invalidate();
    r.hub.notify('download');
    await settle(500);
    const after = await wlEtags();
    assert.deepEqual(
      r.events[0].changes.map((c) => [c.id, c.change]),
      [['cur-wl:B:forecast', 'updated']],
    );
    assert.equal(r.events[0].changes[0].etag, after.get('cur-wl:B:forecast')!.etag);
    assert.notEqual(before.get('cur-wl:B:forecast')!.etag, after.get('cur-wl:B:forecast')!.etag);
    // The holder noticing a changed folder by itself (a hand-dropped file) reports 'reload'.
    put('C_wl_msl.grb2', level(4));
    clock.t += 120_000;
    await holder.get(); // the throttled stamp check sees the new file and calls onReload
    await settle(500);
    assert.deepEqual(r.events[1].reasons, ['reload']);
    assert.deepEqual(
      r.events[1].changes.map((c) => c.change),
      ['added'],
    );
  }),
);

test(
  'events: water level: a failing load is left out (one warning, no throw); with no listener the holder is never asked',
  withTimers(async () => {
    const { r } = levelRig();
    let asked = 0;
    r.state.waterLevel = {
      get: () => {
        asked++;
        return Promise.reject(new Error('wl boom'));
      },
      invalidate() {},
    };
    for (const reason of ['download', 'delete', 'priority', 'reload'] as const) r.hub.notify(reason);
    await settle(2000);
    assert.equal(asked, 0, 'no listener: the event code never reads water level');
    const warn = mock.method(console, 'warn', () => {});
    try {
      await listen(r);
      r.write('b.grb2', A());
      r.stack = [...r.stack, entry('b')];
      r.hub.notify('download');
      await settle(500);
      assert.deepEqual(
        r.events[0].changes.map((c) => [c.id, c.quantity, c.change]),
        [['B', 'current', 'added']],
      );
      assert.equal(warn.mock.calls.filter((c) => /water level could not be loaded/.test(String(c.arguments[0]))).length, 1);
    } finally {
      warn.mock.restore();
    }
  }),
);

test('holder: onReload fires on a stamp change and when the folder goes away, not on invalidate()', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'evwl-'));
  const manifestPath = path.join(dataDir, 'install-manifest.json');
  const f = path.join(dataDir, 'waterlevel', 'A_wl_lat.grb2');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, encodeGrib2File([level(1)]));
  let t = 1_000_000;
  let calls = 0;
  const holder = createWaterLevelHolder(
    dataDir,
    manifestPath,
    async () => ({ loadWaterLevelStore }),
    () => t,
    () => calls++,
  );
  await holder.get();
  assert.equal(calls, 0, 'the first load is not a reload');
  holder.invalidate();
  await holder.get();
  assert.equal(calls, 0, 'invalidate() is the plugin telling us');
  t += 61_000;
  await holder.get();
  assert.equal(calls, 0, 'nothing changed');
  fs.writeFileSync(path.join(dataDir, 'waterlevel', 'B_wl_lat.grb2'), encodeGrib2File([level(2)]));
  t += 61_000;
  await holder.get();
  assert.equal(calls, 1);
  fs.rmSync(path.join(dataDir, 'waterlevel'), { recursive: true });
  await holder.get();
  assert.equal(calls, 2);
  await holder.get();
  assert.equal(calls, 2);
});

// ── Review round 1 ──

const waitFor = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  for (let i = 0; i < ms / 10 && !cond(); i++) await new Promise((res) => setTimeout(res, 10));
};

test(
  'events: a last unsubscribe during a run followed by a new subscribe still takes the baseline (no swallowed first change)',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    let gate: (() => void) | null = null;
    let hold = false;
    const hub = createChangeHub(r.state, () => true, {
      load: async () => {
        if (hold) await new Promise<void>((res) => (gate = res));
        return import('../dist/s100Events.js') as Promise<S100EventsModule>;
      },
      warn: () => {},
    });
    const got: S100ChangeEvent[] = [];
    const un1 = hub.subscribe(() => {});
    await settle(1);
    r.write('b.grb2', A());
    r.stack = [entry('a'), entry('b')];
    hold = true;
    hub.notify('download');
    mock.timers.tick(500); // the run starts and waits at the gate
    await flush();
    un1(); // cancels: epoch bump, snapshot dropped
    hub.subscribe((e) => got.push(e)); // busy: cannot arm
    hold = false;
    (gate as unknown as () => void)();
    await flush(); // the cancelled run ends and re-arms
    await settle(1); // the finished run re-arms the owed baseline
    assert.equal(hub.stats.snapshotHeld, true, 'the baseline was taken');
    assert.equal(got.length, 0, 'and it is not an event');
    r.write('c.grb2', A());
    r.stack = [...r.stack, entry('c')];
    hub.notify('download');
    await settle(500);
    assert.deepEqual(
      got.map((e) => e.changes.map((c) => [c.id, c.change])),
      [[['C', 'added']]],
      'the next real change is an event, not the baseline',
    );
  }),
);

test(
  'events: a failed run keeps the restart event (and the baseline) owed and retries',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    let failures = 1;
    const warnings: string[] = [];
    const hub = createChangeHub(r.state, () => true, {
      load: async () => {
        if (failures-- > 0) throw new Error('import failed');
        return import('../dist/s100Events.js') as Promise<S100EventsModule>;
      },
      warn: (m) => warnings.push(m),
    });
    const got: S100ChangeEvent[] = [];
    hub.subscribe((e) => got.push(e));
    await settle(1); // the baseline run failed
    assert.equal(warnings.length, 1);
    assert.equal(hub.stats.snapshotHeld, false);
    await settle(5000); // the retry takes the baseline
    assert.equal(hub.stats.snapshotHeld, true);
    failures = 1;
    hub.onStart(); // a restart event is owed; its first attempt fails too
    await settle(1);
    assert.equal(got.length, 0);
    await settle(5000);
    assert.equal(got.length, 1, 'the restart event was not lost');
    assert.deepEqual(got[0].reasons, ['restart']);
    assert.deepEqual(
      got[0].changes.map((c) => c.id),
      ['A'],
    );
  }),
);

test(
  'events: an async listener that rejects is warned about, never an unhandledRejection',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const warnings: string[] = [];
    const hub = createChangeHub(r.state, () => true, { warn: (m) => warnings.push(m) });
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown) => seen.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      // An async listener is not a `void` function: the hub must cope with the promise it returns.
      hub.subscribe((() => Promise.reject(new Error('async boom'))) as unknown as (e: S100ChangeEvent) => void);
      await settle(1);
      r.write('b.grb2', A());
      r.stack = [entry('a'), entry('b')];
      hub.notify('download');
      await settle(500);
      await new Promise((res) => setImmediate(res));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(seen, []);
    assert.equal(warnings.filter((w) => /rejected/.test(w)).length, 1);
  }),
);

test(
  "events: 'reload' is only for changes the plugin did not cause: a manager reason drops it",
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    await listen(r);
    r.write('b.grb2', A());
    r.stack = [...r.stack, entry('b')];
    r.hub.notify('download');
    r.hub.notify('reload'); // what updateStatus()'s get() reports right after a manager action
    await settle(500);
    assert.deepEqual(r.events[0].reasons, ['download']);
  }),
);

test(
  'events: a reload the water-level holder reports while it loads is a new trigger (the run re-arms), not folded away',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    let reportOnce = false;
    r.state.waterLevel = {
      get: async () => {
        await Promise.resolve();
        if (reportOnce) {
          reportOnce = false;
          r.hub.notify('reload');
        }
        return null;
      },
      invalidate() {},
    };
    await listen(r);
    reportOnce = true;
    r.hub.notify('download');
    await settle(500);
    const runs = r.hub.stats.runs;
    assert.equal(r.hub.stats.timerArmed, true, 'a follow-up run is armed');
    await settle(500);
    assert.equal(r.hub.stats.runs, runs + 1);
  }),
);

test(
  'events: the same function subscribed twice is two registrations; each unsubscribe removes its own',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const got: S100ChangeEvent[] = [];
    const fn = (e: S100ChangeEvent) => got.push(e);
    const un1 = r.hub.subscribe(fn);
    const un2 = r.hub.subscribe(fn);
    await settle(1);
    r.write('b.grb2', A());
    r.stack = [...r.stack, entry('b')];
    r.hub.notify('download');
    await settle(500);
    assert.equal(got.length, 2, 'called once per registration');
    un1();
    un1();
    assert.equal(r.hub.stats.listeners, 1);
    r.write('c.grb2', A());
    r.stack = [...r.stack, entry('c')];
    r.hub.notify('download');
    await settle(500);
    assert.equal(got.length, 3);
    un2();
    assert.equal(r.hub.stats.listeners, 0);
  }),
);

test('events: the instance id is made lazily and changes on every start', () => {
  const r = rig({ 'a.grb2': A() }, [entry('a')]);
  const first = r.hub.instance;
  assert.equal(r.hub.instance, first);
  r.hub.onStart();
  assert.notEqual(r.hub.instance, first);
});

test('holder: onReload fires when a waterlevel/ folder first appears after get() saw it missing, not on the first load', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'evwl-'));
  const manifestPath = path.join(dataDir, 'install-manifest.json');
  let calls = 0;
  const holder = createWaterLevelHolder(
    dataDir,
    manifestPath,
    async () => ({ loadWaterLevelStore }),
    undefined,
    () => calls++,
  );
  assert.equal(await holder.get(), null);
  assert.equal(calls, 0);
  const f = path.join(dataDir, 'waterlevel', 'A_wl_lat.grb2');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, encodeGrib2File([level(1)]));
  assert.ok(await holder.get());
  assert.equal(calls, 1, 'a hand-created folder is reported');
  holder.invalidate();
  await holder.get();
  assert.equal(calls, 1, 'invalidate() is not');
  const present = createWaterLevelHolder(
    dataDir,
    manifestPath,
    async () => ({ loadWaterLevelStore }),
    undefined,
    () => calls++,
  );
  await present.get();
  assert.equal(calls, 1, 'the very first load is not');
});

test(
  'sse: a client that does not read (unsent output over 1 MiB) is dropped on the new route, releasing everything',
  withTimers(async () => {
    const { r, connect, admission } = sseRig({ secure: true });
    const res = connect('readonly');
    await settle(1);
    Object.defineProperty(res, 'writableLength', { value: 2 * 1024 * 1024 });
    r.write('c.grb2', A());
    r.stack = [...r.stack, entry('c')];
    r.hub.notify('download');
    await settle(500);
    assert.equal(res.ended, 1);
    assert.equal(r.hub.stats.listeners, 0);
    const slots = Array.from({ length: MAX_PUBLIC_SSE_CLIENTS }, () =>
      admission.admit({ skPrincipal: { permissions: 'readonly' } }, new FakeRes()),
    );
    assert.ok(
      slots.every((x) => typeof x === 'function'),
      'the slot was released',
    );
  }),
);

test('events: through the plugin, a manager delete is ONE event with reasons [delete] (the status refresh adds no reload)', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'ev-plugin-'));
  fs.writeFileSync(path.join(dir, 'a.grb2'), encodeGrib2File(A()));
  fs.writeFileSync(path.join(dir, 'b.grb2'), encodeGrib2File(A()));
  for (const f of ['a.grb2', 'b.grb2']) fs.utimesSync(path.join(dir, f), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  const emitted: Record<string, any> = {};
  const plugin = pluginConstructor({
    getDataDirPath: () => dir,
    setPluginStatus() {},
    setPluginError() {},
    handleMessage() {},
    emitPropertyValue(n: string, v: unknown) {
      emitted[n] = v;
    },
  });
  const routes = new Map<string, (req: any, res: any) => void>();
  const rec = (m: string) => (p: string, h: (req: any, res: any) => void) => void routes.set(`${m} ${p}`, h);
  const group = { get: rec('GET'), post: rec('POST'), put: rec('PUT'), delete: rec('DELETE') };
  plugin.registerWithRouter({ ...group, access: () => group } as any);
  plugin.start({ dataDir: dir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  const got: S100ChangeEvent[] = [];
  const un = (emitted.tidalCurrentsS100 as ReturnType<typeof createS100Api>).onChange((e) => got.push(e));
  // The SSE `ready` frame says the baseline is held (no fixed sleep).
  const sse = new FakeRes();
  routes.get('GET /s100/events')!({ params: {}, query: {} }, sse);
  await waitFor(() => sse.text.includes('event: ready'));
  assert.ok(sse.text.includes('event: ready'));
  let code = 200;
  const res = { status: (c: number) => ((code = c), res), json: () => {} };
  routes.get('DELETE /datasets/:id')!({ params: { id: 'orphan:grib:b.grb2' }, query: {} }, res);
  await waitFor(() => got.length > 0);
  await new Promise((r2) => setTimeout(r2, 700)); // nothing else follows
  un();
  sse.close();
  plugin.stop();
  assert.equal(code, 200);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].reasons, ['delete']);
  assert.deepEqual(
    got[0].changes.map((c) => [c.id, c.change]),
    [['orphan:grib:b.grb2', 'removed']],
  );
});

test(
  'zero cost (runtime): a plugin without a listener never loads s100Events.js through start, priority, delete and stop/start; a listener loads it',
  { skip: typeof (module as { register?: unknown }).register !== 'function' && 'module.register needs Node >= 18.19' },
  () => {
    const dir = fs.mkdtempSync(path.join(ROOT, 'zero-ev-'));
    const log = path.join(dir, 'loads.log');
    const dataDir = fs.mkdtempSync(path.join(ROOT, 'zero-ev-data-'));
    for (const f of ['a.grb2', 'b.grb2']) {
      fs.writeFileSync(path.join(dataDir, f), encodeGrib2File(A()));
      fs.utimesSync(path.join(dataDir, f), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    }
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
const plugin = pluginConstructor({ setPluginStatus() {}, setPluginError() {}, handleMessage() {}, emitPropertyValue(n, v) { emitted[n] = v; } });
const handlers = new Map();
const reg = (m) => (p, h) => void handlers.set(m + ' ' + p, h);
const group = { get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') };
plugin.registerWithRouter({ ...group, access: () => group });
const cfg = { dataDir: process.env.DATA_DIR, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' };
plugin.start(cfg);
const call = (key, req) => new Promise((resolve) => {
  let code = 200;
  const res = { status(c) { code = c; return res; }, json(b) { resolve({ code, body: b }); } };
  handlers.get(key)({ params: {}, query: {}, body: undefined, ...req }, res);
});
await call('GET /grid', { query: { bbox: '4.5,52.5,6,54' } });
mark('p put ' + (await call('PUT /priority', { body: { order: ['utcef', 'grib2', 'harmonic'] } })).code);
mark('p delete ' + (await call('DELETE /datasets/:id', { params: { id: 'orphan:grib:b.grb2' } })).code);
plugin.stop();
plugin.start(cfg);
await new Promise((r) => setTimeout(r, 900));
mark('quiet');
emitted.tidalCurrentsS100.onChange(() => {});
await new Promise((r) => setTimeout(r, 600));
mark('listening');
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
    assert.equal(lines[at('p put')], 'MARK p put 200');
    assert.equal(lines[at('p delete')], 'MARK p delete 200');
    const quiet = at('quiet');
    const listening = at('listening');
    assert.ok(quiet > 0 && listening > quiet, lines.join('\n'));
    const isEvents = (l: string) => /^LOAD .*\/dist\/s100Events\.js$/.test(l);
    assert.deepEqual(lines.slice(0, quiet).filter(isEvents), [], 's100Events.js loaded without a listener');
    assert.equal(lines.slice(quiet, listening).filter(isEvents).length, 1, 'a listener loads it');
  },
);

// ── Review round 2 ──

test(
  'events: a file replaced by hand before the loader re-reads is announced with the etag of the data the loader then serves',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
    // A loader that only re-stats once a minute, as in production.
    r.state.grib = createGribSource(r.dir, 60_000);
    r.state.grib.get();
    let refreshes = 0;
    r.state.refreshSources = () => {
      refreshes++;
      r.state.grib!.invalidate();
      r.state.grib!.get();
    };
    await listen(r);
    assert.equal(refreshes, 1, 'the baseline run refreshes the loaders first');
    r.write('a.grb2', series(52.9, 4.9, 0.1, 9, [0, 1, 2]));
    r.hub.notify('priority'); // any trigger: nobody told the loader about the file
    await settle(500);
    assert.equal(refreshes, 2);
    assert.equal(r.events.length, 1);
    const ch = r.events[0].changes.find((c) => c.id === 'A')!;
    assert.equal(ch.change, 'updated');
    const served = cover(r.state).sources.find((x) => x.id === 'A')!; // the loader now serves the new file
    assert.equal(ch.etag, served.etag);
    assert.deepEqual(ch.bbox, served.extent);
    // The later loader reload changes no etag, so no event is missing.
    r.state.grib.invalidate();
    r.state.grib.get();
    assert.equal(cover(r.state).sources.find((x) => x.id === 'A')!.etag, ch.etag);
  }),
);

test(
  'events: a trigger that lands before the first baseline is held is reported as everything added; the ready callback follows the baseline',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
    const order: string[] = [];
    r.hub.subscribe((e) => order.push(`event ${e.reasons.join(',')}`));
    r.hub.onBaseline(() => order.push('baseline'));
    r.hub.notify('download'); // before the baseline run
    await settle(1);
    assert.equal(r.events.length, 0);
    assert.deepEqual(order, ['baseline', 'event download']);
    // A listener subscribing after the baseline is held is called back at once.
    let late = 0;
    r.hub.onBaseline(() => late++);
    assert.equal(late, 1);
    // A callback removed before the baseline never runs.
    const r2 = rig({ 'a.grb2': A() }, [entry('a')]);
    let never = 0;
    r2.hub.subscribe(() => {});
    const off = r2.hub.onBaseline(() => never++);
    off();
    await settle(1);
    assert.equal(never, 0);
    // No trigger: the baseline is silent.
    const r3 = rig({ 'a.grb2': A() }, [entry('a')]);
    await listen(r3);
  }),
);

test(
  'events: the first-baseline event lists every entry as added with the reasons that arrived',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A(), 'b.grb2': A() }, [entry('a'), entry('b')]);
    const got: S100ChangeEvent[] = [];
    r.hub.subscribe((e) => got.push(e));
    r.hub.notify('priority');
    await settle(1);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].reasons, ['priority']);
    assert.deepEqual(
      got[0].changes.map((c) => [c.id, c.change]),
      [
        ['A', 'added'],
        ['B', 'added'],
      ],
    );
  }),
);

test('holder: after a failed load the next successful one is reported', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'evwl-'));
  const manifestPath = path.join(dataDir, 'install-manifest.json');
  const f = path.join(dataDir, 'waterlevel', 'A_wl_lat.grb2');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, encodeGrib2File([level(1)]));
  let fail = true;
  let calls = 0;
  const holder = createWaterLevelHolder(
    dataDir,
    manifestPath,
    async () => {
      if (fail) throw new Error('boom');
      return { loadWaterLevelStore };
    },
    undefined,
    () => calls++,
  );
  await assert.rejects(holder.get(), /boom/);
  await new Promise((res) => setImmediate(res));
  assert.equal(calls, 0);
  fail = false;
  assert.ok(await holder.get());
  assert.equal(calls, 1, 'the recovered load is reported');
  holder.invalidate();
  await holder.get();
  assert.equal(calls, 1, 'an ordinary reload is not');
});

test(
  'events: a persistent failure backs off (5 s doubling), logs the stack once, and a new epoch is not delayed by a stale failure',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const warnings: string[] = [];
    let attempts = 0;
    const hub = createChangeHub(r.state, () => true, {
      load: async () => {
        attempts++;
        throw new Error('still broken');
      },
      warn: (m) => warnings.push(m),
    });
    const un = hub.subscribe(() => {});
    await settle(1);
    assert.equal(attempts, 1);
    await settle(4999);
    assert.equal(attempts, 1);
    await settle(1); // +5 s
    assert.equal(attempts, 2);
    await settle(9999);
    assert.equal(attempts, 2);
    await settle(1); // +10 s
    assert.equal(attempts, 3);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /failed: Error: still broken[\s\S]* at /, 'the first one carries the stack');
    assert.ok(!/ at /.test(warnings[1]) && /failed again/.test(warnings[1]), 'later ones are one short line');
    un();
    // A failure of a cancelled epoch does not delay the next epoch's baseline.
    let release: (() => void) | null = null;
    let slowAttempts = 0;
    const hub2 = createChangeHub(r.state, () => true, {
      load: async () => {
        slowAttempts++;
        if (slowAttempts === 1) {
          await new Promise<void>((res) => (release = res));
          throw new Error('stale failure');
        }
        return import('../dist/s100Events.js') as Promise<S100EventsModule>;
      },
      warn: () => {},
    });
    const un2 = hub2.subscribe(() => {});
    await settle(1); // run 1 waits
    un2(); // cancels its epoch
    hub2.subscribe(() => {}); // a new epoch: baseline owed (busy: cannot arm yet)
    (release as unknown as () => void)();
    await flush();
    await settle(1); // armed at once, not after the 5 s back-off
    assert.equal(hub2.stats.snapshotHeld, true);
  }),
);

test(
  'sse: HEAD answers the headers only; a socket that is already gone is cleaned up at once; a dropped client is destroyed',
  withTimers(async () => {
    const { r, routes, admission } = sseRig({ secure: true });
    const head = new FakeRes();
    routes.get('/s100/events')!({ params: {}, query: {}, method: 'HEAD', skPrincipal: { permissions: 'readonly' } }, head);
    assert.equal(head.head!.status, 200);
    assert.deepEqual(head.chunks, []);
    assert.equal(head.ended, 1);
    assert.equal(r.hub.stats.listeners, 0, 'no subscription');
    const slots = Array.from({ length: MAX_PUBLIC_SSE_CLIENTS }, () =>
      admission.admit({ skPrincipal: { permissions: 'readonly' } }, new FakeRes()),
    );
    assert.ok(
      slots.every((x) => typeof x === 'function'),
      'and no slot',
    );
    slots.forEach((x) => x!());
    // The socket closed before the handler could attach 'close'.
    const gone = new FakeRes();
    Object.defineProperty(gone, 'destroyed', { value: true });
    routes.get('/s100/events')!({ params: {}, query: {}, skPrincipal: { permissions: 'readonly' } }, gone);
    assert.equal(gone.ended, 1);
    assert.equal(r.hub.stats.listeners, 0);
    const again = Array.from({ length: MAX_PUBLIC_SSE_CLIENTS }, () =>
      admission.admit({ skPrincipal: { permissions: 'readonly' } }, new FakeRes()),
    );
    assert.ok(
      again.every((x) => typeof x === 'function'),
      'its slot is back',
    );
    // Over the buffer cap: ended AND destroyed.
    const slow = new FakeRes();
    let destroyed = 0;
    (slow as any).destroy = () => destroyed++;
    routes.get('/s100/events')!({ params: {}, query: {}, skPrincipal: { permissions: 'admin' } }, slow);
    Object.defineProperty(slow, 'writableLength', { value: 2 * 1024 * 1024 });
    r.write('c.grb2', A());
    r.stack = [...r.stack, entry('c')];
    await settle(1);
    r.hub.notify('download');
    await settle(500);
    assert.equal(slow.ended, 1);
    assert.equal(destroyed, 1);
    slow.close();
  }),
);

// ── Review round 3 ──

test(
  'events: a trigger that arrives while the first baseline awaits the water-level read stays pending: a follow-up run happens',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    let release: (() => void) | null = null;
    r.state.waterLevel = {
      get: () => new Promise((res) => (release = () => res(null))),
      invalidate() {},
    };
    r.hub.subscribe((e) => r.events.push(e));
    await settle(1); // the baseline run waits for the water-level read
    r.write('b.grb2', A());
    r.stack = [...r.stack, entry('b')];
    r.hub.notify('download'); // arrives during the await
    (release as unknown as () => void)();
    await flush();
    assert.equal(r.events.length, 0, 'the baseline itself is silent');
    r.state.waterLevel = undefined;
    const runs = r.hub.stats.runs;
    await settle(500); // the follow-up run diffs against the baseline (this change was already in it: nothing to report)
    assert.equal(r.hub.stats.runs, runs + 1, 'the trigger was not swallowed by the baseline run');
    assert.equal(r.events.length, 0);
  }),
);

test(
  'events: a water-level change whose trigger arrives while a run reads the level is reported by a follow-up run',
  withTimers(async () => {
    const { r, put, holder, dataDir } = levelRig();
    put('A_wl_lat.grb2', level(1));
    let slow = false;
    let release: (() => void) | null = null;
    r.state.waterLevel = {
      get: async () => {
        const d = await holder.get();
        if (slow) await new Promise<void>((res) => (release = res));
        return d;
      },
      invalidate: () => holder.invalidate(),
    };
    await listen(r); // the baseline holds the water-level entry
    slow = true;
    r.write('b.grb2', A());
    r.stack = [...r.stack, entry('b')];
    r.hub.notify('download');
    await settle(500); // the run waits in the level read (with the old level)
    fs.rmSync(path.join(dataDir, 'waterlevel'), { recursive: true });
    holder.invalidate();
    r.hub.notify('delete');
    slow = false;
    (release as unknown as () => void)();
    await flush();
    assert.ok(r.events[0].changes.some((c) => c.quantity === 'current' && c.change === 'added'));
    await settle(500);
    const last = r.events[r.events.length - 1];
    assert.deepEqual(last.reasons, ['delete']);
    assert.deepEqual(
      last.changes.map((c) => [c.quantity, c.change, c.etag]),
      [['waterLevel', 'removed', null]],
    );
  }),
);

test(
  'events: an empty first-baseline event is never emitted (a restart event with no entry still is)',
  withTimers(async () => {
    const state: ApiState = { data: null, error: 'no data' };
    const hub = createChangeHub(state, () => true, { warn: () => {} });
    const got: S100ChangeEvent[] = [];
    hub.subscribe((e) => got.push(e));
    hub.notify('priority');
    await settle(1);
    assert.equal(got.length, 0);
    hub.onStart();
    await settle(1);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].reasons, ['restart']);
    assert.deepEqual(got[0].changes, []);
  }),
);

test(
  'events: a baseline callback that throws does not stop the others; a remover works while the callbacks are dispatched',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const warnings: string[] = [];
    const hub = createChangeHub(r.state, () => true, { warn: (m) => warnings.push(m) });
    hub.subscribe(() => {});
    const calls: string[] = [];
    let offSecond: () => void = () => {};
    hub.onBaseline(() => {
      calls.push('first');
      offSecond(); // removes the next one during dispatch
    });
    offSecond = hub.onBaseline(() => calls.push('second'));
    hub.onBaseline(() => {
      throw new Error('cb boom');
    });
    hub.onBaseline(() => calls.push('last'));
    await settle(1);
    assert.deepEqual(calls, ['first', 'last']);
    assert.equal(warnings.filter((w) => /baseline callback threw/.test(w)).length, 1);
  }),
);

test(
  'events: in-process onChange({ onReady }) reports instance and seq once the baseline is held, and not after an unsubscribe',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const api = createS100Api(r.state, () => true, r.hub);
    const ready: Array<{ instance: string; seq: number }> = [];
    const un = api.onChange(() => {}, { onReady: (i) => ready.push(i) });
    assert.deepEqual(ready, []);
    await settle(1);
    assert.deepEqual(ready, [{ instance: r.hub.instance, seq: 0 }]);
    const later: unknown[] = [];
    api.onChange(() => {}, { onReady: (i) => later.push(i) });
    await flush();
    assert.equal(later.length, 1, 'already held: right away, never inside the call');
    un();
    const r2 = rig({ 'a.grb2': A() }, [entry('a')]);
    const api2 = createS100Api(r2.state, () => true, r2.hub);
    let never = 0;
    api2.onChange(() => {}, { onReady: () => never++ })();
    await settle(1);
    assert.equal(never, 0);
  }),
);

// ── Review round 4 ──

test(
  'events: in-process onReady survives a stop/start and a restart before the baseline, and fires once with the new instance',
  withTimers(async () => {
    // Subscribed while stopped: it fires at the baseline the start takes.
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    r.running.value = false;
    const api = createS100Api(r.state, () => r.running.value, r.hub);
    const ready: Array<{ instance: string; seq: number }> = [];
    api.onChange(() => {}, { onReady: (i) => ready.push(i) });
    await settle(1);
    assert.deepEqual(ready, []);
    r.running.value = true;
    r.hub.onStart();
    await settle(1);
    assert.deepEqual(ready, [{ instance: r.hub.instance, seq: 0 }], 'once, at the baseline (the restart event follows it)');
    // A restart before the baseline was held.
    const r2 = rig({ 'a.grb2': A() }, [entry('a')]);
    const api2 = createS100Api(r2.state, () => r2.running.value, r2.hub);
    const ready2: Array<{ instance: string; seq: number }> = [];
    api2.onChange(() => {}, { onReady: (i) => ready2.push(i) });
    r2.hub.onStart(); // before the baseline run
    await settle(1);
    await settle(1);
    assert.equal(ready2.length, 1);
    assert.equal(ready2[0].instance, r2.hub.instance);
  }),
);

test(
  'events: a throwing onReady never makes onChange throw or leak the listener; it is logged',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const api = createS100Api(r.state, () => true, r.hub);
    await listen(r); // the baseline is already held: onReady would run synchronously
    const warn = mock.method(console, 'warn', () => {});
    try {
      let un: (() => void) | undefined;
      assert.doesNotThrow(() => {
        un = api.onChange(() => {}, {
          onReady: () => {
            throw new Error('ready boom');
          },
        });
      });
      assert.equal(r.hub.stats.listeners, 2);
      await flush();
      assert.equal(warn.mock.calls.filter((c) => /onReady callback failed/.test(String(c.arguments[0]))).length, 1);
      un!();
      assert.equal(r.hub.stats.listeners, 1);
    } finally {
      warn.mock.restore();
    }
  }),
);

// ── PR #37 review ──

test(
  'events: an async onReady that rejects is logged, not an unhandled rejection',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const api = createS100Api(r.state, () => true, r.hub);
    await listen(r);
    const warn = mock.method(console, 'warn', () => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const un = api.onChange(() => {}, {
        onReady: async () => {
          throw new Error('async ready boom');
        },
      });
      await flush();
      await flush();
      assert.equal(warn.mock.calls.filter((c) => /onReady callback failed: async ready boom/.test(String(c.arguments[0]))).length, 1);
      assert.deepEqual(unhandled, []);
      un();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mock.restore();
    }
  }),
);

test(
  'events: onReady queued for a baseline that a stop discards before delivery waits for the next start',
  withTimers(async () => {
    const r = rig({ 'a.grb2': A() }, [entry('a')]);
    const api = createS100Api(r.state, () => r.running.value, r.hub);
    await listen(r); // baseline held: onReady is queued as a microtask
    const ready: Array<{ instance: string; seq: number }> = [];
    api.onChange(() => {}, { onReady: (i) => ready.push(i) });
    r.running.value = false;
    r.hub.onStop(); // before the microtask runs
    await flush();
    await settle(1);
    assert.deepEqual(ready, [], 'not delivered for the discarded baseline');
    r.running.value = true;
    r.hub.onStart();
    await settle(1);
    assert.equal(ready.length, 1);
    assert.equal((ready as Array<{ instance: string; seq: number }>)[0].instance, r.hub.instance);
  }),
);

// ── Review round 5 ──

test(
  'events: a second trigger with the SAME reason during the level read is not deduped away: the follow-up run reports the removal',
  withTimers(async () => {
    const { r, put, holder, dataDir } = levelRig();
    put('A_wl_lat.grb2', level(1));
    let slow = false;
    let releaseLevel: (() => void) | null = null;
    r.state.waterLevel = {
      get: async () => {
        const d = await holder.get();
        if (slow) await new Promise<void>((res) => (releaseLevel = res));
        return d;
      },
      invalidate: () => holder.invalidate(),
    };
    let gateLoad = false;
    let releaseLoad: (() => void) | null = null;
    const hub = createChangeHub(r.state, () => true, {
      load: async () => {
        if (gateLoad) await new Promise<void>((res) => (releaseLoad = res));
        return import('../dist/s100Events.js') as Promise<S100EventsModule>;
      },
      warn: () => {},
    });
    const got: S100ChangeEvent[] = [];
    hub.subscribe((e) => got.push(e));
    await settle(1); // baseline (holds the water-level entry)
    gateLoad = true;
    hub.notify('priority');
    await settle(500); // the run waits for its import
    hub.notify('delete'); // arrives during the import: covered by this run's snapshot
    gateLoad = false;
    slow = true;
    (releaseLoad as unknown as () => void)();
    await flush(); // now in the level read (old level)
    fs.rmSync(path.join(dataDir, 'waterlevel'), { recursive: true });
    holder.invalidate();
    hub.notify('delete'); // the SAME reason, during the read
    slow = false;
    (releaseLevel as unknown as () => void)();
    await flush();
    await settle(500);
    const last = got[got.length - 1];
    assert.ok(last, 'an event reports the removal');
    assert.deepEqual(
      last.changes.filter((c) => c.quantity === 'waterLevel').map((c) => [c.change, c.etag]),
      [['removed', null]],
    );
  }),
);
