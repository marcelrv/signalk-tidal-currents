// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Child process of `s100Writer.ts` (started with `child_process.fork`): maps
 * the plugin's `S111Data` / `S104Data` onto `@dirkwa/s-100` and writes the
 * HDF5 bytes. A process, not a worker thread: after the idle exit the OS takes
 * back the whole WASM heap, which a worker thread does not give back to the
 * plugin process. Loaded only by that module, never by the plugin entry.
 *
 * The writer package is imported on the first job with a variable specifier,
 * so neither tsc nor a bundler needs the optional package at build time. The
 * plugin is ESM (`"type": "module"`), so a plain `import()` needs no
 * `new Function` trick. The first load also does a tiny warm-up write, so a
 * broken h5wasm start-up shows as `unavailable` (501) and not as a failed
 * request.
 *
 * Control messages (job header, run, start, error) go over the IPC channel and
 * are small. The big data goes over a separate raw pipe (stdio fd 4): the
 * job's arrays in, the file bytes out, no serialization on either side; see
 * `s100Writer.ts` for why. Exits when the parent disconnects (never orphaned)
 * and quietly when a channel breaks.
 *
 * `--stub` replaces the package by a fake writer (tests of the lifecycle
 * without the package): it returns JSON of the series' time counts, hangs when
 * a series has 7 times, exits abruptly when it has 8, and returns 300,000 bytes
 * (9 times) or 10 MB (10 times) of a counting pattern.
 */

import net from 'node:net';

import { instanceNodes, S104_PRECISION, S111_PRECISION, type S100Instance, type S104Data, type S111Data } from './s100Types.js';
import { inputSegments, type FromChild, type JobHeader, type ToChild } from './s100WriterProtocol.js';

/** The slice of the writer's API used here (local types: the package is optional). */
interface WriterModule {
  writeS111(file: unknown): Promise<Uint8Array>;
  writeS104(file: unknown): Promise<Uint8Array>;
}

class LoadError extends Error {}
class InputError extends Error {}

/** The data pipe is the fifth stdio entry. */
const DATA_FD = 4;
const stub = process.argv.includes('--stub');
const failLoad = process.argv.includes('--fail-load');

const WARM_GRID = { origin: [0, 0], spacing: [1, 1], columns: 1, rows: 1 };
const WARM_SERIES = {
  times: ['2026-01-01T00:00:00Z'],
  dataDynamicity: 2,
  grid: WARM_GRID,
};

const loaded = new Map<string, Promise<WriterModule>>();

