// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Main-thread side of the S-111 / S-104 writer. The encoder (`@dirkwa/s-100`
 * with h5wasm) runs in a lazily created `worker_threads` Worker
 * (`s100WriterWorker.ts`), because its values callback is synchronous and
 * deflate runs on the calling thread: on the main thread a large file would
 * stall deltas and REST for seconds.
 *
 * Nothing here imports the writer package (not even its types), so loading
 * this module costs nothing and works on Node 18. The package is optional:
 * Node < 22.18, or the package missing, gives {@link S100UnavailableError}
 * (HTTP 501 in the routes), and everything else keeps working.
 *
 * Lifecycle: the worker is created on the first call, jobs run one at a time
 * in call order, and the worker is terminated after {@link DEFAULT_IDLE_MS}
 * without work, which returns its WASM heap to the OS. A crash or error in
 * the worker rejects the job it was running; the next job starts a fresh one.
 *
 * Ownership: the value arrays of the data passed in are TRANSFERRED to the
 * worker when the job is dispatched (the caller's typed arrays are detached,
 * length 0), and the result bytes are transferred back. Do not read or reuse
 * the arrays after the call; keep a copy first if you need them.
 */

import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

import type { S104Data, S111Data } from './s100Types.js';
import type { WorkerRequest, WorkerResponse } from './s100WriterWorker.js';

/** Idle time after which the worker is terminated. */
export const DEFAULT_IDLE_MS = 60_000;

/** The writer cannot be used here: Node too old or `@dirkwa/s-100` not installed/loadable. Becomes HTTP 501. */
export class S100UnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'S100UnavailableError';
  }
}

export interface S111WriteOptions {
  /** Rounding before compression; default `S111_PRECISION` (0.01 kn, 1 degree). */
  precision?: { speed?: number; direction?: number };
}
export interface S104WriteOptions {
  /** Metres; default `S104_PRECISION` (0.01). */
  precision?: number;
}

export type S100WriterAvailability = { ok: true } | { ok: false; reason: string };

const MIN_NODE: [number, number] = [22, 18];
const PACKAGE = '@dirkwa/s-100';

function nodeTooOld(version: string): boolean {
  const [major, minor] = version.split('.').map(Number);
  return major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1]);
}

/** Cheap check, no load: Node version and whether the package resolves. */
function defaultProbe(): S100WriterAvailability {
  if (nodeTooOld(process.versions.node)) {
    return { ok: false, reason: `S-100 output needs Node ${MIN_NODE.join('.')} or newer (running ${process.versions.node})` };
  }
  try {
    createRequire(import.meta.url).resolve(`${PACKAGE}/package.json`);
  } catch {
    return {
      ok: false,
      reason: `S-100 output needs the optional package ${PACKAGE}, which is not installed (npm install ${PACKAGE})`,
    };
  }
  return { ok: true };
}

interface Job {
  request: Omit<WorkerRequest, 'id'>;
  transfer: ArrayBuffer[];
  resolve: (bytes: Uint8Array) => void;
  reject: (err: Error) => void;
}

let probe: () => S100WriterAvailability = defaultProbe;
let verdict: S100WriterAvailability | undefined;
let idleMs = DEFAULT_IDLE_MS;
let failLoad = false;

let worker: Worker | undefined;
let current: { id: number; job: Job } | undefined;
const queue: Job[] = [];
let nextId = 1;
let idleTimer: NodeJS.Timeout | undefined;
let workersStarted = 0;

/** Whether the writer can be used here; the verdict is cached after the first call. */
export async function s100WriterAvailable(): Promise<S100WriterAvailability> {
  verdict ??= probe();
  return verdict;
}

export function writeS111File(data: S111Data, opts: S111WriteOptions = {}): Promise<Uint8Array> {
  const arrays: ArrayBufferView[] = [];
  for (const v of data.values) arrays.push(...v.speeds, ...v.directions);
  collectStations(data.instances, arrays);
  return submit({ kind: 's111', data, opts }, arrays);
}

export function writeS104File(data: S104Data, opts: S104WriteOptions = {}): Promise<Uint8Array> {
  const arrays: ArrayBufferView[] = [];
  for (const v of data.values) arrays.push(...v.heights);
  return submit({ kind: 's104', data, opts }, arrays);
}

