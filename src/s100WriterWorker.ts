// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Worker thread of `s100Writer.ts`: maps the plugin's `S111Data` / `S104Data`
 * onto `@dirkwa/s-100` and writes the HDF5 bytes. Loaded only by that module,
 * never by the plugin entry. The writer package is imported dynamically on the
 * first job (its WASM loads then), with a variable specifier so neither tsc nor
 * a bundler needs the optional package at build time. The plugin is ESM
 * (`"type": "module"`), so a plain `import()` needs no `new Function` trick.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { instanceNodes, S104_PRECISION, S111_PRECISION, type S100Instance, type S104Data, type S111Data } from './s100Types.js';

export type WorkerRequest =
  | { id: number; kind: 's111'; data: S111Data; opts: { precision?: { speed?: number; direction?: number } } }
  | { id: number; kind: 's104'; data: S104Data; opts: { precision?: number } };

export type WorkerResponse = { id: number; ok: true; bytes: Uint8Array } | { id: number; ok: false; unavailable: boolean; message: string };

/** The slice of the writer's API used here (local types: the package is optional). */
interface WriterModule {
  writeS111(file: unknown): Promise<Uint8Array>;
  writeS104(file: unknown): Promise<Uint8Array>;
}

const loaded = new Map<string, Promise<WriterModule>>();

class LoadError extends Error {}

function load(name: 's111' | 's104'): Promise<WriterModule> {
  let p = loaded.get(name);
  if (!p) {
    const specifier = `@dirkwa/s-100/${name}`;
    p = (workerData?.failLoad ? Promise.reject(new Error('injected load failure')) : import(specifier)).catch((err: unknown) => {
      loaded.delete(name); // let a later job retry
      throw new LoadError(`cannot load ${specifier}: ${err instanceof Error ? err.message : String(err)}`);
    });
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
  if (arrays.length !== i.times.length) throw new Error(`${what}: ${arrays.length} value arrays for ${i.times.length} times`);
  const n = instanceNodes(i);
  if (arrays.some((a) => a.length !== n)) throw new Error(`${what}: a value array does not have ${n} nodes`);
}

async function writeS111(data: S111Data, opts: { precision?: { speed?: number; direction?: number } }): Promise<Uint8Array> {
  const mod = await load('s111');
  if (data.values.length !== data.instances.length) throw new Error('S111Data: values and instances differ in length');
  const series = data.instances.map((inst, k) => {
    if ((data.layout === 'grid') !== !!inst.grid) throw new Error(`S111Data: instance ${k} does not match layout ${data.layout}`);
    const v = data.values[k];
    checkShape(inst, `S111Data instance ${k} speeds`, v.speeds);
    checkShape(inst, `S111Data instance ${k} directions`, v.directions);
    return { ...seriesBase(inst), speeds: v.speeds, directions: v.directions };
  });
  return mod.writeS111({
    issued: iso(data.issued),
    // Surface currents of the models and harmonic predictions: depth 0 below mean sea level
    // (S-100 vertical datum 3). `layerAverage` would claim a layer mean the sources do not give.
    depth: { kind: 'heightOrDepth', depth: 0, verticalDatum: 3 },
    precision: { ...S111_PRECISION, ...opts.precision },
    series,
  });
}

async function writeS104(data: S104Data, opts: { precision?: number }): Promise<Uint8Array> {
  const mod = await load('s104');
  if (data.values.length !== data.instances.length) throw new Error('S104Data: values and instances differ in length');
  const series = data.instances.map((inst, k) => {
    checkShape(inst, `S104Data instance ${k} heights`, data.values[k].heights);
    return { ...seriesBase(inst), heights: data.values[k].heights };
  });
  return mod.writeS104({
    issued: iso(data.issued),
    verticalDatum: data.verticalDatum,
    precision: opts.precision ?? S104_PRECISION,
    series,
  });
}

function sliceOwn(bytes: Uint8Array): Uint8Array {
  // Transferring a view over a larger (or shared) buffer would move more than the file.
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
    ? bytes
    : new Uint8Array(bytes);
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (req: WorkerRequest) => {
    const run = req.kind === 's111' ? writeS111(req.data, req.opts) : writeS104(req.data, req.opts);
    run.then(
      (raw) => {
        const bytes = sliceOwn(raw);
        const res: WorkerResponse = { id: req.id, ok: true, bytes };
        port.postMessage(res, [bytes.buffer as ArrayBuffer]);
      },
      (err: unknown) => {
        const res: WorkerResponse = {
          id: req.id,
          ok: false,
          unavailable: err instanceof LoadError,
          message: err instanceof Error ? err.message : String(err),
        };
        port.postMessage(res);
      },
    );
  });
}
