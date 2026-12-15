// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Main-thread side of the S-111 / S-104 writer. The encoder (`@dirkwa/s-100`
 * with h5wasm) runs in a lazily started child process (`s100WriterChild.ts`,
 * `child_process.fork`): its values callback is synchronous and deflate runs
 * on the calling thread, so on the plugin's thread a large file would stall
 * deltas and REST for seconds. A process rather than a worker thread because
 * when the child exits the OS takes back its whole WASM heap; a worker thread
 * left 40-45 MB in the plugin process (see docs/s100-bench.md, "Writer").
 *
 * Nothing here imports the writer package (not even its types), so loading
 * this module costs nothing and works on Node 18. The package is optional:
 * Node < 22.18, or the package missing or broken, gives
 * {@link S100UnavailableError} (HTTP 501 in the routes); the rest of the
 * plugin keeps working.
 *
 * **Nothing big is serialized or allocated in this process.** One big IPC
 * message raises glibc's dynamic mmap threshold (up to 32 MB); after that
 * large buffers, the sampler's too, come from the fragmenting brk heap and the
 * freed memory is not returned to the OS. And the V8 serializer's buffers for
 * many small messages are garbage that glibc keeps as a high-water mark. So the
 * IPC channel carries only small control messages (the job header, run, start,
 * error), and the data goes over a separate raw pipe (stdio fd 4): the job's
 * typed arrays are written as they are (`Buffer` views, no copy, no
 * serialization), and the file comes back as the pipe's own reads (at most 64
 * KB each), a few ahead of the consumer; when the consumer is slow the socket
 * is paused and the kernel pipe stops the child. Use the stream form
 * ({@link writeS111Stream}) to serve a file without ever holding it here;
 * {@link writeS111File} concatenates and needs the whole file in one buffer.
 *
 * Lifecycle: the child is started by the first call, jobs run one at a time
 * in call order, and the child is killed after {@link DEFAULT_IDLE_MS} without
 * work. It exits by itself when this process goes away. A crash, an
 * unexpected exit or a non-input error rejects the running job; queued jobs
 * and later calls get a fresh child (but all queued jobs fail at once when the
 * writer turns out to be unavailable). While idle neither the child nor its
 * channel holds this process's event loop open.
 *
 * Data is COPIED to the child: the caller's arrays are left intact.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { serialize } from 'node:v8';

import { instanceNodes, type S100Instance, type S104Data, type S111Data } from './s100Types.js';
import {
  CHUNK_WINDOW,
  inputSegments,
  quantitiesOf,
  type FromChild,
  type JobHeader,
  type Quantity,
  type ToChild,
} from './s100WriterProtocol.js';

/** Idle time after which the child is killed. */
export const DEFAULT_IDLE_MS = 60_000;
/** A stream whose consumer does not read for this long is cancelled (the child is killed, the queue moves on). */
export const DEFAULT_STALL_MS = 60_000;
/** How long a temporary "unavailable" verdict (package missing, failed to load) is kept before the next call tries again. */
export const VERDICT_RETRY_MS = 5 * 60_000;

/** The writer cannot be used here: Node too old or `@dirkwa/s-100` not installed/loadable. Becomes HTTP 501. */
export class S100UnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'S100UnavailableError';
  }
}

export interface S111WriteOptions {
  /** Rounding before compression; default `S111_PRECISION` (0.01 kn, 1 degree) per field. `null` = no rounding. */
  precision?: { speed?: number; direction?: number } | null;
}
export interface S104WriteOptions {
  /** Metres; default `S104_PRECISION` (0.01). `null` = no rounding. */
  precision?: number | null;
}

export type S100WriterAvailability = { ok: true } | { ok: false; reason: string };
/** Internal verdict: a failure is `permanent` when retrying cannot help (Node too old). */
type Verdict = { ok: true } | { ok: false; reason: string; permanent?: boolean };

