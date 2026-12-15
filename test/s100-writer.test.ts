// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { S100Dynamicity, type S104Data, type S111Data } from '../dist/s100Types.js';
import {
  s100WriterAvailable,
  S100UnavailableError,
  s100WriterTestHooks as hooks,
  writeS104File,
  writeS111File,
} from '../dist/s100Writer.js';

const avail = await s100WriterAvailable();
const skip = avail.ok ? false : `writer unavailable: ${avail.reason}`;

// The package is optional and untyped here (loaded by variable specifier, like the worker does).
const readerOf = async (name: string): Promise<any> => import(`@dirkwa/s-100/${name}`);

after(() => hooks.reset());

const SPEED_TOL = 0.005 + 1e-6;
const nan = NaN;

/** Wrap-aware difference of two bearings in degrees. */
const angDiff = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);

function gridData(): S111Data {
  // Instance A: GRIB-like, 4 x 3 nodes, 3 hourly steps, forecast; two NaN nodes (land).
  // Instance B: UTCEF-like, 3 x 2 nodes, 2 half-hourly steps, prediction; one NaN node.
  const nA = 12;
  const nB = 6;
  const mk = (n: number, f: (i: number, t: number) => number, steps: number): Float32Array[] =>
    Array.from({ length: steps }, (_, t) => Float32Array.from({ length: n }, (_, i) => f(i, t)));
  const speedsA = mk(nA, (i, t) => 0.1 + 0.137 * i + 0.05 * t, 3);
  const dirsA = mk(nA, (i, t) => (i * 31 + t * 10 + 0.3) % 360, 3);
  for (let t = 0; t < 3; t++) {
    speedsA[t][2] = nan;
    dirsA[t][2] = nan;
    speedsA[t][7] = nan;
    dirsA[t][7] = nan;
  }
  const speedsB = mk(nB, (i, t) => 1.234 + 0.01 * i + t, 2);
  const dirsB = mk(nB, (i, t) => (350 + i * 4 + t) % 360, 2);
  speedsB[1][4] = nan;
  dirsB[1][4] = nan;
  return {
    issued: Date.UTC(2026, 4, 1, 12, 30, 15),
    layout: 'grid',
    instances: [
      {
        datasetId: 'grib:a',
        dataDynamicity: S100Dynamicity.HydrodynamicForecast,
        times: [Date.UTC(2026, 4, 1, 12), Date.UTC(2026, 4, 1, 13), Date.UTC(2026, 4, 1, 14)],
        grid: { origin: [3.5, 51.25], spacing: [0.25, 0.125], columns: 4, rows: 3 },
      },
      {
        datasetId: 'utcef:b',
        dataDynamicity: S100Dynamicity.AstronomicalPrediction,
        times: [Date.UTC(2026, 4, 1, 12), Date.UTC(2026, 4, 1, 12, 30)],
        grid: { origin: [4, 52], spacing: [0.0625, 0.0625], columns: 3, rows: 2 },
      },
    ],
    values: [
      { speeds: speedsA, directions: dirsA },
      { speeds: speedsB, directions: dirsB },
    ],
  };
}

const clone = (d: S111Data): S111Data => structuredClone(d);

function assertValues(
  read: { speed: Float32Array; direction: Float32Array },
  speeds: Float32Array,
  dirs: Float32Array,
  what: string,
): void {
  assert.equal(read.speed.length, speeds.length, what);
  for (let i = 0; i < speeds.length; i++) {
    if (Number.isNaN(speeds[i])) {
      assert.ok(Number.isNaN(read.speed[i]) && Number.isNaN(read.direction[i]), `${what}: node ${i} should be NaN`);
    } else {
      assert.ok(Math.abs(read.speed[i] - speeds[i]) <= SPEED_TOL, `${what}: speed ${i}: ${read.speed[i]} vs ${speeds[i]}`);
      assert.ok(angDiff(read.direction[i], dirs[i]) <= 0.5 + 1e-4, `${what}: dir ${i}: ${read.direction[i]} vs ${dirs[i]}`);
    }
  }
}

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

