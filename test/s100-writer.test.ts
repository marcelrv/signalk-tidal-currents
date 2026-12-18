// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, truncateSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Writable } from 'node:stream';
import { after, test as nodeTest, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { CHUNK_BYTES, DIR_PREFIX, IN_FILE, OUT_FILE } from '../dist/s100WriterProtocol.js';
import { S100Dynamicity, S100_MAX_STEPS, type S104Data, type S111Data } from '../dist/s100Types.js';
import {
  pipeS100Stream,
  s100WriterAvailable,
  VERDICT_RETRY_MS,
  S100UnavailableError,
  s100WriterTestHooks as hooks,
  writeS104Shared,
  writeS104Stream,
  writeS111Shared,
  writeS111Stream,
  writeS104File,
  writeS111File,
} from '../dist/s100Writer.js';

const avail = await s100WriterAvailable();
const skip = avail.ok ? false : `writer unavailable: ${avail.reason}`;

// The package is optional and untyped here (loaded by variable specifier, like the child does).
const readerOf = async (name: string): Promise<any> => import(`@dirkwa/s-100/${name}`);

/**
 * Every test here gets a timeout: a job that never settles while its child holds the event loop would otherwise run
 * into the CI job's 15-minute limit, which leaves no log at all.
 */
const TEST_TIMEOUT_MS = 30_000;
type TestBody = (t: TestContext) => void | Promise<void>;
function test(name: string, a: { skip?: string | boolean; todo?: string | boolean } | TestBody, b?: TestBody): void {
  const [opts, fn] = typeof a === 'function' ? [{}, a] : [a, b as TestBody];
  void nodeTest(name, { timeout: TEST_TIMEOUT_MS, ...opts }, fn);
}

// The file must exit once its tests are done. If something still holds the event loop (a child, its IPC channel, a
// timer), fail with what it is instead of hanging. The timer is unref'd, so it never fires when the process exits.
// Registered BEFORE the reset hook: a failing hook skips the later ones, and a failing reset is exactly this case.
after(() => {
  setTimeout(() => {
    console.error(
      `s100-writer.test: still running 15 s after the last test; active: ${process.getActiveResourcesInfo().join(', ')}; ` +
        `writer: ${JSON.stringify(hooks.stats())}`,
    );
    process.exit(1);
  }, 15_000).unref();
});
after(() => hooks.reset(), { timeout: 10_000 });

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

test('real writer: precision null keeps full float32, an undefined field keeps its default, depth from the data', { skip }, async () => {
  await hooks.reset();
  const mk = (): S111Data => {
    const d = gridData();
    d.instances.length = 1;
    d.values.length = 1;
    d.values[0].speeds = d.values[0].speeds.map((a) => a.map((v) => (Number.isNaN(v) ? v : v + 0.00123)));
    return d;
  };
  const { openS111 } = await readerOf('s111');
  const { openH5 } = await readerOf('hdf5');
  const speedAt = async (bytes: Uint8Array): Promise<number> => {
    const ds = await openS111(bytes);
    try {
      return ds.series[0].read(0).speed[0] as number;
    } finally {
      ds.close();
    }
  };
  const exact = mk().values[0].speeds[0][0];
  assert.equal(await speedAt(await writeS111File(mk(), { precision: null })), exact);
  const rounded = await speedAt(await writeS111File(mk(), { precision: { speed: undefined, direction: 1 } }));
  assert.ok(Math.abs(rounded * 100 - Math.round(rounded * 100)) < 1e-3, `rounded to 0.01 kn: ${rounded}`);

  const layer = mk();
  layer.depth = { kind: 'layerAverage', thickness: 10 };
  const h5 = await openH5(await writeS111File(layer));
  try {
    const attrs = h5.file.get('/').attrs;
    assert.equal(Number(attrs.depthTypeIndex.value), 2);
    assert.equal(Number(attrs.surfaceCurrentDepth.value), 10);
  } finally {
    h5.close();
  }
});

// --- Lifecycle, with a fake writer in the child: runs on any Node, with or without the package. ---

/** A tiny grid answer with `n` time steps (the stub writer reports the counts; 7 hangs, 8 crashes the child). */
function tiny(n: number): S111Data {
  const times = Array.from({ length: n }, (_, i) => Date.UTC(2026, 0, 1, 0, i));
  const arr = (): Float32Array[] => times.map(() => Float32Array.of(1, 2));
  return {
    issued: 0,
    layout: 'grid',
    instances: [
      {
        datasetId: 't',
        dataDynamicity: S100Dynamicity.AstronomicalPrediction,
        times,
        grid: { origin: [0, 0], spacing: [1, 1], columns: 2, rows: 1 },
      },
    ],
    values: [{ speeds: arr(), directions: arr() }],
  };
}
const stubTimes = (bytes: Uint8Array): number[] => (JSON.parse(new TextDecoder().decode(bytes)) as { times: number[] }).times;
const tmp = mkdtempSync(join(tmpdir(), 's100-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const useStub = async (extra: Parameters<typeof hooks.configure>[0] = {}): Promise<void> => {
  await hooks.reset();
  hooks.configure({ probe: () => ({ ok: true }), stub: true, tmpBase: tmp, ...extra });
};
/** No job directory is left behind (removal is asynchronous, so wait for it). */
const tmpEmpty = async (what: string): Promise<void> => {
  await waitFor(() => readdirSync(tmp).length === 0, `the temp directory to be empty after ${what}`);
};
const waitFor = async (cond: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await sleep(10);
  }
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('the caller keeps its arrays: the input is unchanged (copied, not transferred)', async () => {
  await useStub();
  const data = gridData();
  const before = structuredClone(data);
  const lon = Float64Array.of(1, 2);
  const st: S111Data = {
    issued: 0,
    layout: 'stations',
    instances: [
      {
        datasetId: 's',
        dataDynamicity: 2,
        times: [0],
        stations: { longitude: lon, latitude: Float64Array.of(3, 4), ids: [] },
      },
    ],
    values: [{ speeds: [Float32Array.of(1, 2)], directions: [Float32Array.of(3, 4)] }],
  };
  await writeS111File(data);
  await writeS111File(st);
  assert.deepEqual(data, before);
  assert.deepEqual(Array.from(lon), [1, 2]);
  await hooks.reset();
});

test('an input error rejects that job only; the child survives', async () => {
  await useStub();
  const bad = tiny(2);
  bad.values[0].speeds[1] = new Float32Array(3); // wrong node count
  assert.deepEqual(stubTimes(await writeS111File(tiny(2))), [2]);
  const pid = hooks.childPid();
  await assert.rejects(writeS111File(bad), /does not have 2 nodes/);
  assert.equal(hooks.childPid(), pid, 'same child after an input error');
  assert.deepEqual(stubTimes(await writeS111File(tiny(3))), [3]);
  assert.equal(hooks.stats().childrenStarted, 1);
  await hooks.reset();
});

test('three concurrent calls complete in order on one child', async () => {
  await useStub();
  // The order is the child's: a call settles when the child has finished its file, strictly in call order. Reading
  // the files back afterwards is not ordered (job 2 runs while job 1 is read), so record when each stream opens,
  // not when its bytes have been read: the latter raced on macOS CI ([2, 1, 3]).
  const opened: number[] = [];
  const streams = [1, 2, 3].map((n) => writeS111Stream(tiny(n)).then((s) => (opened.push(n), s)));
  const times: number[] = [];
  for (const s of await Promise.all(streams)) {
    const parts: Uint8Array[] = [];
    for await (const c of s) parts.push(Uint8Array.prototype.slice.call(c)); // the chunk buffer is reused: copy (Buffer#slice is a view)
    times.push(stubTimes(Buffer.concat(parts))[0]);
  }
  assert.deepEqual(opened, [1, 2, 3]);
  assert.deepEqual(times, [1, 2, 3]);
  assert.equal(hooks.stats().childrenStarted, 1);
  await hooks.reset();
});

test('idle: the child is killed after the idle time and a later call starts a new one', async () => {
  await useStub({ idleMs: 100 });
  await writeS111File(tiny(1));
  const pid = hooks.childPid() as number;
  assert.ok(alive(pid));
  await waitFor(() => !hooks.stats().childAlive, 'idle kill');
  await waitFor(() => !alive(pid), 'the child process to be gone');
  assert.deepEqual(stubTimes(await writeS111File(tiny(2))), [2]);
  assert.equal(hooks.stats().childrenStarted, 2);
  assert.notEqual(hooks.childPid(), pid);
  await hooks.reset();
});

test('a crash rejects the running job; the queued job runs on a fresh child', async () => {
  await useStub();
  await writeS111File(tiny(1));
  const pid = hooks.childPid();
  const doomed = writeS111File(tiny(7)); // the stub never answers a 7-step file
  const queued = writeS111File(tiny(2));
  await waitFor(() => hooks.stats().running, 'the job to be dispatched');
  assert.equal(hooks.stats().queued, 1);
  assert.ok(hooks.crashChild());
  await assert.rejects(doomed, /exited unexpectedly/);
  assert.deepEqual(stubTimes(await queued), [2]);
  assert.notEqual(hooks.childPid(), pid);
  assert.equal(hooks.stats().childrenStarted, 2);
  await hooks.reset();
});

test('the child dying by itself mid-job (process.exit) rejects that job and the next call recovers', async () => {
  await useStub();
  await assert.rejects(writeS111File(tiny(8)), /exited unexpectedly \(code 3\)/);
  assert.deepEqual(stubTimes(await writeS111File(tiny(2))), [2]);
  await hooks.reset();
});

test('a send failure rejects only that job, replaces the child, removes its files and releases the queue', async () => {
  await useStub({ idleMs: 100 });
  const bad = tiny(2);
  bad.instances[0].times[0] = (() => 1) as unknown as number; // a function cannot be structured-cloned
  await assert.rejects(writeS111File(bad));
  assert.equal(hooks.stats().running, false);
  await tmpEmpty('a send failure');
  assert.deepEqual(stubTimes(await writeS111File(tiny(4))), [4]);
  // idle was re-armed: the child still goes away afterwards
  await waitFor(() => !hooks.stats().childAlive, 'idle kill after a send failure');
  await tmpEmpty('success');
  await hooks.reset();
});

test('stream: chunks of at most 64 KB, the right size and bytes, and a standalone buffer from the file wrapper', async () => {
  await useStub();
  const stream = await writeS111Stream(tiny(9));
  assert.equal(stream.size, 300_000);
  let total = 0;
  let n = 0;
  for await (const c of stream) {
    assert.ok(c.length <= CHUNK_BYTES && c.length > 0);
    for (let i = 0; i < c.length; i += 997) assert.equal(c[i], (total + i) % 251);
    total += c.length;
    n++;
  }
  assert.equal(total, 300_000);
  assert.ok(n >= Math.ceil(300_000 / CHUNK_BYTES), `${n} chunks`);
  const file = await writeS111File(tiny(9));
  assert.equal(file.byteOffset, 0);
  assert.equal(file.buffer.byteLength, file.length);
  assert.equal(file.length, 300_000);
  await tmpEmpty('a fully read stream and a file');
  await hooks.reset();
});

test('a job crosses as a small IPC header; the arrays go through the input file', async () => {
  await useStub();
  hooks.configure({ stub: true, trackMessageSizes: true });
  const nodes = 40_000;
  const data: S111Data = {
    issued: 0,
    layout: 'stations',
    instances: [
      {
        datasetId: 'big',
        dataDynamicity: 2,
        times: [0, 1000, 2000],
        stations: { longitude: new Float64Array(nodes), latitude: new Float64Array(nodes), ids: [] },
      },
    ],
    values: [{ speeds: [0, 1, 2].map(() => new Float32Array(nodes)), directions: [0, 1, 2].map(() => new Float32Array(nodes)) }],
  };
  // views on one shared buffer, as the samplers allocate them
  const shared = new Float32Array(nodes * 3);
  data.values[0].speeds = [0, 1, 2].map((i) => shared.subarray(i * nodes, (i + 1) * nodes));
  assert.deepEqual(stubTimes(await writeS111File(data)), [3]);
  const max = hooks.stats().maxMessageBytes;
  // 2 station arrays (8 B) + 2 quantities x 3 steps (4 B) per node were written to the input file, not sent over IPC
  assert.equal(hooks.stats().bytesWritten, nodes * (2 * 8 + 2 * 3 * 4));
  assert.ok(max > 0 && max < 128 * 1024, `largest message ${max} bytes`);
  await hooks.reset();
});

test('pull-based: an idle consumer reads nothing; one reused buffer serves every chunk', async () => {
  await useStub({ stallMs: 30_000 });
  const stream = await writeS111Stream(tiny(10)); // 10 MB
  assert.equal(stream.size, 10_000_000);
  await sleep(200);
  assert.equal(hooks.stats().bytesRead, 0, 'nothing is read before the consumer asks');
  let total = 0;
  let buffer: ArrayBufferLike | undefined;
  for await (const c of stream) {
    buffer ??= c.buffer;
    assert.equal(c.buffer, buffer, 'the chunk buffer is reused');
    total += c.length;
  }
  assert.equal(total, 10_000_000);
  assert.equal(hooks.stats().bytesRead, 10_000_000);
  await tmpEmpty('a fully read stream');
  await hooks.reset();
});

test('a consumer that breaks off deletes the files and leaves the child alone', async () => {
  await useStub();
  const stream = await writeS111Stream(tiny(10));
  for await (const c of stream) {
    assert.ok(c.length > 0);
    break;
  }
  await tmpEmpty('a break-off');
  assert.deepEqual(stubTimes(await writeS111File(tiny(2))), [2]);
  assert.equal(hooks.stats().childrenStarted, 1);
  await hooks.reset();
});

test('pipeS100Stream: a slow writable receives every byte exactly, despite the reused chunk buffer', async () => {
  await useStub();
  const got: Buffer[] = [];
  const slow = new Writable({
    write(chunk: Buffer, _enc, cb) {
      const copy = Buffer.from(chunk); // the chunk is only valid during the write
      setTimeout(() => {
        got.push(copy);
        cb();
      }, 2);
    },
  });
  await pipeS100Stream(await writeS111Stream(tiny(9)), slow);
  const all = Buffer.concat(got);
  assert.equal(all.length, 300_000);
  for (let i = 0; i < all.length; i += 13) assert.equal(all[i], i % 251);
  await tmpEmpty('a piped stream');
  await hooks.reset();
});

test('pipeS100Stream: a destination that fails destroys the stream and rejects', async () => {
  await useStub();
  let n = 0;
  const bad = new Writable({
    write(_c, _e, cb) {
      cb(++n === 2 ? new Error('socket gone') : null);
    },
  });
  bad.on('error', () => undefined);
  await assert.rejects(pipeS100Stream(await writeS111Stream(tiny(10)), bad), /socket gone/);
  assert.equal(n, 2);
  await tmpEmpty('a failed destination');
  await hooks.reset();
});

test('destroy() while the first read is opening the file closes the handle that opens afterwards', async () => {
  await useStub();
  const stream = await writeS111Stream(tiny(9));
  const pending = stream[Symbol.asyncIterator]().next(); // starts open()
  stream.destroy();
  assert.deepEqual(await pending, { done: true, value: undefined });
  await tmpEmpty('a destroy during open');
  if (existsSync('/proc/self/fd')) {
    const open = (): string[] =>
      readdirSync('/proc/self/fd').flatMap((f) => {
        try {
          return [readlinkSync(join('/proc/self/fd', f))];
        } catch {
          return [];
        }
      });
    await waitFor(() => !open().some((l) => l.includes(DIR_PREFIX)), 'the file handle to be closed');
  }
  await hooks.reset();
});

test('an instance with more than S100_MAX_STEPS times is an input error and starts no child', async () => {
  await useStub();
  const d = tiny(2);
  d.instances[0].times = new Array<number>(S100_MAX_STEPS + 1).fill(0);
  await assert.rejects(writeS111File(d), /at most/);
  assert.equal(hooks.stats().childrenStarted, 0);
  await hooks.reset();
});

test('real writer: precision null keeps 1.2345 kn, 123.456 deg and 0.1234 m unrounded (S-111 and S-104)', { skip }, async () => {
  await hooks.reset();
  const times = [Date.UTC(2026, 0, 1)];
  const inst = {
    datasetId: 'p',
    dataDynamicity: S100Dynamicity.HydrodynamicForecast,
    times,
    grid: { origin: [0, 50] as [number, number], spacing: [1, 1] as [number, number], columns: 1, rows: 1 },
  };
  const f = (x: number): Float32Array[] => [Float32Array.of(x)];
  const s111 = (): S111Data => ({ issued: 0, layout: 'grid', instances: [inst], values: [{ speeds: f(1.2345), directions: f(123.456) }] });
  const { openS111 } = await readerOf('s111');
  const { openS104 } = await readerOf('s104');
  const ds = await openS111(await writeS111File(s111(), { precision: null }));
  try {
    const r = ds.series[0].read(0);
    assert.equal(r.speed[0], Math.fround(1.2345));
    assert.equal(r.direction[0], Math.fround(123.456));
  } finally {
    ds.close();
  }
  const d2 = await openS111(await writeS111File(s111()));
  try {
    assert.ok(Math.abs(d2.series[0].read(0).speed[0] - 1.23) < 1e-4, 'default precision rounds to 0.01 kn');
  } finally {
    d2.close();
  }
  const s104: S104Data = { issued: 0, verticalDatum: 12, instances: [inst], values: [{ heights: f(0.1234) }] };
  const d3 = await openS104(await writeS104File(s104, { precision: null }));
  try {
    assert.equal(d3.series[0].read(0).height[0], Math.fround(0.1234));
  } finally {
    d3.close();
  }
  const d4 = await openS104(await writeS104File(s104));
  try {
    assert.ok(Math.abs(d4.series[0].read(0).height[0] - 0.12) < 1e-4, 'default precision rounds to 0.01 m');
  } finally {
    d4.close();
  }
});

test('a consumer that stops reading is cut off after the stall time, the files go, the queue is not held', async () => {
  await useStub({ stallMs: 100 });
  const stream = await writeS111Stream(tiny(10));
  const queued = writeS111File(tiny(3));
  await sleep(400);
  await assert.rejects(stream[Symbol.asyncIterator]().next(), /stalled/);
  assert.deepEqual(stubTimes(await queued), [3]);
  await tmpEmpty('a stall');
  await hooks.reset();
});

test('a result file shorter than announced fails the read instead of waiting', async () => {
  await useStub();
  const stream = await writeS111Stream(tiny(9));
  const dir = readdirSync(tmp)[0];
  truncateSync(join(tmp, dir, OUT_FILE), 100_000);
  await assert.rejects(async () => {
    for await (const c of stream) assert.ok(c.length > 0);
  }, /shorter than announced/);
  await tmpEmpty('a truncated result');
  await hooks.reset();
});

test('an AbortSignal: dropped when queued, cancels a running job, ends an open stream, and a signal aborted at once is not lost', async () => {
  await useStub();
  // a job that never finishes holds the queue
  const blocker = writeS111Stream(tiny(7));
  blocker.catch(() => undefined);
  await waitFor(() => hooks.stats().running, 'the blocker to run');
  const ac = new AbortController();
  const abortable = writeS111Stream(tiny(2), { signal: ac.signal });
  const queued = writeS111File(tiny(3));
  await waitFor(() => hooks.stats().queued === 2, 'two queued jobs');
  ac.abort();
  await assert.rejects(abortable, { name: 'AbortError' });
  assert.equal(hooks.stats().queued, 1);
  // aborting the running job kills the child; the queued job proceeds on a fresh one
  const running = new AbortController();
  const runningJob = writeS111Stream(tiny(7), { signal: running.signal });
  runningJob.catch(() => undefined);
  hooks.crashChild(); // the blocker dies; `runningJob` is queued behind `queued`
  await assert.rejects(blocker, /exited unexpectedly/);
  assert.deepEqual(stubTimes(await queued), [3]);
  await waitFor(() => hooks.stats().running, 'the second blocker to run');
  running.abort();
  await assert.rejects(runningJob, { name: 'AbortError' });
  // aborting a stream that is being read ends it with an AbortError
  const live = new AbortController();
  const s = await writeS111Stream(tiny(10), { signal: live.signal });
  const it = s[Symbol.asyncIterator]();
  await it.next();
  live.abort();
  await assert.rejects(it.next(), { name: 'AbortError' });
  await tmpEmpty('aborts');
  await hooks.reset();
});

test('a signal aborted in the same tick as the call (while availability is awaited) rejects and starts no child', async () => {
  await useStub();
  const ac = new AbortController();
  const p = writeS111Stream(tiny(2), { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  assert.equal(hooks.stats().childrenStarted, 0);
  assert.equal(hooks.stats().queued, 0);
  await tmpEmpty('an early abort');
  await hooks.reset();
});

test('temp files: gone after a crash and after an error; stale directories of dead processes are removed at child start', async () => {
  await useStub();
  const doomed = writeS111Stream(tiny(7));
  doomed.catch(() => undefined);
  await waitFor(() => hooks.stats().running, 'the job to run');
  await waitFor(() => readdirSync(tmp).length === 1, 'the running job to have its directory');
  hooks.crashChild();
  await assert.rejects(doomed);
  await tmpEmpty('a crash');
  await hooks.reset();
  await useStub({ failLoad: true });
  await assert.rejects(writeS111File(tiny(2)), S100UnavailableError);
  await tmpEmpty('an error');
  // stale: an old directory goes, a recent one stays
  await useStub();
  const old = join(tmp, `${DIR_PREFIX}old`);
  const fresh = join(tmp, `${DIR_PREFIX}fresh`);
  mkdirSync(old);
  mkdirSync(fresh);
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
  utimesSync(old, twoHoursAgo, twoHoursAgo);
  await writeS111File(tiny(2));
  await waitFor(() => !readdirSync(tmp).includes(`${DIR_PREFIX}old`), 'the stale directory to go');
  assert.ok(readdirSync(tmp).includes(`${DIR_PREFIX}fresh`));
  rmSync(fresh, { recursive: true });
  await hooks.reset();
});

test('unavailable: every queued job fails at once, without a child per job', async () => {
  await useStub({ failLoad: true });
  const results = await Promise.allSettled([
    writeS111File(tiny(2)),
    writeS111File(tiny(3)),
    writeS104File({ issued: 0, verticalDatum: 3, instances: [], values: [] }),
  ]);
  for (const r of results) {
    assert.equal(r.status, 'rejected');
    assert.ok((r as PromiseRejectedResult).reason instanceof S100UnavailableError);
  }
  assert.equal(hooks.stats().childrenStarted, 1);
  await hooks.reset();
});

test('the child leaves quietly when the parent dies mid-job (no stack trace)', async () => {
  const script = `
    import { writeS111Stream, s100WriterTestHooks as h } from ${JSON.stringify(new URL('../dist/s100Writer.js', import.meta.url).href)};
    h.configure({ probe: () => ({ ok: true }), stub: true, tmpBase: ${JSON.stringify(tmp)} });
    const times = Array.from({ length: 7 }, (_, i) => i); // the stub never finishes this one
    const a = () => times.map(() => Float32Array.of(1, 2));
    writeS111Stream({ issued: 0, layout: 'grid', instances: [{ datasetId: 'x', dataDynamicity: 2, times, grid: { origin: [0, 0], spacing: [1, 1], columns: 2, rows: 1 } }], values: [{ speeds: a(), directions: a() }] }).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    console.log(h.childPid());
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.stderr, '', 'nothing on stderr');
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 0);
  await waitFor(() => !alive(pid), 'the orphan to exit');
  for (const d of readdirSync(tmp)) rmSync(join(tmp, d), { recursive: true, force: true }); // the dead parent could not clean up
});

test('unavailable: failing probe gives S100UnavailableError and starts no child', async () => {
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
  await assert.rejects(writeS104Stream({ issued: 0, verticalDatum: 3, instances: [], values: [] }), S100UnavailableError);
  assert.equal(hooks.stats().childrenStarted, 0);
  await hooks.reset();
});

test('unavailable: the child cannot load the package -> 501 path, then retried after 5 minutes', async () => {
  let clock = 1_000;
  await useStub({ failLoad: true, now: () => clock });
  await assert.rejects(
    writeS111File(tiny(2)),
    (e: unknown) => e instanceof S100UnavailableError && /cannot load|injected/.test((e as Error).message),
  );
  assert.equal((await s100WriterAvailable()).ok, false);
  const pid = hooks.childPid();
  assert.equal(pid, undefined, 'the child that failed to load was killed');
  await assert.rejects(writeS111File(tiny(2)), S100UnavailableError);
  assert.equal(hooks.stats().childrenStarted, 1, 'the cached verdict avoids a second start');
  clock += VERDICT_RETRY_MS + 1;
  assert.equal((await s100WriterAvailable()).ok, true, 'a temporary verdict expires (the probe says ok again)');
  await hooks.reset();
});

test('unavailable: Node too old is judged by the real version check and never expires', async () => {
  let clock = 0;
  await hooks.reset();
  hooks.configure({ nodeVersion: '18.20.4', now: () => clock });
  const a = await s100WriterAvailable();
  assert.equal(a.ok, false);
  assert.match((a as { reason: string }).reason, /Node 22\.18 or newer \(running 18\.20\.4\)/);
  await assert.rejects(writeS104File({ issued: 0, verticalDatum: 3, instances: [], values: [] }), S100UnavailableError);
  clock += 10 * VERDICT_RETRY_MS;
  assert.equal((await s100WriterAvailable()).ok, false, 'permanent');
  hooks.configure({ nodeVersion: '22.17.9' });
  assert.equal((await s100WriterAvailable()).ok, false);
  hooks.configure({ nodeVersion: '22.18.0', probe: () => ({ ok: true }) });
  assert.equal((await s100WriterAvailable()).ok, true);
  await hooks.reset();
});

test('the idle writer holds the event loop open for nobody: a script that writes and returns exits on its own', async () => {
  const script = `
    import { writeS111File, s100WriterTestHooks as h } from ${JSON.stringify(new URL('../dist/s100Writer.js', import.meta.url).href)};
    h.configure({ probe: () => ({ ok: true }), stub: true });
    const times = [0];
    const a = () => [Float32Array.of(1, 2)];
    await writeS111File({ issued: 0, layout: 'grid', instances: [{ datasetId: 'x', dataDynamicity: 2, times, grid: { origin: [0, 0], spacing: [1, 1], columns: 2, rows: 1 } }], values: [{ speeds: a(), directions: a() }] });
    // No reset(): it would ref and kill the child and hide an idle child that keeps the process alive.
    console.log('written');
  `;
  const t = Date.now();
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 });
  assert.match(out, /written/);
  assert.ok(Date.now() - t < 15_000, 'did not wait for the 60 s idle timer');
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
  assert.ok(
    !seen.some((u) => /gribwaterlevel|waterLevelStore|s100Coverage/.test(u)),
    'water-level loader and coverage not loaded at startup',
  );
  assert.ok(!seen.some((u) => /@dirkwa|h5wasm|wasmoon|xslt-processor/.test(u)), 'no writer package loaded');
});

test('pipeS100Stream: a destination destroyed while a write is pending (no callback ever) rejects instead of hanging', async () => {
  await useStub();
  let scheduled = false;
  const stuck = new Writable({
    write() {
      // Destroy from inside the first write, so the pending-write path is always the one exercised (never a destination
      // destroyed before the pipe attaches); the callback is never called.
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => stuck.destroy());
      }
    },
  });
  stuck.on('error', () => undefined);
  await assert.rejects(pipeS100Stream(await writeS111Stream(tiny(11)), stuck), /closed early/);
  await tmpEmpty('a stuck destination');
  await hooks.reset();
});

test('pipeS100Stream: no listeners are left on the destination after a clean pipe', async () => {
  await useStub();
  const sink = new Writable({
    write(_c, _e, cb) {
      cb();
    },
  });
  await pipeS100Stream(await writeS111Stream(tiny(12)), sink);
  assert.equal(sink.listenerCount('error'), 0);
  assert.equal(sink.listenerCount('close'), 0);
  await tmpEmpty('a clean pipe');
  await hooks.reset();
});

test('a stream destroyed while its file is still opening is cleaned up once the open has settled', async () => {
  await useStub();
  const stream = await writeS111Stream(tiny(13));
  const it = stream[Symbol.asyncIterator]();
  const first = it.next(); // starts the open
  stream.destroy(); // before the open lands
  await first.catch(() => undefined);
  await tmpEmpty('a destroy during open');
  await hooks.reset();
});

test('pipeS100Stream: a destination that stays open but never calls back is released when the source stalls', async () => {
  await useStub({ stallMs: 100 });
  const hung = new Writable({
    write() {
      /* never calls back, never closes, never errors */
    },
  });
  const stream = await writeS111Stream(tiny(9)); // several chunks: the stall timer only runs while chunks remain
  // The writer's stall timer is unref'd: hold a ref'd timer so the event loop stays alive while we wait (Node 22 would
  // otherwise cancel the test as "event loop already resolved").
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
    await assert.rejects(pipeS100Stream(stream, hung), /stalled/);
    assert.equal(hung.listenerCount('error'), 0);
    assert.equal(hung.listenerCount('close'), 0);
    hung.destroy();
    await tmpEmpty('a hung destination');
  } finally {
    clearInterval(keepAlive);
  }
  await hooks.reset();
});

test('S-111: a subsurface S111Data.depth reaches the file as surfaceCurrentDepth with verticalDatum 3', { skip }, async () => {
  const data = gridData();
  data.depth = { kind: 'heightOrDepth', depth: 10, verticalDatum: 3 };
  const bytes = await writeS111File(data);
  const { openH5 } = await readerOf('hdf5');
  const h5 = await openH5(bytes);
  try {
    const attrs = h5.file.get('/').attrs as Record<string, { value: unknown }>;
    assert.equal(Number(attrs.surfaceCurrentDepth.value), 10);
    assert.equal(Number(attrs.verticalDatum.value), 3);
    assert.equal(Number(attrs.depthTypeIndex.value), 1);
  } finally {
    h5.close?.();
  }
});

// ---- shared file: independent readers of one finished file; byte identity ----

/** A grid whose file is several chunks long (pseudo-random values compress poorly). */
function bigGrid(): S111Data {
  const cols = 150;
  const rows = 150;
  const n = cols * rows;
  let seed = 12345;
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const times = [Date.UTC(2026, 0, 1, 0), Date.UTC(2026, 0, 1, 1)];
  const mk = (scale: number): Float32Array[] => times.map(() => Float32Array.from({ length: n }, () => rnd() * scale));
  return {
    issued: Date.UTC(2026, 0, 1, 0, 0, 0),
    layout: 'grid',
    instances: [
      {
        datasetId: 'big',
        dataDynamicity: S100Dynamicity.AstronomicalPrediction,
        times,
        grid: { origin: [0, 0], spacing: [0.01, 0.01], columns: cols, rows },
      },
    ],
    values: [{ speeds: mk(5), directions: mk(360) }],
  };
}

async function drain(r: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of r) parts.push(Buffer.from(c)); // the chunk buffer is reused: copy
  return Buffer.concat(parts);
}

test('shared file: two readers get identical bytes, equal to writeS111File', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ tmpBase: tmp });
  const data = bigGrid();
  const f = await writeS111Shared(data);
  assert.ok(f.size > CHUNK_BYTES * 2, `file is ${f.size} bytes`);
  const a = f.open();
  const b = f.open();
  const c = f.open();
  f.close();
  const whole = await (c as unknown as { readAll(): Promise<Uint8Array> }).readAll(); // the writeS111File path
  assert.equal(whole.length, f.size);
  const [x, y] = await Promise.all([drain(a), drain(b)]);
  assert.equal(x.length, f.size);
  assert.ok(x.equals(y));
  assert.ok(x.equals(Buffer.from(whole)));
  await tmpEmpty('two readers');
  await hooks.reset();
});

test('shared file: the directory lives until close() and the last reader ended', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ tmpBase: tmp });
  const f = await writeS111Shared(bigGrid());
  const a = f.open();
  const b = f.open();
  const x = await drain(a);
  // a premature discard would make a freshly opened reader fail
  assert.ok((await drain(f.open())).equals(x), 'a new reader after a finished one reads the whole file');
  f.close();
  f.close(); // idempotent
  assert.ok(f.closed);
  // b has not been read yet: it must still deliver the whole file
  const y = await drain(b);
  assert.equal(y.length, f.size);
  await tmpEmpty('the last reader');
  await hooks.reset();
});

test('shared file: the directory is deleted after close() once the only reader finished', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ tmpBase: tmp });
  const f = await writeS111Shared(bigGrid());
  const a = f.open();
  const x = await drain(a);
  assert.ok((await drain(f.open())).equals(x), 'the shared handle still holds the file after its reader finished');
  f.close();
  await tmpEmpty('close after the readers');
  await hooks.reset();
});

test('shared file: destroying one reader mid-stream leaves the other reading to the end', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ tmpBase: tmp });
  const f = await writeS111Shared(bigGrid());
  const a = f.open();
  const b = f.open();
  const c = f.open();
  f.close();
  const it = a[Symbol.asyncIterator]();
  const first = await it.next();
  assert.equal(first.done, false);
  a.destroy();
  const y = await drain(b);
  assert.equal(y.length, f.size);
  assert.ok(y.equals(await drain(c)), 'both survivors read the same bytes');
  await tmpEmpty('a destroyed reader and finished ones');
  await hooks.reset();
});

test('shared file: open() after close() throws', async () => {
  await useStub();
  const f = await writeS111Shared(tiny(2));
  assert.equal(f.closed, false);
  f.close();
  assert.equal(f.closed, true);
  assert.throws(() => f.open(), /closed/);
  f.close();
  await tmpEmpty('close without readers');
  await hooks.reset();
});

test('shared file: S-104 shared handle works too', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ tmpBase: tmp });
  const d: S104Data = {
    issued: 0,
    verticalDatum: 1,
    layout: 'grid',
    instances: [
      {
        datasetId: 'h',
        dataDynamicity: S100Dynamicity.AstronomicalPrediction,
        times: [Date.UTC(2026, 0, 1)],
        grid: { origin: [0, 0], spacing: [1, 1], columns: 2, rows: 1 },
      },
    ],
    values: [{ heights: [Float32Array.of(1, 2)] }],
  } as unknown as S104Data;
  const f = await writeS104Shared(d);
  const a = f.open();
  const b = f.open();
  f.close();
  assert.ok((await drain(a)).equals(await drain(b)));
  await tmpEmpty('S-104 shared');
  await hooks.reset();
});

test('shared file: a handle never closed nor read is closed by the stall guard', async () => {
  await useStub({ stallMs: 100 });
  const keepAlive = setInterval(() => undefined, 1_000); // the writer's timers are unref'd: keep the loop alive
  try {
    const f = await writeS111Shared(tiny(2));
    await tmpEmpty('an idle shared handle');
    assert.equal(f.closed, true);
    assert.throws(() => f.open(), /closed/);
  } finally {
    clearInterval(keepAlive);
  }
  await hooks.reset();
});

test('shared file: the stall guard leaves a handle alone while a reader keeps being read', { skip }, async () => {
  const stall = 1500;
  await hooks.reset();
  hooks.configure({ tmpBase: tmp, stallMs: stall });
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
    const f = await writeS111Shared(bigGrid());
    const r = f.open();
    const it = r[Symbol.asyncIterator]();
    // Pull a chunk every 300 ms (stall/5) for about 3 x stall (or until the file ends): each pull re-arms the reader's own
    // stall timer, and the guard must stay off the whole time because a reader is active.
    const until = Date.now() + 3 * stall;
    let done = false;
    while (!done && Date.now() < until) {
      done = Boolean((await it.next()).done);
      assert.equal(f.closed, false, 'guard closed the handle under an active reader');
      await sleep(300);
    }
    if (!done) {
      assert.doesNotThrow(() => f.open().destroy(), 'a new reader can still be opened');
      r.destroy();
    }
    f.close();
    await tmpEmpty('the guard test');
  } finally {
    clearInterval(keepAlive);
  }
  await hooks.reset();
});

test('shared file: a stalled reader is cut off and then the idle handle closes itself', async () => {
  await useStub({ stallMs: 200 });
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
    const f = await writeS111Shared(tiny(2));
    const r = f.open(); // never read
    await tmpEmpty('a stalled reader and its idle handle');
    assert.equal(f.closed, true);
    await assert.rejects(drain(r), /stalled/);
  } finally {
    clearInterval(keepAlive);
  }
  await hooks.reset();
});

test('shared file: abort before ready rejects', async () => {
  await useStub();
  const ac = new AbortController();
  const p = writeS111Shared(tiny(2), { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  await tmpEmpty('an abort before ready');
  await hooks.reset();
});

test('shared file: abort after ready ends every reader and deletes the directory', async () => {
  await useStub();
  const ac = new AbortController();
  const f = await writeS111Shared(tiny(2), { signal: ac.signal });
  const a = f.open();
  const b = f.open();
  ac.abort();
  await assert.rejects(drain(a), { name: 'AbortError' });
  await assert.rejects(drain(b), { name: 'AbortError' });
  assert.equal(f.closed, true);
  assert.throws(() => f.open(), { name: 'AbortError' });
  await tmpEmpty('an abort after ready');
  await hooks.reset();
});

test('shared file: a reader destroyed while its open is in flight, then close(), deletes the directory', async () => {
  await useStub();
  const f = await writeS111Shared(tiny(9));
  const r = f.open();
  const next = r[Symbol.asyncIterator]().next(); // starts the open of the file handle
  r.destroy(); // before the open landed
  f.close();
  await next.catch(() => undefined);
  await tmpEmpty('a reader destroyed during its open');
  await hooks.reset();
});

test('shared file: a reader destroyed during a pending read, then close(), deletes the directory', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ tmpBase: tmp });
  const f = await writeS111Shared(bigGrid());
  const r = f.open();
  const it = r[Symbol.asyncIterator]();
  await it.next(); // handle is open
  const pending = it.next(); // read in flight
  r.destroy();
  f.close();
  await pending.catch(() => undefined);
  await tmpEmpty('a reader destroyed during a read');
  await hooks.reset();
});

test('shared file: readAll() on a truncated file fails and drops its reference', async () => {
  await useStub();
  const f = await writeS111Shared(tiny(9));
  const r = f.open() as unknown as { readAll(): Promise<Uint8Array> };
  truncateSync(join(tmp, readdirSync(tmp)[0], OUT_FILE), 0);
  f.close();
  await assert.rejects(r.readAll(), /shorter than announced/);
  await tmpEmpty('a failed readAll');
  await hooks.reset();
});

// KNOWN: not byte-identical across wall-clock seconds. HDF5 writes the current time (1 s resolution, uint32 seconds)
// into every object header (modification/access/change/birth time, 16 words in the tiny grid file) and the v2 object
// header checksums change with them; two writes in the SAME second are identical, so this test flakes under load.
// Decides the ETag design: do not derive a strong ETag from the output bytes (hash the inputs instead, or freeze the
// clock in the child).
test(
  'identical S111Data gives byte-identical files (grid and stations)',
  { skip, todo: 'HDF5 object-header timestamps (1 s)' },
  async () => {
    await hooks.reset();
    const grid = gridData();
    const g1 = await writeS111File(grid);
    const g2 = await writeS111File(clone(grid));
    assert.ok(Buffer.from(g1).equals(Buffer.from(g2)), 'grid layout bytes differ');
    const st: S111Data = {
      issued: Date.UTC(2026, 4, 1, 12),
      layout: 'stations',
      instances: [
        {
          datasetId: 's',
          dataDynamicity: S100Dynamicity.AstronomicalPrediction,
          times: [Date.UTC(2026, 4, 1, 12), Date.UTC(2026, 4, 1, 13)],
          stations: { longitude: Float64Array.of(3, 4, 5), latitude: Float64Array.of(51, 52, 53), ids: ['a', 'b', 'c'] },
        },
      ],
      values: [
        {
          speeds: [Float32Array.of(1, 2, 3), Float32Array.of(0.5, 1.5, 2.5)],
          directions: [Float32Array.of(10, 20, 30), Float32Array.of(40, 50, 60)],
        },
      ],
    };
    const s1 = await writeS111File(st);
    const s2 = await writeS111File(clone(st));
    assert.ok(Buffer.from(s1).equals(Buffer.from(s2)), 'stations layout bytes differ');
    await hooks.reset();
  },
);

test('abort() on a reader that already finished keeps a normal end', { skip }, async () => {
  await hooks.reset();
  hooks.configure({ tmpBase: tmp });
  const f = await writeS111Shared(tiny(2));
  const r = f.open();
  f.close();
  let n = 0;
  for await (const c of r) n += c.length;
  assert.equal(n, r.size);
  r.abort?.(new Error('late abort'));
  assert.deepEqual(await r[Symbol.asyncIterator]().next(), { done: true, value: undefined });
  await tmpEmpty('a finished reader');
});

test('an abort while the input file is being written: the rejection waits for the fs write that reads the caller arrays', async () => {
  await useStub();
  const realOpen = fsp.open;
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  (fsp as any).open = async (path: any, ...rest: any[]) => {
    const fh = await (realOpen as any)(path, ...rest);
    if (!String(path).endsWith(IN_FILE)) return fh;
    return {
      write: async (...a: any[]) => {
        entered = true;
        await gate; // the write is "in flight" until released
        return fh.write(...a);
      },
      close: () => fh.close(),
    };
  };
  syncBuiltinESMExports();
  try {
    const ac = new AbortController();
    const p = writeS111Stream(tiny(2), { signal: ac.signal });
    let settled = false;
    p.then(
      () => (settled = true),
      () => (settled = true),
    );
    await waitFor(() => entered, 'the input write to start');
    ac.abort();
    await sleep(30); // let any (wrong) immediate rejection surface
    assert.equal(settled, false, 'not rejected while the write may still read the arrays');
    release();
    await assert.rejects(p, { name: 'AbortError' });
  } finally {
    release();
    (fsp as any).open = realOpen;
    syncBuiltinESMExports();
  }
  await tmpEmpty('an abort during the input write');
  await hooks.reset();
});

test('pipeS100Stream with a signal: an abort while the LAST chunk is being written rejects and never ends the destination', async () => {
  await useStub();
  const stream = await writeS111Stream(tiny(9));
  const ac = new AbortController();
  let total = 0;
  let held: (() => void) | undefined;
  let finalCalled = false;
  const dest = new Writable({
    write(chunk, _enc, cb) {
      total += chunk.length;
      if (total >= stream.size)
        held = cb; // the last write's callback is held
      else cb();
    },
    final(cb) {
      finalCalled = true;
      cb();
    },
  });
  const piped = pipeS100Stream(stream, dest, ac.signal);
  piped.catch(() => undefined);
  await waitFor(() => held !== undefined, 'the last chunk to be written');
  ac.abort();
  await assert.rejects(piped, { name: 'AbortError' });
  held!();
  await sleep(10);
  assert.equal(finalCalled, false, 'the destination was not ended');
  await tmpEmpty('an abort on the last chunk');
  await hooks.reset();
});