const MIN_NODE: [number, number] = [22, 18];
const PACKAGE = '@dirkwa/s-100';

function nodeTooOld(version: string): boolean {
  const [major, minor] = version.split('.').map(Number);
  return major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1]);
}

/** Cheap check, no load: Node version and whether the package resolves. */
function realProbe(nodeVersion: string): Verdict {
  if (nodeTooOld(nodeVersion)) {
    return {
      ok: false,
      permanent: true,
      reason: `S-100 output needs Node ${MIN_NODE.join('.')} or newer (running ${nodeVersion})`,
    };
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

let nodeVersion = process.versions.node;
let probe: (() => Verdict) | undefined;
let now: () => number = Date.now;
let verdict: { v: Verdict; at: number } | undefined;
let idleMs = DEFAULT_IDLE_MS;
let childArgs: string[] = [];
let stallMs = DEFAULT_STALL_MS;
let trackSizes = false;
let maxMessage = 0;
let bytesPiped = 0;

/** A written file, as a stream of chunks of at most 64 KB. The chunk views are only valid until the next one is requested: copy what you keep. */
export interface S100FileStream extends AsyncIterable<Uint8Array> {
  /** Total file size in bytes (for `Content-Length`). */
  readonly size: number;
  /** Stop early: cancels the job (the child is killed if it is still running). Idempotent. Breaking out of `for await` does the same. */
  destroy(): void;
}

export interface S100StreamOptions {
  /** Cancels the job: queued jobs are dropped, a running one kills the child, an open stream ends with an error. */
  signal?: AbortSignal;
}

interface Job {
  header: JobHeader;
  data: S111Data | S104Data;
  signal?: AbortSignal;
  onAbort?: () => void;
  open: (s: S100FileStream) => void;
  fail: (err: Error) => void;
  stream?: StreamImpl;
  /** All file bytes have reached the parent: the child is done with the job. */
  ended: boolean;
  /** The child's data pipe, while this job runs. */
  sock?: Socket;
  /** File size announced by the child, and the bytes received so far (some may arrive before the announcement). */
  size?: number;
  received: number;
  early: Buffer[];
}

/** Consumer side of one job's chunks; reading them resumes the data pipe, which is the backpressure. */
class StreamImpl implements S100FileStream {
  private chunks: Uint8Array[] = [];
  private waiter: (() => void) | undefined;
  private err: Error | undefined;
  private done = false;
  private finished = false;
  private stallTimer: NodeJS.Timeout | undefined;
  constructor(
    readonly size: number,
    private readonly job: Job,
    private readonly id: number,
  ) {}

  get buffered(): number {
    return this.chunks.length;
  }
  push(bytes: Uint8Array): void {
    if (this.finished) return;
    this.chunks.push(bytes);
    this.wakeUp();
    this.armStall();
  }
  end(): void {
    this.done = true;
    this.wakeUp();
  }
  error(err: Error): void {
    this.err ??= err;
    this.wakeUp();
  }
  private wakeUp(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }
  private armStall(): void {
    clearTimeout(this.stallTimer);
    if (this.chunks.length === 0 || this.finished) return;
    this.stallTimer = setTimeout(() => {
      this.error(new Error('S-100 stream consumer stalled: the job was cancelled'));
      this.destroy();
    }, stallMs);
    this.stallTimer.unref();
  }
  destroy(): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.stallTimer);
    this.chunks = [];
    this.err ??= new Error('S-100 stream destroyed');
    this.wakeUp();
    // A job still running in the child is cancelled by killing the child; one the child has finished needs nothing.
    if (!this.job.ended && current?.job === this.job) cancelCurrent();
  }
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        for (;;) {
          if (this.finished && !this.chunks.length) {
            if (this.done || this.err?.message === 'S-100 stream destroyed') return { done: true, value: undefined };
            throw this.err as Error;
          }
          const bytes = this.chunks.shift();
          if (bytes) {
            this.armStall();
            if (this.chunks.length < CHUNK_WINDOW && !this.job.ended) this.job.sock?.resume();
            if (this.chunks.length === 0 && this.done) this.finished = true;
            return { done: false, value: bytes };
          }
          if (this.err) throw this.err;
          if (this.done) {
            this.finished = true;
            return { done: true, value: undefined };
          }
          await new Promise<void>((r) => (this.waiter = r));
        }
      },
      return: (): Promise<IteratorResult<Uint8Array>> => {
        this.destroy();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}