test('S-111 grid round trip: two instances, NaN nodes, times, geometry, dynamicity', { skip }, async () => {
  const data = gridData();
  const expected = clone(data);
  const bytes = await writeS111File(data);
  assert.ok(bytes instanceof Uint8Array && bytes.length > 1000);

  const { openS111 } = await readerOf('s111');
  const { openH5 } = await readerOf('hdf5');
  const ds = await openS111(bytes);
  try {
    assert.equal(ds.productSpecification, 'INT.IHO.S-111.2.0');
    assert.equal(ds.series.length, 2);
    for (let k = 0; k < 2; k++) {
      const inst = expected.instances[k];
      const s = ds.series[k];
      assert.deepEqual(s.times, inst.times.map(iso));
      assert.equal(s.geometry.kind, 'grid');
      assert.deepEqual(s.geometry.origin, inst.grid!.origin);
      assert.deepEqual(s.geometry.spacing, inst.grid!.spacing);
      assert.equal(s.geometry.columns, inst.grid!.columns);
      assert.equal(s.geometry.rows, inst.grid!.rows);
      for (let t = 0; t < inst.times.length; t++) {
        assertValues(s.read(t), expected.values[k].speeds[t], expected.values[k].directions[t], `instance ${k} step ${t}`);
      }
    }
  } finally {
    ds.close();
  }

  // dataDynamicity per instance and the depth/datum, from the HDF5 attributes (the reader does not expose them).
  const h5 = await openH5(bytes);
  try {
    const attrs = (p: string): Record<string, { value: unknown }> => h5.file.get(p).attrs;
    assert.equal(Number(attrs('SurfaceCurrent/SurfaceCurrent.01').dataDynamicity.value), S100Dynamicity.HydrodynamicForecast);
    assert.equal(Number(attrs('SurfaceCurrent/SurfaceCurrent.02').dataDynamicity.value), S100Dynamicity.AstronomicalPrediction);
    assert.equal(Number(attrs('/').depthTypeIndex.value), 1);
    assert.equal(Number(attrs('/').surfaceCurrentDepth.value), 0);
    assert.equal(Number(attrs('/').verticalDatum.value), 3);
    assert.equal(String(attrs('/').issueDate.value), '20260501');
    assert.equal(String(attrs('/').issueTime.value), '123015Z');
  } finally {
    h5.close();
  }
});

test('S-111 stations round trip', { skip }, async () => {
  const lon = Float64Array.of(4.1, 4.5, -179.5, 170.25);
  const lat = Float64Array.of(52.2, 52.0, 60.5, -12);
  const times = [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 1, 0, 30), Date.UTC(2026, 0, 1, 1)];
  const speeds = times.map((_, t) => Float32Array.of(0.5 + t, nan, 2.25 + t * 0.5, 0));
  const dirs = times.map((_, t) => Float32Array.of(10 + t, nan, 270, 359));
  const data: S111Data = {
    issued: Date.UTC(2026, 0, 1),
    layout: 'stations',
    instances: [
      {
        datasetId: 'utcef:st',
        dataDynamicity: S100Dynamicity.AstronomicalPrediction,
        times,
        stations: { longitude: lon.slice(), latitude: lat.slice(), ids: ['a', 'b', 'c', 'd'] },
      },
    ],
    values: [{ speeds: speeds.map((a) => a.slice()), directions: dirs.map((a) => a.slice()) }],
  };
  const bytes = await writeS111File(data);
  const { openS111 } = await readerOf('s111');
  const ds = await openS111(bytes);
  try {
    const s = ds.series[0];
    assert.equal(s.geometry.kind, 'points');
    assert.deepEqual(s.times, times.map(iso));
    assert.deepEqual(Array.from(s.geometry.longitude), Array.from(lon));
    assert.deepEqual(Array.from(s.geometry.latitude), Array.from(lat));
    for (let t = 0; t < times.length; t++) assertValues(s.read(t), speeds[t], dirs[t], `stations step ${t}`);
  } finally {
    ds.close();
  }
});

