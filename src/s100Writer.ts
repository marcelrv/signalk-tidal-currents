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
 * Lifecycle: the child is started by the first call, jobs run one at a time
 * in call order, and the child is killed after {@link DEFAULT_IDLE_MS} without
 * work. It exits by itself when this process goes away. A crash, an
 * unexpected exit or a non-input error rejects the running job; queued jobs
 * and later calls get a fresh child. While idle neither the child nor its
 * channel holds this process's event loop open.
 *
 * Data is COPIED to the child (structured clone over IPC, `advanced`
 * serialization): the caller's arrays are left intact. The result bytes are
 * copied back.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';

import type { S104Data, S111Data } from './s100Types.js';
import type { ChildRequest, ChildResponse } from './s100WriterChild.js';

/** Idle time after which the child is killed. */
export const DEFAULT_IDLE_MS = 60_000;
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

interface Job {
  request: Omit<ChildRequest, 'id'>;
  resolve: (bytes: Uint8Array) => void;
  reject: (err: Error) => void;
}

let nodeVersion = process.versions.node;
let probe: (() => Verdict) | undefined;
let now: () => number = Date.now;
let verdict: { v: Verdict; at: number } | undefined;
let idleMs = DEFAULT_IDLE_MS;
let childArgs: string[] = [];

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

export function writeS111File(data: S111Data, opts: S111WriteOptions = {}): Promise<Uint8Array> {
  return submit({ kind: 's111', data, opts });
}

export function writeS104File(data: S104Data, opts: S104WriteOptions = {}): Promise<Uint8Array> {
  return submit({ kind: 's104', data, opts });
}

async function submit(request: Job['request']): Promise<Uint8Array> {
  const v = await s100WriterAvailable();
  if (!v.ok) throw new S100UnavailableError(v.reason);
  return new Promise<Uint8Array>((resolve, reject) => {
    queue.push({ request, resolve, reject });
    pump();
  });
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
  c.on('message', (msg: ChildResponse) => onMessage(c, msg));
  c.on('error', (err) => onChildGone(c, err));
  c.on('exit', (code, signal) =>
    onChildGone(c, new Error(`S-100 writer process exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`)),
  );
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

function pump(): void {
  if (current || queue.length === 0) return;
  clearTimeout(idleTimer);
  const job = queue.shift() as Job;
  let c: ChildProcess;
  try {
    c = child ??= startChild();
  } catch (err) {
    job.reject(err instanceof Error ? err : new Error(String(err)));
    return pump();
  }
  const id = nextId++;
  current = { id, job };
  idleRefs(c, true);
  const failSend = (err: Error): void => {
    if (current?.id !== id) return;
    current = undefined;
    if (child === c) idleRefs(c, false);
    job.reject(err);
    if (queue.length > 0) pump();
    else armIdle();
  };
  try {
    c.send({ ...job.request, id }, (err) => err && failSend(err));
  } catch (err) {
    failSend(err instanceof Error ? err : new Error(String(err)));
  }
}

function onMessage(c: ChildProcess, msg: ChildResponse): void {
  if (c !== child || !current || msg.id !== current.id) return;
  const { job } = current;
  current = undefined;
  idleRefs(c, false);
  if (msg.ok) {
    job.resolve(msg.bytes);
  } else {
    if (msg.code === 'unavailable') {
      verdict = { v: { ok: false, reason: msg.message }, at: now() };
      job.reject(new S100UnavailableError(msg.message));
    } else {
      job.reject(new Error(msg.message));
    }
    // Anything but a wrong input may have left the child's WASM in a bad state: the next job gets a fresh one.
    if (msg.code !== 'input') killChild();
  }
  if (queue.length > 0) pump();
  else if (child) armIdle();
}

function onChildGone(c: ChildProcess, err: Error): void {
  if (c !== child) return; // one we killed ourselves
  child = undefined;
  clearTimeout(idleTimer);
  if (current) {
    const { job } = current;
    current = undefined;
    job.reject(err);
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
   * Change the availability probe, idle time, Node version, clock, or run the child with a fake writer
   * (`stub`, see `s100WriterChild.ts`) or with an injected load failure. Call `reset()` to undo.
   */
  configure(o: {
    probe?: () => S100WriterAvailability & { permanent?: boolean };
    idleMs?: number;
    nodeVersion?: string;
    now?: () => number;
    stub?: boolean;
    failLoad?: boolean;
  }): void {
    if (o.probe) probe = o.probe;
    if (o.idleMs !== undefined) idleMs = o.idleMs;
    if (o.nodeVersion !== undefined) nodeVersion = o.nodeVersion;
    if (o.now) now = o.now;
    childArgs = [...(o.stub ? ['--stub'] : []), ...(o.failLoad ? ['--fail-load'] : [])];
    verdict = undefined;
  },
  /** Kill the child, clear the verdict, restore defaults. Resolves when the child is gone. */
  async reset(): Promise<void> {
    probe = undefined;
    nodeVersion = process.versions.node;
    now = Date.now;
    idleMs = DEFAULT_IDLE_MS;
    childArgs = [];
    verdict = undefined;
    started = 0;
    clearTimeout(idleTimer);
    const c = child;
    child = undefined;
    if (c && c.exitCode === null && c.signalCode === null) {
      const gone = new Promise<void>((r) => c.once('exit', () => r()));
      c.kill();
      await gone;
    }
  },
  stats: () => ({ childrenStarted: started, childAlive: child !== undefined, queued: queue.length, running: current !== undefined }),
  childPid: (): number | undefined => child?.pid,
  /** Kill the live child the hard way, as a crash would. */
  crashChild: (): boolean => child?.kill('SIGKILL') ?? false,
};