/** The data pipe is the fifth stdio entry. */
const DATA_STDIO = 4;

let child: ChildProcess | undefined;
let current: { id: number; job: Job } | undefined;
const queue: Job[] = [];
let nextId = 1;
let idleTimer: NodeJS.Timeout | undefined;
let started = 0;

/** Whether the writer can be used here. A failure is cached (for good on a too-old Node, 5 minutes otherwise). */
export async function s100WriterAvailable(): Promise<S100WriterAvailability> {
  if (verdict && !verdict.v.ok && !verdict.v.permanent && now() - verdict.at >= VERDICT_RETRY_MS) verdict = undefined;
  verdict ??= { v: probe ? probe() : realProbe(nodeVersion), at: now() };
  return verdict.v.ok ? { ok: true } : { ok: false, reason: verdict.v.reason };
}

/** Writes an S-111 file as a stream of chunks; resolves when the file is complete in the child, so errors (including 501) arrive before any byte. */
export function writeS111Stream(data: S111Data, opts: S111WriteOptions & S100StreamOptions = {}): Promise<S100FileStream> {
  const header: JobHeader = {
    kind: 's111',
    issued: data.issued,
    depth: data.depth,
    layout: data.layout,
    instances: headerInstances(data.instances),
    opts: { precision: opts.precision },
  };
  return submit(header, data, opts.signal);
}

/** Writes an S-104 file as a stream of chunks; see {@link writeS111Stream}. */
export function writeS104Stream(data: S104Data, opts: S104WriteOptions & S100StreamOptions = {}): Promise<S100FileStream> {
  const header: JobHeader = {
    kind: 's104',
    issued: data.issued,
    verticalDatum: data.verticalDatum,
    instances: headerInstances(data.instances),
    opts: { precision: opts.precision },
  };
  return submit(header, data, opts.signal);
}

/** Convenience: the whole file in one standalone `Uint8Array`. It holds the entire file here; prefer {@link writeS111Stream} to serve one. */
export async function writeS111File(data: S111Data, opts: S111WriteOptions = {}): Promise<Uint8Array> {
  return collect(await writeS111Stream(data, opts));
}

/** Convenience: the whole file in one standalone `Uint8Array`. It holds the entire file here; prefer {@link writeS104Stream} to serve one. */
export async function writeS104File(data: S104Data, opts: S104WriteOptions = {}): Promise<Uint8Array> {
  return collect(await writeS104Stream(data, opts));
}

async function collect(stream: S100FileStream): Promise<Uint8Array> {
  const out = new Uint8Array(stream.size); // standalone: byteOffset 0, exact length
  let o = 0;
  for await (const c of stream) {
    out.set(c, o);
    o += c.length;
  }
  if (o !== out.length) throw new Error(`S-100 writer: expected ${out.length} bytes, got ${o}`);
  return out;
}

function headerInstances(instances: S100Instance[]): JobHeader['instances'] {
  return instances.map((i) => ({
    datasetId: i.datasetId,
    dataDynamicity: i.dataDynamicity,
    times: i.times,
    ...(i.grid ? { grid: i.grid } : { stations: i.stations.longitude.length }),
  }));
}