test('S-104 grid round trip with verticalDatum', { skip }, async () => {
  const times = [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 1, 1), Date.UTC(2026, 0, 1, 2)];
  const heights = times.map((_, t) => Float32Array.from({ length: 6 }, (_, i) => (i === 3 ? nan : -1.2345 + 0.5 * i + t * 0.4)));
  const data: S104Data = {
    issued: Date.UTC(2026, 0, 1),
    verticalDatum: 23,
    instances: [
      {
        datasetId: 'grib:wl',
        dataDynamicity: S100Dynamicity.HydrodynamicForecast,
        times,
        grid: { origin: [-1, 50], spacing: [0.5, 0.5], columns: 3, rows: 2 },
      },
    ],
    values: [{ heights: heights.map((a) => a.slice()) }],
  };
  const bytes = await writeS104File(data);
  const { openS104 } = await readerOf('s104');
  const ds = await openS104(bytes);
  try {
    assert.equal(ds.verticalDatum, 23);
    const s = ds.series[0];
    assert.deepEqual(s.times, times.map(iso));
    assert.deepEqual(s.geometry.origin, [-1, 50]);
    assert.equal(s.geometry.columns, 3);
    for (let t = 0; t < times.length; t++) {
      const r = s.read(t).height as Float32Array;
      for (let i = 0; i < 6; i++) {
        if (Number.isNaN(heights[t][i])) assert.ok(Number.isNaN(r[i]));
        else assert.ok(Math.abs(r[i] - heights[t][i]) <= 0.005 + 1e-6, `h ${t}/${i}: ${r[i]} vs ${heights[t][i]}`);
      }
    }
  } finally {
    ds.close();
  }
});

test('value buffers are transferred to the worker, not copied', { skip }, async () => {
  const data = gridData();
  const sample = data.values[0].speeds[0];
  const lonBuf = Float64Array.of(1, 2);
  assert.equal(sample.length, 12);
  const p = writeS111File(data);
  await p;
  for (const v of data.values) for (const a of [...v.speeds, ...v.directions]) assert.equal(a.length, 0, 'input array detached');
  assert.equal(sample.buffer.byteLength, 0);
  assert.equal(lonBuf.length, 2); // control: an unrelated array is untouched
});

test('an error in the writer rejects that job only', { skip }, async () => {
  const bad = gridData();
  bad.values[0].speeds[1] = new Float32Array(3); // wrong node count
  await assert.rejects(writeS111File(bad), /does not have 12 nodes/);
  const bytes = await writeS111File(gridData());
  assert.ok(bytes.length > 1000);
});

test('unavailable: failing probe gives S100UnavailableError, then recovery', async () => {
  await hooks.reset();
  hooks.configure({ probe: () => ({ ok: false, reason: 'no writer here' }) });
  assert.deepEqual(await s100WriterAvailable(), { ok: false, reason: 'no writer here' });
  await assert.rejects(
    writeS111File(gridData()),
    (e: unknown) => e instanceof S100UnavailableError && /no writer here/.test((e as Error).message),
  );
  await assert.rejects(
    writeS104File({ issued: 0, verticalDatum: 3, instances: [], values: [] }),
    (e: unknown) => e instanceof S100UnavailableError,
  );
  assert.equal(hooks.stats().workerAlive, false, 'no worker is started to refuse');
  await hooks.reset();
  assert.equal((await s100WriterAvailable()).ok, avail.ok);
});

test('unavailable: the worker cannot load the package -> S100UnavailableError, verdict cached', async () => {
  await hooks.reset();
  hooks.configure({ probe: () => ({ ok: true }), failWorkerLoad: true });
  await assert.rejects(
    writeS111File(gridData()),
    (e: unknown) => e instanceof S100UnavailableError && /cannot load/.test((e as Error).message),
  );
  const v = await s100WriterAvailable();
  assert.equal(v.ok, false);
  await assert.rejects(writeS111File(gridData()), S100UnavailableError);
  await hooks.reset();
  assert.equal((await s100WriterAvailable()).ok, avail.ok);
});

