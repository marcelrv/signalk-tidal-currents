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
 * **The data travels through temp files, not through memory.** Any IPC or
 * pipe traffic of megabytes leaves freed memory behind in this process: big
 * messages raise glibc's mmap threshold, and many small buffers are garbage
 * that glibc keeps as a high-water mark (measured: +30 to +45 MB after a few
 * jobs). So the job's arrays are written to a unique file in a private temp
 * directory straight from the caller's typed arrays (`FileHandle.write`, no
 * copy), the child reads it, writes the HDF5 bytes to another file, and the
 * stream form reads that file with `FileHandle.read` into ONE reused 64 KB
 * buffer. IPC carries only small control messages. Files are removed when the
 * stream ends, is destroyed or aborted, when the job fails, and (older than
 * an hour, from a crashed process) when a child starts. The cost: each job
 * writes about input + output bytes to the temp directory (RAM on a tmpfs,
 * storage writes on a Pi's SD card).
 *
 * Lifecycle: the child is started by the first call, jobs run one at a time
 * in call order, and the child is killed after {@link DEFAULT_IDLE_MS} without
 * work. It exits by itself when this process goes away. A crash, an
 * unexpected exit or an error rejects the running job; queued jobs and later
 * calls get a fresh child (but all queued jobs fail at once when the writer
 * turns out to be unavailable). While idle neither the child nor its channel
 * holds this process's event loop open.
 *
 * `writeS111Shared` / `writeS104Shared` return one finished file with independent readers (own handle, buffer and
 * stall timer each); the temp directory is reference counted (shared handle + open readers) and deleted when the last
 * reference goes. The stream forms are the one-reader case.
 *
 * The caller's arrays are READ (copied to the file) until the promise from
 * `writeS111Stream` / `writeS111File` settles: do not modify them before.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, open, readdir, rm, stat, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { serialize } from 'node:v8';

import { S100_MAX_STEPS, instanceNodes, type S100Instance, type S104Data, type S111Data } from './s100Types.js';
import {
  CHUNK_BYTES,
  DIR_PREFIX,
  IN_FILE,
  OUT_FILE,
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
let bytesWritten = 0;
let bytesRead = 0;
let tmpBase: string | undefined;

/** A written file, as a stream of chunks of at most 64 KB. */
export interface S100FileStream extends AsyncIterable<Uint8Array> {
  /** Total file size in bytes (for `Content-Length`). */
  readonly size: number;
  /**
   * Stop early and delete the temp files. Idempotent. Breaking out of `for await` does the same.
   *
   * **The chunk buffer is REUSED:** every chunk is a view on the same 64 KB buffer, valid only until the next
   * one is requested. Write it out (wait for the write's callback) or copy it before pulling the next chunk.
   * Never hand the stream to `Readable.from` or `pipeline`: they read ahead and would see overwritten bytes.
   * Use {@link pipeS100Stream}, which does this correctly.
   *
   * A stream holds only a temp file (disk, no memory) and is dropped after the stall timeout (60 s) if unread,
   * so the number of open streams is bounded by the job rate times that timeout.
   */
  destroy(): void;
  /**
   * Like {@link destroy}, but a consumer reading the stream afterwards gets `err` (a rejection) instead of a normal end:
   * use it when the stream ends because the REQUEST was cancelled, so a half-read file is never mistaken for a whole one.
   * Idempotent; no effect on a stream that finished.
   */
  abort?(err: Error): void;
  /**
   * Settles (never rejects) with the stream's error when it is terminated before its last chunk was handed out:
   * a stall, an abort, a failed read or `destroy()`. Never settles after a normal finish. {@link pipeS100Stream}
   * uses it to give up on a write whose destination neither calls back nor closes.
   */
  readonly terminated?: Promise<Error>;
}

/**
 * One finished file with any number of independent readers (several HTTP responses sharing one generation).
 * Each {@link S100SharedFile.open} gives a reader with its own file handle, 64 KB buffer and stall timer.
 */
export interface S100SharedFile {
  /** Total file size in bytes. */
  readonly size: number;
  /** True after {@link close}, after the idle guard closed it, or after an abort. */
  readonly closed: boolean;
  /** A new independent reader, same semantics as a single {@link S100FileStream}. Throws after {@link close} (an AbortError after an abort). */
  open(): S100FileStream;
  /**
   * No more readers will be opened. The temp directory is deleted once this is closed AND every reader that was
   * opened has finished or been destroyed. Idempotent. A handle that is never closed and has no active reader for the
   * stall time ({@link DEFAULT_STALL_MS}) is closed automatically, so the directory cannot leak.
   */
  close(): void;
}

export interface S100StreamOptions {
  /** Cancels the job: a queued job is dropped, a running one kills the child, an open stream ends with an AbortError. */
  signal?: AbortSignal;
}

interface Job {
  header: JobHeader;
  /** The caller's arrays; dropped as soon as the input file is written. */
  data?: S111Data | S104Data;
  signal?: AbortSignal;
  onAbort?: () => void;
  open: (s: S100SharedFile) => void;
  fail: (err: Error) => void;
  shared?: SharedImpl;
  /** References to the temp directory once the file is ready: the shared handle (until close) and each open reader. */
  refs: number;
  /** The job's private temp directory (input and output files), until it is deleted. */
  dir?: string;
  /** The child is done with the job (its file is complete). */
  ended: boolean;
  /** Settles (never rejects) when the input file write is over; set while it runs. */
  writing?: Promise<void>;
}

/** Delete a job's temp directory, after the child that may still write into it has exited. */
function discard(job: Job, c?: ChildProcess): void {
  finishJob(job);
  const dir = job.dir;
  job.dir = undefined;
  if (!dir) return;
  const go = (): void => void rm(dir, { recursive: true, force: true }).catch(() => undefined);
  if (c && c.exitCode === null && c.signalCode === null) c.once('exit', go);
  else go();
}

/** Drop one reference; the last one deletes the directory (every holder has closed its file handle by then). */
function dropRef(job: Job): void {
  if (--job.refs <= 0) discard(job);
}

/** The shared handle of a finished job: hands out readers, owns one reference, guards against being leaked. */
class SharedImpl implements S100SharedFile {
  private readonly readers = new Set<StreamImpl>();
  private isClosed = false;
  private abortErr: Error | undefined;
  private guard: NodeJS.Timeout | undefined;
  constructor(
    readonly size: number,
    private readonly job: Job,
    private readonly path: string,
  ) {
    job.refs = 1;
    this.arm();
  }
  /** Close automatically when idle (no reader, not closed) for the stall time. */
  private arm(): void {
    clearTimeout(this.guard);
    if (this.isClosed || this.readers.size > 0) return;
    this.guard = setTimeout(() => this.close(), stallMs);
    this.guard.unref();
  }
  get closed(): boolean {
    return this.isClosed;
  }
  open(): S100FileStream {
    if (this.isClosed) throw this.abortErr ?? new Error('S-100 shared file is closed');
    this.job.refs++;
    const r = new StreamImpl(this.size, this.job, this.path, (self) => {
      this.readers.delete(self);
      this.arm();
    });
    this.readers.add(r);
    clearTimeout(this.guard);
    return r;
  }
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    clearTimeout(this.guard);
    dropRef(this.job);
  }
  /** The job was aborted after the file was ready: end every reader and close. */
  abort(err: Error): void {
    this.abortErr ??= err;
    for (const r of [...this.readers]) r.abort(err);
    this.close();
  }
}

/** Reads a finished file from its temp file with one reused buffer; pulling is the backpressure. */
class StreamImpl implements S100FileStream {
  private pos = 0;
  private fh: Awaited<ReturnType<typeof open>> | undefined;
  private buf: Buffer | undefined;
  private err: Error | undefined;
  private finished = false;
  private stallTimer: NodeJS.Timeout | undefined;
  private resolveTerminated!: (e: Error) => void;
  readonly terminated = new Promise<Error>((resolve) => (this.resolveTerminated = resolve));
  constructor(
    readonly size: number,
    private readonly job: Job,
    private readonly path: string,
    private readonly onEnd: (self: StreamImpl) => void,
  ) {
    this.armStall();
  }

  private armStall(): void {
    clearTimeout(this.stallTimer);
    if (this.finished) return;
    this.stallTimer = setTimeout(() => this.abort(new Error('S-100 stream consumer stalled: the file was discarded')), stallMs);
    this.stallTimer.unref();
  }
  /** End with an error (what the next read throws) and delete the files. */
  abort(err: Error): void {
    if (this.finished) return; // a finished or already destroyed stream keeps its outcome (a normal end stays a normal end)
    this.err ??= err;
    this.destroy();
  }
  destroy(): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.stallTimer);
    this.err ??= new Error('S-100 stream destroyed');
    this.resolveTerminated(this.err);
    this.release();
  }
  /** Close the file first (Windows cannot delete an open file), then delete the directory. */
  private release(): void {
    this.onEnd(this);
    const fh = this.fh;
    this.fh = undefined;
    const settle = (p: Promise<unknown> | undefined): Promise<unknown> => (p ?? Promise.resolve()).catch(() => undefined);
    // An open or a read still in flight must land first: a handle with a pending read cannot be closed, and Windows
    // cannot delete a file that is still open. (An open that lands after destroy closes its own handle, see handle().)
    void (async () => {
      await settle(this.opening);
      await settle(this.reading);
      if (fh) await fh.close().catch(() => undefined);
      dropRef(this.job);
    })();
  }
  private finishOk(): void {
    this.finished = true;
    clearTimeout(this.stallTimer);
    this.release();
  }
  private opening: Promise<unknown> | undefined;
  private reading: Promise<unknown> | undefined;
  /** Track a read so release() can wait for it before closing the handle. */
  private track<T>(p: Promise<T>): Promise<T> {
    this.reading = p;
    const clear = (): void => {
      if (this.reading === p) this.reading = undefined;
    };
    p.then(clear, clear);
    return p;
  }
  private async handle(): Promise<Awaited<ReturnType<typeof open>>> {
    if (this.fh) return this.fh;
    const p = (async () => {
      const fh = await open(this.path, 'r');
      if (this.finished) {
        // destroyed while opening: nobody will close it later, so do it here (callers check `finished`)
        await fh.close().catch(() => undefined);
      } else {
        this.fh = fh;
      }
      return fh;
    })();
    this.opening = p;
    try {
      return await p;
    } finally {
      if (this.opening === p) this.opening = undefined;
    }
  }
  private truncated(): Error {
    return new Error(`S-100 writer: the result file is shorter than announced (${this.pos} of ${this.size} bytes)`);
  }

  /** Read the whole file into one exact-size array (the convenience wrappers). */
  async readAll(): Promise<Uint8Array> {
    clearTimeout(this.stallTimer);
    try {
      const out = new Uint8Array(this.size); // standalone: byteOffset 0, exact length; an allocation failure takes the cleanup path
      const fh = await this.handle();
      if (this.finished) throw this.err ?? new Error('S-100 stream destroyed');
      while (this.pos < this.size) {
        if (this.finished) throw this.err ?? new Error('S-100 stream destroyed'); // aborted or destroyed between reads
        const { bytesRead } = await this.track(fh.read(out, this.pos, Math.min(8 << 20, this.size - this.pos), this.pos));
        if (bytesRead === 0) throw this.truncated();
        this.pos += bytesRead;
        bytesRead_(bytesRead);
      }
      if (this.finished) throw this.err ?? new Error('S-100 stream destroyed');
      this.finishOk();
      return out;
    } catch (err) {
      this.err ??= err instanceof Error ? err : new Error(String(err));
      this.destroy();
      throw this.err;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        clearTimeout(this.stallTimer);
        const end = (): IteratorResult<Uint8Array> => {
          if (this.err && this.err.message !== 'S-100 stream destroyed') throw this.err;
          return { done: true, value: undefined };
        };
        if (this.finished) return end();
        try {
          const fh = await this.handle();
          this.buf ??= Buffer.allocUnsafe(CHUNK_BYTES);
          if (this.finished) return end(); // destroyed while the file was opening
          const { bytesRead } = await this.track(fh.read(this.buf, 0, Math.min(CHUNK_BYTES, this.size - this.pos), this.pos));
          if (this.finished) return end();
          if (bytesRead === 0 && this.pos < this.size) throw this.truncated();
          this.pos += bytesRead;
          bytesRead_(bytesRead);
          if (this.pos >= this.size) this.finishOk();
          else this.armStall();
          return { done: false, value: this.buf.subarray(0, bytesRead) };
        } catch (err) {
          if (!this.finished) this.abort(err instanceof Error ? err : new Error(String(err)));
          throw this.err;
        }
      },
      return: (): Promise<IteratorResult<Uint8Array>> => {
        this.destroy();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}
const bytesRead_ = (n: number): void => {
  bytesRead += n;
};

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

function s111Header(data: S111Data, opts: S111WriteOptions): JobHeader {
  return {
    kind: 's111',
    issued: data.issued,
    depth: data.depth,
    layout: data.layout,
    instances: headerInstances(data.instances),
    opts: { precision: opts.precision },
  };
}

function s104Header(data: S104Data, opts: S104WriteOptions): JobHeader {
  return {
    kind: 's104',
    issued: data.issued,
    verticalDatum: data.verticalDatum,
    instances: headerInstances(data.instances),
    opts: { precision: opts.precision },
  };
}

/**
 * Writes an S-111 file once and returns a shared handle with any number of independent readers (see
 * {@link S100SharedFile}); resolves when the file is complete in the child. The same `S111Data` (same `issued`)
 * is NOT guaranteed to give identical bytes: HDF5 stamps object-header times (1 s resolution), so files are identical
 * only when written within the same second; an ETag must not assume byte identity. `signal` cancels the generation for
 * ALL readers (before ready: the job; after: every reader and the handle): a per-request disconnect must destroy its own
 * reader, not abort the shared signal. Do not modify the arrays until it settles. Call `close()` when no more readers will be opened.
 */
export function writeS111Shared(data: S111Data, opts: S111WriteOptions & S100StreamOptions = {}): Promise<S100SharedFile> {
  return submit(s111Header(data, opts), data, opts.signal);
}

/** Shared-file form of {@link writeS104Stream}; see {@link writeS111Shared}. */
export function writeS104Shared(data: S104Data, opts: S104WriteOptions & S100StreamOptions = {}): Promise<S100SharedFile> {
  return submit(s104Header(data, opts), data, opts.signal);
}

/** Single-reader form of {@link writeS111Shared}. Writes an S-111 file as a stream of chunks; resolves when the file is complete in the child (so errors, including 501, arrive before any byte). Do not modify the arrays until it settles. The chunks reuse one buffer: see {@link S100FileStream.destroy}. */
export async function writeS111Stream(data: S111Data, opts: S111WriteOptions & S100StreamOptions = {}): Promise<S100FileStream> {
  return single(await writeS111Shared(data, opts));
}

/** Writes an S-104 file as a stream of chunks; see {@link writeS111Stream}. */
export async function writeS104Stream(data: S104Data, opts: S104WriteOptions & S100StreamOptions = {}): Promise<S100FileStream> {
  return single(await writeS104Shared(data, opts));
}

function single(f: S100SharedFile): S100FileStream {
  const s = f.open();
  f.close();
  return s;
}

/** Convenience: the whole file in one standalone `Uint8Array`. Reads the file straight into one array, but holds the entire file here; prefer {@link writeS111Stream} to serve one. */
export async function writeS111File(data: S111Data, opts: S111WriteOptions = {}): Promise<Uint8Array> {
  return collect(await writeS111Stream(data, opts));
}

/** Convenience: the whole file in one standalone `Uint8Array`. Reads the file straight into one array, but holds the entire file here; prefer {@link writeS104Stream} to serve one. */
export async function writeS104File(data: S104Data, opts: S104WriteOptions = {}): Promise<Uint8Array> {
  return collect(await writeS104Stream(data, opts));
}

function collect(stream: S100FileStream): Promise<Uint8Array> {
  return (stream as StreamImpl).readAll(); // one exact-size array, read straight from the file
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
  for (const [k, inst] of data.instances.entries())
    if (inst.times.length > S100_MAX_STEPS)
      throw new Error(`instance ${k}: ${inst.times.length} times, at most ${S100_MAX_STEPS} are accepted`);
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

async function submit(header: JobHeader, data: S111Data | S104Data, signal?: AbortSignal): Promise<S100SharedFile> {
  validate(data, header.kind === 's111' ? ['speeds', 'directions'] : ['heights']);
  if (signal?.aborted) throw abortError();
  const v = await s100WriterAvailable();
  if (!v.ok) throw new S100UnavailableError(v.reason);
  if (signal?.aborted) throw abortError(); // it may have been aborted while we awaited
  return new Promise<S100SharedFile>((open, reject) => {
    // A rejection is the caller's cue to reuse the arrays (its pooled slab): never deliver one while an fs write is still
    // reading them. The write stops at its next step once the job is no longer current, so the wait is one write long.
    const fail = (err: Error): void => {
      const w = job.writing;
      if (w) void w.then(() => reject(err));
      else reject(err);
    };
    const job: Job = { header, data, signal, open, fail, ended: false, refs: 0 };
    if (signal) {
      job.onAbort = () => {
        const q = queue.indexOf(job);
        if (q >= 0) {
          queue.splice(q, 1);
          fail(abortError());
        } else if (current?.job === job) {
          fail(abortError());
          cancelCurrent();
        } else job.shared?.abort(abortError());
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

const base = (): string => tmpBase ?? tmpdir();

/** Remove temp directories of earlier processes that died (older than an hour). Best effort, in the background. */
async function removeStale(): Promise<void> {
  const root = base();
  const cutoff = Date.now() - 3_600_000;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(DIR_PREFIX)) continue;
    const dir = join(root, name);
    const st = await stat(dir).catch(() => undefined);
    if (st && st.isDirectory() && st.mtimeMs < cutoff) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function startChild(): ChildProcess {
  // A URL keeps Windows paths safe. execArgv: [] so --inspect and friends are not inherited; stdout is
  // ignored, stderr is inherited so a crash is visible.
  const c = fork(new URL('./s100WriterChild.js', import.meta.url), childArgs, {
    serialization: 'advanced',
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  started++;
  idleRefs(c, false);
  c.on('message', (msg: FromChild) => onMessage(c, msg));
  c.on('error', (err) => onChildGone(c, err));
  c.on('exit', (code, signal) =>
    onChildGone(c, new Error(`S-100 writer process exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`)),
  );
  void removeStale();
  return c;
}

/** Hold the event loop open only while a job runs. */
function idleRefs(c: ChildProcess, busy: boolean): void {
  if (busy) {
    c.ref();
    c.channel?.ref();
  } else {
    c.unref();
    c.channel?.unref();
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

/** The job's arrays, straight from the caller's memory into the input file, in `inputSegments` order. */
async function writeInput(path: string, job: Job, live: () => boolean): Promise<number> {
  const { data, header } = job;
  if (!data) throw new Error('S-100 writer: job data already released');
  const fh = await open(path, 'w', 0o600);
  let total = 0;
  try {
    const put = async (arr: Float32Array | Float64Array): Promise<void> => {
      const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength); // a view: no copy
      for (let off = 0; off < u8.length && live();) {
        const { bytesWritten } = await fh.write(u8, off, u8.length - off, null);
        off += bytesWritten;
        total += bytesWritten;
        bytesWritten_(bytesWritten);
      }
    };
    for (let k = 0; k < data.instances.length && live(); k++) {
      const st = data.instances[k].stations;
      if (st) {
        await put(st.longitude);
        await put(st.latitude);
      }
      for (const q of quantitiesOf(header.kind)) {
        const steps = (data.values[k] as unknown as Record<Quantity, Float32Array[]>)[q];
        for (let step = 0; step < steps.length && live(); step++) await put(steps[step]);
      }
    }
  } finally {
    await fh.close();
  }
  return total;
}
const bytesWritten_ = (n: number): void => {
  bytesWritten += n;
};

/** Create the job's directory, write the input file, tell the child. */
async function runJob(c: ChildProcess, id: number, job: Job): Promise<void> {
  const live = (): boolean => child === c && current?.id === id;
  const dir = await mkdtemp(join(base(), DIR_PREFIX));
  job.dir = dir;
  if (!live()) return discard(job, c); // cancelled while the directory was being made
  let expected = 0;
  for (const seg of inputSegments(job.header)) expected += seg.length * seg.bytesPerElement;
  const writing = writeInput(join(dir, IN_FILE), job, live).finally(() => {
    job.data = undefined; // the stream must not keep the caller's arrays alive
  });
  job.writing = writing.then(
    () => undefined,
    () => undefined,
  );
  const written = await writing;
  if (!live()) return;
  if (written !== expected) throw new Error(`S-100 writer: wrote ${written} input bytes, expected ${expected}`);
  await sendMsg(c, { type: 'job', id, header: job.header, dir, inputBytes: expected });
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
  runJob(c, id, job).catch((err: unknown) => {
    // A file or channel failed: the child may hold half a job, so replace it.
    if (child === c && current?.id === id) failCurrent(err instanceof Error ? err : new Error(String(err)));
    else discard(job, c);
  });
}

/** Reject the running job, drop the child and the job's files, move on. */
function failCurrent(err: Error): void {
  const cur = current;
  if (!cur) return;
  const c = child;
  current = undefined;
  killChild();
  finishJob(cur.job);
  discard(cur.job, c);
  cur.job.fail(err);
  if (queue.length > 0) pump();
}

function cancelCurrent(): void {
  const cur = current;
  if (!cur) return;
  const c = child;
  current = undefined;
  killChild();
  finishJob(cur.job);
  discard(cur.job, c);
  if (queue.length > 0) pump();
}

function onMessage(c: ChildProcess, msg: FromChild): void {
  const cur = current;
  if (c !== child || !cur || msg.id !== cur.id) return;
  const { job } = cur;
  if (msg.type === 'done') {
    current = undefined;
    job.ended = true; // the abort listener stays until the stream is finished or destroyed
    void unlink(join(job.dir as string, IN_FILE)).catch(() => undefined); // the input is no longer needed
    idleRefs(c, false);
    job.shared = new SharedImpl(msg.size, job, join(job.dir as string, OUT_FILE));
    job.open(job.shared);
    if (queue.length > 0) pump();
    else armIdle();
    return;
  }
  const err = msg.code === 'unavailable' ? new S100UnavailableError(msg.message) : new Error(msg.message);
  if (msg.code === 'unavailable') verdict = { v: { ok: false, reason: msg.message }, at: now() };
  current = undefined;
  finishJob(job);
  discard(job, c);
  job.fail(err);
  idleRefs(c, false);
  // The child may hold a damaged WASM state: the next job gets a fresh one.
  killChild();
  if (msg.code === 'unavailable') {
    // Every queued job would meet the same wall: fail them all now instead of starting a child for each.
    for (const q of queue.splice(0)) {
      finishJob(q);
      q.fail(err);
    }
  }
  if (queue.length > 0) pump();
}

function onChildGone(c: ChildProcess, err: Error): void {
  if (c !== child) return; // one we killed ourselves
  child = undefined;
  clearTimeout(idleTimer);
  const cur = current;
  current = undefined;
  if (cur) {
    finishJob(cur.job);
    discard(cur.job, c);
    cur.job.fail(err);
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
    /** Directory for the temp dirs instead of `os.tmpdir()` (tests assert it is empty). */
    tmpBase?: string;
  }): void {
    if (o.probe) probe = o.probe;
    if (o.idleMs !== undefined) idleMs = o.idleMs;
    if (o.stallMs !== undefined) stallMs = o.stallMs;
    if (o.nodeVersion !== undefined) nodeVersion = o.nodeVersion;
    if (o.now) now = o.now;
    if (o.tmpBase !== undefined) tmpBase = o.tmpBase;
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
    bytesWritten = 0;
    bytesRead = 0;
    tmpBase = undefined;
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
    maxMessageBytes: maxMessage,
    /** Bytes written to input files, and read back from result files. */
    bytesWritten,
    bytesRead,
  }),
  childPid: (): number | undefined => child?.pid,
  /** Kill the live child the hard way, as a crash would. */
  crashChild: (): boolean => child?.kill('SIGKILL') ?? false,
};

/**
 * Copy a stream into a writable (e.g. an HTTP response), safely with the reused chunk buffer: each write's
 * callback is awaited before the next chunk is pulled. If the destination errors or closes early the stream
 * is destroyed and the promise rejects; on a stream error the destination is left to the caller.
 * A stall, abort or destroy of the source also ends a write that never calls back (the destination stays connected but
 * stops reading); the write of the LAST chunk is not covered by that, because the stream has finished by then.
 * An optional `signal` covers it, in two cases: aborted before `end()` was called, the copy rejects with an AbortError
 * and never calls `end()`; aborted while the `end()` callback is pending, it rejects too, but `end()` was already called,
 * so the destination may still finish.
 */
// Contract: only `write(chunk, cb)` and `end(cb)` are used and the next chunk is pulled after the write callback. The
// destination must call that callback for every write: a wrapper that does not (`compression` drops it when it actually
// compresses) would hang the copy, so callers must bypass such wrappers (the /s111 route sends `Cache-Control: no-transform`,
// which `compression` honours).
export async function pipeS100Stream(stream: S100FileStream, dest: Writable, signal?: AbortSignal): Promise<void> {
  let gone: Error | undefined;
  let wake!: () => void;
  // Settles when the destination fails or closes: a write whose callback never comes (a destroyed Writable) must not hang us.
  const goneP = new Promise<void>((resolve) => (wake = resolve));
  const onGone = (err?: Error): void => {
    gone ??= err ?? new Error('S-100 stream destination closed early');
    stream.destroy();
    wake();
  };
  const onError = (err: Error): void => onGone(err);
  const onClose = (): void => {
    if (!dest.writableFinished) onGone();
  };
  // Source termination (stall, abort, destroy) also settles a pending write wait: a destination that stays connected
  // but never calls back or closes must not hold us once the file is gone.
  let sent = 0;
  const ended = stream.terminated?.then((e) => {
    throw e;
  });
  ended?.catch(() => undefined);
  const onSignal = (): void => onGone(abortError());
  dest.once('error', onError);
  dest.once('close', onClose);
  signal?.addEventListener('abort', onSignal, { once: true });
  if (signal?.aborted) onSignal();
  try {
    try {
      for await (const chunk of stream) {
        if (gone) break;
        sent += chunk.length;
        const written = new Promise<void>((resolve, reject) => {
          dest.write(chunk, (err) => (err ? reject(err) : resolve()));
        });
        written.catch(() => undefined); // a rejection that lost the race below is not unhandled
        await Promise.race(ended ? [written, goneP, ended] : [written, goneP]).catch((err: unknown) => {
          onGone(err instanceof Error ? err : new Error(String(err)));
        });
        if (gone) break;
      }
    } finally {
      stream.destroy();
    }
    if (gone) throw gone;
    // A destroyed or aborted stream ends its iteration quietly: never end the destination on a short file.
    if (sent < stream.size) throw new Error(`S-100 stream ended early (${sent} of ${stream.size} bytes): the destination was not ended`);
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        dest.end((err?: Error | null) => (err ? reject(err) : resolve()));
      }),
      goneP.then(() => {
        throw gone;
      }),
    ]);
  } finally {
    // Leave no listener behind: a later error on the destination must not be swallowed by this finished copy.
    dest.off('error', onError);
    dest.off('close', onClose);
    signal?.removeEventListener('abort', onSignal);
  }
}