async function loadReal(name: 's111' | 's104'): Promise<WriterModule> {
  const specifier = `@dirkwa/s-100/${name}`;
  try {
    if (failLoad) throw new Error('injected load failure');
    const mod = (await import(specifier)) as WriterModule;
    // Warm-up: start h5wasm now, so a broken WASM start-up is reported as unavailable.
    const issued = '2026-01-01T00:00:00Z';
    if (name === 's111') {
      await mod.writeS111({
        issued,
        depth: { kind: 'heightOrDepth', depth: 0, verticalDatum: 3 },
        series: [{ ...WARM_SERIES, speeds: [Float32Array.of(0)], directions: [Float32Array.of(0)] }],
      });
    } else {
      await mod.writeS104({ issued, verticalDatum: 3, series: [{ ...WARM_SERIES, heights: [Float32Array.of(0)] }] });
    }
    return mod;
  } catch (err) {
    throw new LoadError(`cannot load ${specifier}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function stubModule(): WriterModule {
  const run = (file: unknown): Promise<Uint8Array> => {
    const lens = (file as { series: { times: string[] }[] }).series.map((s) => s.times.length);
    if (lens.includes(8)) process.exit(3);
    if (lens.includes(7)) return new Promise(() => undefined); // hangs until the parent kills us
    const big = lens.includes(9) ? 300_000 : lens.includes(10) ? 10_000_000 : 0;
    if (big) return Promise.resolve(Uint8Array.from({ length: big }, (_, i) => i % 251));
    return Promise.resolve(new TextEncoder().encode(JSON.stringify({ stub: true, times: lens })));
  };
  return { writeS111: run, writeS104: run };
}

function load(name: 's111' | 's104'): Promise<WriterModule> {
  let p = loaded.get(name);
  if (!p) {
    p = stub ? (failLoad ? Promise.reject(new LoadError('injected load failure')) : Promise.resolve(stubModule())) : loadReal(name);
    loaded.set(name, p);
  }
  return p;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function seriesBase(i: S100Instance): Record<string, unknown> {
  return {
    times: i.times.map(iso),
    dataDynamicity: i.dataDynamicity,
    ...(i.grid ? { grid: i.grid } : { stations: { longitude: i.stations.longitude, latitude: i.stations.latitude } }),
  };
}

function checkShape(i: S100Instance, what: string, arrays: Float32Array[]): void {
  if (arrays.length !== i.times.length) throw new InputError(`${what}: ${arrays.length} value arrays for ${i.times.length} times`);
  const n = instanceNodes(i);
  if (arrays.some((a) => a.length !== n)) throw new InputError(`${what}: a value array does not have ${n} nodes`);
}

/** Per-field default; `null` = no rounding at all (the field is left out). */
const pick = (v: number | undefined, dflt: number): number => v ?? dflt;

async function writeS111(data: S111Data, opts: { precision?: { speed?: number; direction?: number } | null }): Promise<Uint8Array> {
  if (data.values.length !== data.instances.length) throw new InputError('S111Data: values and instances differ in length');
  const series = data.instances.map((inst, k) => {
    if ((data.layout === 'grid') !== !!inst.grid) throw new InputError(`S111Data: instance ${k} does not match layout ${data.layout}`);
    const v = data.values[k];
    checkShape(inst, `S111Data instance ${k} speeds`, v.speeds);
    checkShape(inst, `S111Data instance ${k} directions`, v.directions);
    return { ...seriesBase(inst), speeds: v.speeds, directions: v.directions };
  });
  const mod = await load('s111');
  return mod.writeS111({
    issued: iso(data.issued),
    // Default: surface values, 0 m below mean sea level (S-100 vertical datum 3).
    depth: data.depth ?? { kind: 'heightOrDepth', depth: 0, verticalDatum: 3 },
    ...(opts.precision === null
      ? {}
      : {
          precision: {
            speed: pick(opts.precision?.speed, S111_PRECISION.speed),
            direction: pick(opts.precision?.direction, S111_PRECISION.direction),
          },
        }),
    series,
  });
}

async function writeS104(data: S104Data, opts: { precision?: number | null }): Promise<Uint8Array> {
  if (data.values.length !== data.instances.length) throw new InputError('S104Data: values and instances differ in length');
  const series = data.instances.map((inst, k) => {
    checkShape(inst, `S104Data instance ${k} heights`, data.values[k].heights);
    return { ...seriesBase(inst), heights: data.values[k].heights };
  });
  const mod = await load('s104');
  return mod.writeS104({
    issued: iso(data.issued),
    verticalDatum: data.verticalDatum,
    ...(opts.precision === null ? {} : { precision: pick(opts.precision, S104_PRECISION) }),
    series,
  });
}

// --- Job assembly and result streaming ---

interface JobState {
  id: number;
  header: JobHeader;
  stations: ({ longitude: Float64Array; latitude: Float64Array } | undefined)[];
  /** [instance][quantity] -> one array per time step */
  values: Record<string, Float32Array[]>[];
  /** Destinations of the incoming bytes, in `inputSegments` order. */
  sinks: Uint8Array[];
  sink: number;
  filled: number;
  received: number;
  inputBytes: number;
  runRequested: boolean;
}
let job: JobState | undefined;
/** Data-pipe bytes that arrived before the job's control message (the two channels race). */
let early: Buffer[] = [];
let sock: net.Socket | undefined;

function onJob(id: number, header: JobHeader, inputBytes: number): void {
  const j: JobState = {
    id,
    header,
    stations: header.instances.map((i) =>
      i.stations === undefined ? undefined : { longitude: new Float64Array(i.stations), latitude: new Float64Array(i.stations) },
    ),
    values: header.instances.map(() => ({})),
    sinks: [],
    sink: 0,
    filled: 0,
    received: 0,
    inputBytes,
    runRequested: false,
  };
  for (const seg of inputSegments(header)) {
    const k = seg.instance;
    if (seg.what === 'longitude' || seg.what === 'latitude') {
      const a = j.stations[k]![seg.what];
      j.sinks.push(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    } else {
      const arr = new Float32Array(seg.length);
      (j.values[k][seg.what] ??= []).push(arr);
      j.sinks.push(new Uint8Array(arr.buffer));
    }
  }
  const total = j.sinks.reduce((n, a) => n + a.length, 0);
  if (total !== inputBytes) throw new InputError(`job: header describes ${total} bytes, parent announced ${inputBytes}`);
  job = j;
  const pending = early;
  early = [];
  for (const b of pending) feed(b);
}

/** Copy incoming pipe bytes into the arrays, across segment boundaries. */
function feed(buf: Buffer): void {
  const j = job;
  if (!j) {
    early.push(buf);
    return;
  }
  let o = 0;
  while (o < buf.length) {
    const sink = j.sinks[j.sink];
    if (!sink) throw new InputError('more input bytes than announced');
    const n = Math.min(sink.length - j.filled, buf.length - o);
    sink.set(buf.subarray(o, o + n), j.filled);
    o += n;
    j.filled += n;
    j.received += n;
    if (j.filled === sink.length) {
      j.sink++;
      j.filled = 0;
    }
  }
  if (j.runRequested && j.received === j.inputBytes) void startRun(j);
}

function assemble(j: JobState): S111Data | S104Data {
  const instances = j.header.instances.map((h, k) => {
    const base = { datasetId: h.datasetId, dataDynamicity: h.dataDynamicity as S100Instance['dataDynamicity'], times: h.times };
    const st = j.stations[k];
    return h.grid ? { ...base, grid: h.grid } : { ...base, stations: { longitude: st!.longitude, latitude: st!.latitude, ids: [] } };
  });
  if (j.header.kind === 's111') {
    return {
      issued: j.header.issued,
      depth: j.header.depth,
      layout: j.header.layout,
      instances,
      values: instances.map((_, k) => ({ speeds: j.values[k].speeds ?? [], directions: j.values[k].directions ?? [] })),
    } as S111Data;
  }
  return {
    issued: j.header.issued,
    verticalDatum: j.header.verticalDatum,
    instances,
    values: instances.map((_, k) => ({ heights: j.values[k].heights ?? [] })),
  } as S104Data;
}

/** Send a control message to the parent; if the parent is gone (EPIPE, disconnected) leave quietly, never with a stack trace. */
function out(msg: FromChild): Promise<void> {
  return new Promise((resolve) => {
    if (!process.connected || !process.send) return process.exit(0);
    try {
      process.send(msg, (err: Error | null) => (err ? process.exit(0) : resolve()));
    } catch {
      process.exit(0);
    }
  });
}

/** The file goes out as raw bytes on the pipe, straight from the writer's buffer; the kernel pipe is the backpressure. */
async function sendFile(id: number, bytes: Uint8Array): Promise<void> {
  await out({ type: 'start', id, size: bytes.length });
  await new Promise<void>((resolve) => {
    if (!sock || sock.destroyed) return process.exit(0);
    sock.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), () => resolve());
  });
}

async function run(j: JobState): Promise<void> {
  const data = assemble(j);
  const bytes =
    j.header.kind === 's111' ? await writeS111(data as S111Data, j.header.opts) : await writeS104(data as S104Data, j.header.opts);
  await sendFile(j.id, bytes);
}

function startRun(j: JobState): void {
  if (job !== j) return;
  job = undefined;
  run(j).catch((err: unknown) => fail(j.id, err));
}

function fail(id: number, err: unknown): Promise<void> {
  job = undefined;
  return out({
    type: 'error',
    id,
    code: err instanceof LoadError ? 'unavailable' : err instanceof InputError ? 'input' : 'error',
    message: err instanceof Error ? err.message : String(err),
  });
}

if (process.send) {
  process.on('disconnect', () => process.exit(0)); // the parent is gone: never be orphaned
  process.on('error', () => process.exit(0));
  sock = new net.Socket({ fd: DATA_FD, readable: true, writable: true });
  sock.on('error', () => process.exit(0));
  sock.on('data', (b: Buffer) => {
    try {
      feed(b);
    } catch (err) {
      void fail(job?.id ?? 0, err);
    }
  });
  process.on('message', (m: ToChild) => {
    try {
      if (m.type === 'job') return onJob(m.id, m.header, m.inputBytes);
      if (m.type === 'run') {
        if (!job || job.id !== m.id) throw new InputError('run: no such job');
        job.runRequested = true;
        if (job.received === job.inputBytes) startRun(job);
      }
    } catch (err) {
      void fail(m.id, err);
    }
  });
}