test('unavailable on old Node reports the version', async () => {
  // Same message shape the default probe gives, produced by a stand-in probe.
  hooks.configure({ probe: () => ({ ok: false, reason: 'S-100 output needs Node 22.18 or newer (running 18.20.0)' }) });
  await assert.rejects(writeS104File({ issued: 0, verticalDatum: 3, instances: [], values: [] }), /22\.18/);
  await hooks.reset();
});

test('idle termination: the worker exits after the idle time and a later call starts a new one', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ idleMs: 150 });
  const before = hooks.stats().workersStarted;
  await writeS111File(gridData());
  assert.equal(hooks.stats().workerAlive, true);
  const firstThread = hooks.workerThreadId();
  const deadline = Date.now() + 5000;
  while (hooks.stats().workerAlive && Date.now() < deadline) await sleep(25);
  assert.equal(hooks.stats().workerAlive, false, 'worker terminated when idle');
  const bytes = await writeS111File(gridData());
  assert.ok(bytes.length > 1000);
  assert.equal(hooks.stats().workersStarted, before + 2);
  assert.notEqual(hooks.workerThreadId(), firstThread);
  await hooks.reset();
});

test('a worker crash rejects the running job; the next call starts a fresh worker', { skip }, async () => {
  await hooks.reset();
  await writeS111File(gridData()); // warm: worker exists
  const started = hooks.stats().workersStarted;
  const doomed = writeS111File(gridData());
  const second = writeS111File(gridData()); // queued behind it
  await sleep(0);
  await hooks.killWorker();
  await assert.rejects(doomed, /exited unexpectedly|terminated/);
  assert.ok((await second).length > 1000, 'the queued job runs on a fresh worker');
  assert.equal(hooks.stats().workersStarted, started + 1);
  await hooks.reset();
});

test('three concurrent calls complete in order on one worker', { skip }, async () => {
  await hooks.reset();
  const before = hooks.stats().workersStarted;
  const done: number[] = [];
  const mk = (n: number): S111Data => {
    const d = gridData();
    // distinguish the jobs by the number of steps of instance 1
    d.instances.length = 1;
    d.values.length = 1;
    d.instances[0].times = d.instances[0].times.slice(0, n);
    d.values[0].speeds = d.values[0].speeds.slice(0, n);
    d.values[0].directions = d.values[0].directions.slice(0, n);
    return d;
  };
  const jobs = [1, 2, 3].map((n) => writeS111File(mk(n)).then((b) => (done.push(n), b)));
  const results = await Promise.all(jobs);
  assert.deepEqual(done, [1, 2, 3]);
  assert.equal(hooks.stats().workersStarted, before + 1);
  const { openS111 } = await readerOf('s111');
  for (let i = 0; i < 3; i++) {
    const ds = await openS111(results[i]);
    assert.equal(ds.series[0].times.length, i + 1);
    ds.close();
  }
  await hooks.reset();
});

test('no cost: importing dist/index.js loads neither s100Writer nor @dirkwa/s-100', (t) => {
  const index = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  // module.registerHooks (Node >= 22.15) runs in-thread and sees every resolved specifier.
  const probe = `
    const { registerHooks } = await import('node:module');
    if (typeof registerHooks !== 'function') { console.log('NOHOOKS'); process.exit(0); }
    const seen = [];
    registerHooks({ resolve(s, c, next) { const r = next(s, c); seen.push(r.url); return r; } });
    await import(${JSON.stringify(new URL('file:///' + index.replace(/\\/g, '/').replace(/^\//, '')).href)});
    console.log(JSON.stringify(seen));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' }).trim();
  if (out === 'NOHOOKS') return t.skip('module.registerHooks not available');
  const seen = JSON.parse(out.split('\n').pop() as string) as string[];
  assert.ok(seen.length > 10, 'the probe saw the module graph');
  assert.ok(!seen.some((u) => /s100Writer/.test(u)), 's100Writer not loaded');
  assert.ok(!seen.some((u) => /@dirkwa|h5wasm|wasmoon|xslt-processor/.test(u)), 'no writer package loaded');
});
