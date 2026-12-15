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
 * Exits when the parent disconnects (never orphaned). `--stub` replaces the
 * package by a fake writer (tests of the lifecycle without the package): it
 * returns JSON of the series' time counts, hangs when a series has 7 times
 * and exits abruptly when it has 8.
 */

import { instanceNodes, S104_PRECISION, S111_PRECISION, type S100Instance, type S104Data, type S111Data } from './s100Types.js';

export type ChildRequest =
  | { id: number; kind: 's111'; data: S111Data; opts: { precision?: { speed?: number; direction?: number } | null } }
  | { id: number; kind: 's104'; data: S104Data; opts: { precision?: number | null } };

export type ChildResponse =
  | { id: number; ok: true; bytes: Uint8Array }
  /** `unavailable`: the package or its WASM cannot load; `input`: the data is wrong (the child stays usable); `error`: anything else (the parent restarts the child). */
  | { id: number; ok: false; code: 'unavailable' | 'input' | 'error'; message: string };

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

if (process.send) {
  const send = process.send.bind(process);
  process.on('disconnect', () => process.exit(0)); // the parent is gone: never be orphaned
  process.on('message', (req: ChildRequest) => {
    const run = req.kind === 's111' ? writeS111(req.data, req.opts) : writeS104(req.data, req.opts);
    run.then(
      (bytes) => {
        const res: ChildResponse = { id: req.id, ok: true, bytes };
        send(res);
      },
      (err: unknown) => {
        const res: ChildResponse = {
          id: req.id,
          ok: false,
          code: err instanceof LoadError ? 'unavailable' : err instanceof InputError ? 'input' : 'error',
          message: err instanceof Error ? err.message : String(err),
        };
        send(res);
      },
    );
  });
}
