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
 * Control messages (job header, done, error) go over the IPC channel and are
 * small. The big data goes through files in a private temp directory the
 * parent made: the job's arrays in `in.bin`, the HDF5 bytes out in `out.bin`;
 * see `s100Writer.ts` for why. Exits when the parent disconnects (never
 * orphaned) and quietly when the channel breaks.
 *
 * `--stub` replaces the package by a fake writer (tests of the lifecycle
 * without the package): it returns JSON of the series' time counts, hangs when
 * a series has 7 times, exits abruptly when it has 8, and returns 300,000 bytes
 * (9 times) or 10 MB (10 times) of a counting pattern.
 */

import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { instanceNodes, S104_PRECISION, S111_PRECISION, type S100Instance, type S104Data, type S111Data } from './s100Types.js';
import { IN_FILE, OUT_FILE, inputSegments, type FromChild, type JobHeader, type ToChild } from './s100WriterProtocol.js';

/** The slice of the writer's API used here (local types: the package is optional). */
interface WriterModule {
  writeS111(file: unknown): Promise<Uint8Array>;
  writeS104(file: unknown): Promise<Uint8Array>;
}

class LoadError extends Error {}
class InputError extends Error {}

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

// --- Job assembly: read the input file, write the result file ---

interface JobState {
  header: JobHeader;
  stations: ({ longitude: Float64Array; latitude: Float64Array } | undefined)[];
  /** [instance][quantity] -> one array per time step */
  values: Record<string, Float32Array[]>[];
  /** Destinations of the input file's bytes, in `inputSegments` order. */
  sinks: Uint8Array[];
}

function prepare(header: JobHeader, inputBytes: number): JobState {
  const j: JobState = {
    header,
    stations: header.instances.map((i) =>
      i.stations === undefined ? undefined : { longitude: new Float64Array(i.stations), latitude: new Float64Array(i.stations) },
    ),
    values: header.instances.map(() => ({})),
    sinks: [],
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
  return j;
}

async function readInput(path: string, j: JobState): Promise<void> {
  const fh = await open(path, 'r');
  try {
    for (const sink of j.sinks) {
      for (let o = 0; o < sink.length;) {
        const { bytesRead } = await fh.read(sink, o, sink.length - o, null);
        if (bytesRead === 0) throw new InputError('input file is shorter than announced');
        o += bytesRead;
      }
    }
  } finally {
    await fh.close();
  }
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

async function run(m: ToChild): Promise<void> {
  const j = prepare(m.header, m.inputBytes);
  await readInput(join(m.dir, IN_FILE), j);
  const data = assemble(j);
  const bytes =
    j.header.kind === 's111' ? await writeS111(data as S111Data, j.header.opts) : await writeS104(data as S104Data, j.header.opts);
  await writeFile(join(m.dir, OUT_FILE), bytes, { mode: 0o600 });
  await out({ type: 'done', id: m.id, size: bytes.length });
}

function fail(id: number, err: unknown): Promise<void> {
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
  process.on('message', (m: ToChild) => {
    run(m).catch((err: unknown) => fail(m.id, err));
  });
}