/** The shape the child will check again; refusing here costs no child start. */
function validate(data: S111Data | S104Data, quantities: Quantity[]): void {
  if (data.values.length !== data.instances.length) throw new Error('values and instances differ in length');
  data.instances.forEach((inst, k) => {
    const n = instanceNodes(inst);
    for (const q of quantities) {
      const arrays = (data.values[k] as unknown as Record<string, Float32Array[]>)[q];
      if (arrays.length !== inst.times.length)
        throw new Error(`instance ${k} ${q}: ${arrays.length} value arrays for ${inst.times.length} times`);
      if (arrays.some((a) => a.length !== n)) throw new Error(`instance ${k} ${q}: a value array does not have ${n} nodes`);
    }
    if (inst.stations && inst.stations.latitude.length !== n) throw new Error(`instance ${k}: station arrays differ in length`);
  });
}

async function submit(header: JobHeader, data: S111Data | S104Data, signal?: AbortSignal): Promise<S100FileStream> {
  validate(data, header.kind === 's111' ? ['speeds', 'directions'] : ['heights']);
  if (signal?.aborted) throw abortError();
  const v = await s100WriterAvailable();
  if (!v.ok) throw new S100UnavailableError(v.reason);
  return new Promise<S100FileStream>((open, fail) => {
    const job: Job = { header, data, signal, open, fail, ended: false, received: 0, early: [] };
    if (signal) {
      job.onAbort = () => {
        const q = queue.indexOf(job);
        if (q >= 0) {
          queue.splice(q, 1);
          fail(abortError());
        } else if (current?.job === job) {
          const err = abortError();
          if (job.stream) job.stream.error(err);
          else fail(err);
          cancelCurrent();
        } else job.stream?.destroy();
      };
      signal.addEventListener('abort', job.onAbort, { once: true });
    }
    queue.push(job);
    pump();
  });
}

const abortError = (): Error => Object.assign(new Error('S-100 write aborted'), { name: 'AbortError' });

function finishJob(job: Job): void {
  if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
}

function startChild(): ChildProcess {
  // A URL keeps Windows paths safe. execArgv: [] so --inspect and friends are not inherited; stdout is
  // ignored, stderr is inherited so a crash is visible.
  const c = fork(new URL('./s100WriterChild.js', import.meta.url), childArgs, {
    serialization: 'advanced',
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc', 'pipe'],
  });
  started++;
  idleRefs(c, false);
  c.on('message', (msg: FromChild) => onMessage(c, msg));
  const sock = c.stdio[DATA_STDIO] as Socket;
  sock.on('data', (b: Buffer) => onData(c, b));
  sock.on('error', () => undefined); // a dead child shows as `exit`
  sock.pause(); // read only for a job that is running
  c.on('error', (err) => onChildGone(c, err));
  c.on('exit', (code, signal) =>
    onChildGone(c, new Error(`S-100 writer process exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`)),
  );
  return c;
}

/** Hold the event loop open only while a job runs. */
function idleRefs(c: ChildProcess, busy: boolean): void {
  const sock = c.stdio[DATA_STDIO] as Socket | null;
  if (busy) {
    c.ref();
    c.channel?.ref();
    sock?.ref();
  } else {
    c.unref();
    c.channel?.unref();
    sock?.unref();
  }
}

function sendMsg(c: ChildProcess, msg: ToChild): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      if (trackSizes) maxMessage = Math.max(maxMessage, serialize(msg).length);
      c.send(msg, (err) => (err ? reject(err) : resolve()));
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function writeData(sock: Socket, arr: Float32Array | Float64Array): Promise<void> {
  return new Promise((resolve, reject) => {
    // A view on the caller's own memory: no copy, no serialization, no allocation of the data's size.
    const view = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    bytesPiped += view.length;
    sock.write(view, (err) => (err ? reject(err) : resolve()));
  });
}

