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
 * The parent sends a job as many small messages and gets the file back as
 * 64 KB chunks with a small ack window; see `s100Writer.ts` for why nothing
 * big ever crosses the channel. Exits when the parent disconnects (never
 * orphaned) and quietly when the channel breaks.
 *
 * `--stub` replaces the package by a fake writer (tests of the lifecycle
 * without the package): it returns JSON of the series' time counts, hangs when
 * a series has 7 times, exits abruptly when it has 8, and returns 300,000 bytes
 * (9 times) or 10 MB (10 times) of a counting pattern.
 */

import { instanceNodes, S104_PRECISION, S111_PRECISION, type S100Instance, type S104Data, type S111Data } from './s100Types.js';
import { CHUNK_BYTES, CHUNK_WINDOW, type FromChild, type JobHeader, type Quantity, type ToChild } from './s100WriterProtocol.js';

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

// --- Job assembly and result streaming ---

interface JobState {
  id: number;
  header: JobHeader;
  stations: ({ longitude: Float64Array; latitude: Float64Array } | undefined)[];
  /** [instance][quantity] -> one slot per time step */
  values: Record<string, (Float32Array | undefined)[]>[];
}
let job: JobState | undefined;
let inflight = 0;
let wake: (() => void) | undefined;

const pieceOf = <T extends Float32Array | Float64Array>(whole: T, offset: number, piece: T, what: string): void => {
  if (!Number.isInteger(offset) || offset < 0 || offset + piece.length > whole.length) throw new InputError(`${what}: piece out of range`);
  whole.set(piece as never, offset);
};

function onJob(id: number, header: JobHeader): void {
  const quantities: Quantity[] = header.kind === 's111' ? ['speeds', 'directions'] : ['heights'];
  job = {
    id,
    header,
    stations: header.instances.map((i) =>
      i.stations === undefined ? undefined : { longitude: new Float64Array(i.stations), latitude: new Float64Array(i.stations) },
    ),
    values: header.instances.map((i) =>
      Object.fromEntries(quantities.map((q) => [q, new Array<Float32Array | undefined>(i.times.length)])),
    ),
  };
}

function nodesOf(h: JobHeader['instances'][number]): number {
  return h.grid ? h.grid.columns * h.grid.rows : (h.stations ?? 0);
}

function onValues(m: Extract<ToChild, { type: 'values' }>): void {
  const inst = job?.header.instances[m.instance];
  const steps = job?.values[m.instance]?.[m.quantity];
  if (!job || !inst || !steps || !(m.step >= 0 && m.step < steps.length))
    throw new InputError('values: unknown instance, quantity or step');
  const arr = (steps[m.step] ??= new Float32Array(nodesOf(inst)));
  pieceOf(arr, m.offset, m.data, `${m.quantity} step ${m.step}`);
}

function assemble(j: JobState): S111Data | S104Data {
  const instances = j.header.instances.map((h, k) => {
    const base = { datasetId: h.datasetId, dataDynamicity: h.dataDynamicity as S100Instance['dataDynamicity'], times: h.times };
    const st = j.stations[k];
    return h.grid ? { ...base, grid: h.grid } : { ...base, stations: { longitude: st!.longitude, latitude: st!.latitude, ids: [] } };
  });
  const arrays = (k: number, q: Quantity): Float32Array[] => {
    const a = j.values[k][q];
    if (a.some((x) => x === undefined)) throw new InputError(`${q} of instance ${k}: a step is missing`);
    return a as Float32Array[];
  };
  if (j.header.kind === 's111') {
    return {
      issued: j.header.issued,
      depth: j.header.depth,
      layout: j.header.layout,
      instances,
      values: instances.map((_, k) => ({ speeds: arrays(k, 'speeds'), directions: arrays(k, 'directions') })),
    } as S111Data;
  }
  return {
    issued: j.header.issued,
    verticalDatum: j.header.verticalDatum,
    instances,
    values: instances.map((_, k) => ({ heights: arrays(k, 'heights') })),
  } as S104Data;
}

/** Send to the parent; if the parent is gone (EPIPE, disconnected) leave quietly, never with a stack trace. */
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

async function sendFile(id: number, bytes: Uint8Array): Promise<void> {
  await out({ type: 'start', id, size: bytes.length });
  inflight = 0;
  for (let o = 0; o < bytes.length; o += CHUNK_BYTES) {
    while (inflight >= CHUNK_WINDOW) await new Promise<void>((r) => (wake = r)); // backpressure: wait for an ack
    inflight++;
    await out({ type: 'chunk', id, bytes: bytes.subarray(o, Math.min(o + CHUNK_BYTES, bytes.length)) });
  }
  await out({ type: 'end', id });
}

async function run(id: number): Promise<void> {
  const j = job;
  job = undefined;
  if (!j || j.id !== id) throw new InputError('run: no such job');
  const data = assemble(j);
  const bytes =
    j.header.kind === 's111' ? await writeS111(data as S111Data, j.header.opts) : await writeS104(data as S104Data, j.header.opts);
  await sendFile(id, bytes);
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
  process.on('message', (m: ToChild) => {
    try {
      switch (m.type) {
        case 'job':
          return onJob(m.id, m.header);
        case 'stations': {
          const st = job?.id === m.id ? job.stations[m.instance] : undefined;
          if (!st) throw new InputError('stations: unknown instance');
          pieceOf(st.longitude, m.offset, m.longitude, 'longitude');
          return pieceOf(st.latitude, m.offset, m.latitude, 'latitude');
        }
        case 'values':
          return onValues(m);
        case 'ack':
          inflight = Math.max(0, inflight - 1);
          return wake?.();
        case 'run':
          void run(m.id).catch((err: unknown) => fail(m.id, err));
      }
    } catch (err) {
      void fail(m.id, err);
    }
  });
}