function collectStations(instances: S111Data['instances'], into: ArrayBufferView[]): void {
  for (const i of instances) if (i.stations) into.push(i.stations.longitude, i.stations.latitude);
}

async function submit(request: Job['request'], views: ArrayBufferView[]): Promise<Uint8Array> {
  const v = await s100WriterAvailable();
  if (!v.ok) throw new S100UnavailableError(v.reason);
  // One entry per distinct ArrayBuffer (views may share one; a SharedArrayBuffer cannot be transferred).
  const transfer = [...new Set(views.map((a) => a.buffer).filter((b): b is ArrayBuffer => b instanceof ArrayBuffer))];
  return new Promise<Uint8Array>((resolve, reject) => {
    queue.push({ request, transfer, resolve, reject });
    pump();
  });
}

function startWorker(): Worker {
  // A URL (not a path string) keeps Windows drive letters and spaces safe; the
  // file sits next to this module in dist/ and, for tests, in dist/ as well.
  const w = new Worker(new URL('./s100WriterWorker.js', import.meta.url), { workerData: { failLoad } });
  workersStarted++;
  w.unref();
  w.on('message', (msg: WorkerResponse) => onMessage(w, msg));
  w.on('error', (err) => onWorkerGone(w, err));
  w.on('exit', (code) => onWorkerGone(w, new Error(`S-100 writer worker exited unexpectedly (code ${code})`)));
  return w;
}

function pump(): void {
  if (current || queue.length === 0) return;
  clearTimeout(idleTimer);
  const job = queue.shift() as Job;
  worker ??= startWorker();
  const id = nextId++;
  current = { id, job };
  worker.ref(); // keep the process alive while a file is being written
  try {
    worker.postMessage({ ...job.request, id }, job.transfer);
  } catch (err) {
    current = undefined;
    job.reject(err instanceof Error ? err : new Error(String(err)));
    pump();
  }
}

function onMessage(w: Worker, msg: WorkerResponse): void {
  if (w !== worker || !current || msg.id !== current.id) return;
  const { job } = current;
  current = undefined;
  w.unref();
  if (msg.ok) {
    job.resolve(msg.bytes);
  } else if (msg.unavailable) {
    verdict = { ok: false, reason: msg.message };
    job.reject(new S100UnavailableError(msg.message));
  } else {
    job.reject(new Error(msg.message));
  }
  if (queue.length > 0) pump();
  else armIdle();
}

function onWorkerGone(w: Worker, err: Error): void {
  if (w !== worker) return; // a worker we terminated ourselves
  worker = undefined;
  clearTimeout(idleTimer);
  if (current) {
    const { job } = current;
    current = undefined;
    job.reject(err);
  }
  void w.terminate();
  pump(); // queued jobs go to a fresh worker
}

function armIdle(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (current || queue.length > 0 || !worker) return;
    const w = worker;
    worker = undefined;
    void w.terminate();
  }, idleMs);
  idleTimer.unref();
}

/** Test hooks; not part of the plugin's API. */
export const s100WriterTestHooks = {
  /** Replace the availability probe, idle timeout and worker load failure; call `reset()` to undo. */
  configure(o: { probe?: () => S100WriterAvailability; idleMs?: number; failWorkerLoad?: boolean }): void {
    if (o.probe) probe = o.probe;
    if (o.idleMs !== undefined) idleMs = o.idleMs;
    if (o.failWorkerLoad !== undefined) failLoad = o.failWorkerLoad;
    verdict = undefined;
  },
  /** Terminate the worker, clear the cached verdict, restore defaults. */
  async reset(): Promise<void> {
    probe = defaultProbe;
    idleMs = DEFAULT_IDLE_MS;
    failLoad = false;
    verdict = undefined;
    clearTimeout(idleTimer);
    const w = worker;
    worker = undefined;
    if (w) await w.terminate();
  },
  stats: () => ({ workersStarted, workerAlive: worker !== undefined, queued: queue.length, running: current !== undefined }),
  /** The live worker's thread id, to tell workers apart. */
  workerThreadId: () => worker?.threadId,
  /** Kill the live worker the hard way, as a crash would. */
  killWorker: (): Promise<number> | undefined => worker?.terminate(),
};