/** The job: a small header over IPC, then the arrays as raw bytes on the data pipe, then `run`. */
async function sendJob(c: ChildProcess, id: number, job: Job): Promise<void> {
  const live = (): boolean => child === c && current?.id === id;
  const sock = c.stdio[DATA_STDIO] as Socket;
  const { data, header } = job;
  let inputBytes = 0;
  for (const seg of inputSegments(header)) inputBytes += seg.length * seg.bytesPerElement;
  await sendMsg(c, { type: 'job', id, header, inputBytes });
  for (let k = 0; k < data.instances.length && live(); k++) {
    const st = data.instances[k].stations;
    if (st) {
      await writeData(sock, st.longitude);
      if (live()) await writeData(sock, st.latitude);
    }
    for (const q of quantitiesOf(header.kind)) {
      const steps = (data.values[k] as unknown as Record<Quantity, Float32Array[]>)[q];
      for (let step = 0; step < steps.length && live(); step++) await writeData(sock, steps[step]);
    }
  }
  if (live()) await sendMsg(c, { type: 'run', id });
}

function pump(): void {
  if (current || queue.length === 0) return;
  clearTimeout(idleTimer);
  const job = queue.shift() as Job;
  let c: ChildProcess;
  try {
    c = child ??= startChild();
  } catch (err) {
    finishJob(job);
    job.fail(err instanceof Error ? err : new Error(String(err)));
    return pump();
  }
  const id = nextId++;
  current = { id, job };
  idleRefs(c, true);
  sendJob(c, id, job).catch((err: unknown) => {
    // The channel is unusable or the data could not be cloned: the child may hold half a job, so replace it.
    if (child === c && current?.id === id) failCurrent(err instanceof Error ? err : new Error(String(err)));
  });
}

/** Reject the running job (or end its open stream with an error), drop the child, move on. */
function failCurrent(err: Error): void {
  const cur = current;
  if (!cur) return;
  current = undefined;
  killChild();
  finishJob(cur.job);
  if (cur.job.stream) cur.job.stream.error(err);
  else cur.job.fail(err);
  if (queue.length > 0) pump();
}

function cancelCurrent(): void {
  const cur = current;
  if (!cur) return;
  current = undefined;
  killChild();
  finishJob(cur.job);
  if (queue.length > 0) pump();
}

function onMessage(c: ChildProcess, msg: FromChild): void {
  const cur = current;
  if (c !== child || !cur || msg.id !== cur.id) return;
  const { job } = cur;
  switch (msg.type) {
    case 'start': {
      job.size = msg.size;
      job.stream = new StreamImpl(msg.size, job, cur.id);
      job.open(job.stream);
      job.sock = c.stdio[DATA_STDIO] as Socket;
      job.sock.resume();
      for (const b of job.early.splice(0)) takeData(c, job, b);
      return;
    }
    case 'error': {
      const err = msg.code === 'unavailable' ? new S100UnavailableError(msg.message) : new Error(msg.message);
      if (msg.code === 'unavailable') verdict = { v: { ok: false, reason: msg.message }, at: now() };
      current = undefined;
      finishJob(job);
      if (job.stream) job.stream.error(err);
      else job.fail(err);
      idleRefs(c, false);
      // The child may hold half a job, bytes still in the pipe or a damaged WASM state: the next job gets a fresh one.
      killChild();
      if (msg.code === 'unavailable') {
        // Every queued job would meet the same wall: fail them all now instead of starting a child for each.
        for (const q of queue.splice(0)) {
          finishJob(q);
          q.fail(err);
        }
      }
      if (queue.length > 0) pump();
      else if (child) armIdle();
      return;
    }
  }
}

/** Bytes from the child's data pipe (the file). */
function onData(c: ChildProcess, b: Buffer): void {
  const cur = current;
  if (c !== child || !cur) return;
  if (!cur.job.stream)
    cur.job.early.push(b); // beats the child's `start` message
  else takeData(c, cur.job, b);
}

function takeData(c: ChildProcess, job: Job, b: Buffer): void {
  const stream = job.stream as StreamImpl;
  job.received += b.length;
  stream.push(b);
  if (stream.buffered >= CHUNK_WINDOW) (c.stdio[DATA_STDIO] as Socket).pause(); // the consumer's reads resume it
  if (job.received >= (job.size as number)) {
    // The whole file is here (or in the stream's buffer): the child is done, the queue moves on.
    current = undefined;
    job.ended = true;
    finishJob(job);
    stream.end();
    idleRefs(c, false);
    if (queue.length > 0) pump();
    else armIdle();
  }
}

function onChildGone(c: ChildProcess, err: Error): void {
  if (c !== child) return; // one we killed ourselves
  child = undefined;
  clearTimeout(idleTimer);
  const cur = current;
  current = undefined;
  if (cur) {
    finishJob(cur.job);
    if (cur.job.stream) cur.job.stream.error(err);
    else cur.job.fail(err);
  }
  c.kill();
  pump(); // queued jobs go to a fresh child
}

function killChild(): void {
  const c = child;
  child = undefined;
  clearTimeout(idleTimer);
  c?.kill();
}

function armIdle(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!current && queue.length === 0) killChild();
  }, idleMs);
  idleTimer.unref();
}

/** Test hooks; not part of the plugin's API. */
export const s100WriterTestHooks = {
  /**
   * Change the availability probe, idle time, stream stall time, Node version, clock, or run the child with a
   * fake writer (`stub`, see `s100WriterChild.ts`) or with an injected load failure. Call `reset()` to undo.
   */
  configure(o: {
    probe?: () => S100WriterAvailability & { permanent?: boolean };
    idleMs?: number;
    stallMs?: number;
    nodeVersion?: string;
    now?: () => number;
    stub?: boolean;
    failLoad?: boolean;
    /** Record the largest serialized parent-to-child message (`stats().maxMessageBytes`). */
    trackMessageSizes?: boolean;
  }): void {
    if (o.probe) probe = o.probe;
    if (o.idleMs !== undefined) idleMs = o.idleMs;
    if (o.stallMs !== undefined) stallMs = o.stallMs;
    if (o.nodeVersion !== undefined) nodeVersion = o.nodeVersion;
    if (o.now) now = o.now;
    if (o.trackMessageSizes !== undefined) trackSizes = o.trackMessageSizes;
    childArgs = [...(o.stub ? ['--stub'] : []), ...(o.failLoad ? ['--fail-load'] : [])];
    verdict = undefined;
  },
  /** Kill the child, clear the verdict, restore defaults. Resolves when the child is gone. */
  async reset(): Promise<void> {
    probe = undefined;
    nodeVersion = process.versions.node;
    now = Date.now;
    idleMs = DEFAULT_IDLE_MS;
    stallMs = DEFAULT_STALL_MS;
    childArgs = [];
    verdict = undefined;
    started = 0;
    trackSizes = false;
    maxMessage = 0;
    bytesPiped = 0;
    clearTimeout(idleTimer);
    const c = child;
    child = undefined;
    current = undefined;
    queue.length = 0;
    if (c && c.exitCode === null && c.signalCode === null) {
      const gone = new Promise<void>((r) => c.once('exit', () => r()));
      c.ref(); // an unref'd child would let a plain script exit before this resolves
      c.kill();
      await gone;
    }
  },
  stats: () => ({
    childrenStarted: started,
    childAlive: child !== undefined,
    queued: queue.length,
    running: current !== undefined,
    /** Chunks received for the running (or last) stream and not yet read. */
    buffered: current?.job.stream?.buffered ?? 0,
    maxMessageBytes: maxMessage,
    /** Raw bytes written to the data pipe. */
    bytesPiped,
  }),
  childPid: (): number | undefined => child?.pid,
  /** Kill the live child the hard way, as a crash would. */
  crashChild: (): boolean => child?.kill('SIGKILL') ?? false,
};
