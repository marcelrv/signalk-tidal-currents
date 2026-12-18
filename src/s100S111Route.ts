// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s111` and the in-process `tidalCurrentsS100.s111()` (subproject 6 of docs/s100-design.md): ONE core,
 * {@link runS111}, joins the pure pieces (`s100S111.ts`), the samplers, the answer pool, the generation queue and the
 * writer. The HTTP route ({@link handleS111Request}) and the in-process call ({@link runS111InProcess}) are thin
 * adapters over it, so both give the same answers by construction.
 *
 * Loaded lazily (the `api.ts` stubs `handleS111` / `s111InProcess` import it on the first call); nothing here runs at
 * plugin start. The queue and the pool are module state created on the first request; neither holds a timer beyond the unref'd 60 s idle drops (the pool's slab, the writer child)
 * and the queue's 30 s abort-grace timer, which exists only between the abort of a running job and its settle.
 *
 * Order of checks: stopped (503), query (400), writer available (501), any current data loaded (503), contributing data
 * (400 / 404), ETag + file name, `If-None-Match` (304), then the generation queue (503 + Retry-After when full). Every
 * error of the queued job (413, 404, 400, 501, 500) is mapped by {@link mapS111Failure}; an `AbortError` means the request is
 * gone and is rethrown to the adapter.
 */

import type { Writable } from 'node:stream';

import type { ApiState, Req, Res } from './api.js';
import { createResolveCtxForBox } from './bbox.js';
import { CURRENTS_API_PROVIDER_ID, CurrentsApiError } from './currentsApi.js';
import type { CoverageDepthDto, S100Bbox, S111InProcessOptions, S111InProcessResult } from './currentsS100Api.js';
import { ResolveCtx, stationReachKm } from './resolve.js';
import { NO_CURRENT_DATA, isoDuration, noCurrentData } from './s100Coverage.js';
import { AnswerPool, createAnswerPool } from './s100Pool.js';
import { QueueFullError, createGenerationQueue, type GenerationQueue, type JobContext } from './s100Queue.js';
import { S111Layout, S111Request, ifNoneMatch, parseS111Query, s111Contributing, s111Etag, s111FileName, s111Issued } from './s100S111.js';
import {
  S100BudgetError,
  S100NoDataError,
  S100RequestError,
  S100Suggestion,
  abortError,
  precheckS111Grid,
  sampleS111Grid,
} from './s100Sample.js';
import { precheckS111Stations, sampleS111Stations } from './s100SampleStations.js';
import type { S111Data } from './s100Types.js';
import {
  S100FileStream,
  S100SharedFile,
  S100UnavailableError,
  pipeS100Stream,
  s100WriterAvailable,
  writeS111Shared,
} from './s100Writer.js';

const TAG = '[signalk-tidal-currents]';
/** Idle timeout of the response socket (`res.setTimeout`): no byte moved for this long (generation wait included) drops it. Not a deadline: a slow but steady download is never cut. */
export const S111_RESPONSE_TIMEOUT_MS = 5 * 60_000;

/** What `/s111` knows about a file before and after it is written. */
interface FileMeta {
  etag: string;
  fileName: string;
  size: number;
  source: string;
  layout: S111Layout;
  /** S-100 dataCodingFormat: 2 = regular grid, 1 = fixed stations. */
  dataCodingFormat: 2 | 1;
  /** null = surface values. */
  depth: CoverageDepthDto | null;
}

/** The queue's job result: the finished file (one shared handle) plus its metadata. */
interface JobResult extends FileMeta {
  shared: S100SharedFile;
  /** The candidate depths the job saw: each waiter derives its OWN file name from them. */
  depths: number[];
}

/** What each waiter receives: its own independent reader. */
interface Answer extends FileMeta {
  reader: S100FileStream;
  depths: number[];
}

export type S111Outcome =
  | { kind: 'error'; status: number; body: Record<string, unknown>; retryAfterSec?: number }
  | { kind: 'notModified'; etag: string; fileName: string }
  /** HEAD: the headers of the 200 (nothing generated). */
  | { kind: 'head'; etag: string; fileName: string }
  | ({ kind: 'file' } & Omit<Answer, 'depths'>);

export interface RunS111Options {
  /** The request's `If-None-Match` header (a string or the header lines). */
  ifNoneMatch?: unknown;
  /** The request is gone (client disconnect, caller abort): the waiter leaves, the last one aborts the generation. */
  signal?: AbortSignal;
  /** False while the plugin is stopped: answers 503. */
  isRunning?: () => boolean;
  /** HEAD: stop after the ETag / 304 step and answer `kind: 'head'` (no generation, no queue). */
  headOnly?: boolean;
}

// ── Module state (created on first use) ──

let queue: GenerationQueue<JobResult, Answer> | undefined;
let pool: AnswerPool | undefined;
let generations = 0;
let reachedQueue = 0;

const theQueue = (): GenerationQueue<JobResult, Answer> =>
  (queue ??= createGenerationQueue<JobResult, Answer>({
    maxQueued: 4,
    fanOut: ({ shared, ...meta }) => ({ ...meta, reader: shared.open() }),
    dispose: (r) => r.shared.close(),
    onError: (e) => console.warn(`${TAG} /s111 queue: ${describe(e)}`),
  }));

const thePool = (): AnswerPool => (pool ??= createAnswerPool());

/** Diagnostics for tests: the queue and pool state and the number of generations that started. */
export function s111Stats(): {
  queue: { running: boolean; waiting: number; keys: number };
  pool: ReturnType<AnswerPool['stats']> | null;
  generations: number;
  /** Requests that reached the queue (every check passed, not a 304). */
  reachedQueue: number;
} {
  return { queue: queue?.stats() ?? { running: false, waiting: 0, keys: 0 }, pool: pool?.stats() ?? null, generations, reachedQueue };
}

// ── Errors ──

/** A failure of the job or a pre-check with its HTTP answer. */
class S111Reject extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(typeof body.error === 'string' ? body.error : `HTTP ${status}`);
    this.name = 'S111Reject';
  }
}

const describe = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));
const isAbort = (e: unknown): boolean => e instanceof Error && e.name === 'AbortError';
const notRunning = (): S111Outcome => ({ kind: 'error', status: 503, body: { error: `${CURRENTS_API_PROVIDER_ID} is not running` } });

/** The suggestion / bound of a 413 in the wire vocabulary: stride -> `res`, end epoch ms -> ISO date-time, stepMs -> ISO 8601 duration. */
function wireSuggestion(s: S100Suggestion | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (s?.stride !== undefined) out.res = s.stride;
  if (s?.end !== undefined) out.end = new Date(s.end).toISOString();
  if (s?.stepMs !== undefined) out.step = isoDuration(s.stepMs);
  return out;
}

/** Maps what the job or a pre-check threw to the HTTP answer; rethrows an `AbortError` (the request is gone). */
export function mapS111Failure(e: unknown): S111Outcome {
  if (isAbort(e)) throw e;
  if (e instanceof S111Reject) return { kind: 'error', status: e.status, body: e.body };
  if (e instanceof QueueFullError)
    return { kind: 'error', status: 503, body: { error: e.message, retryAfterSec: e.retryAfterSec }, retryAfterSec: e.retryAfterSec };
  if (e instanceof S100BudgetError) {
    const body: Record<string, unknown> = {
      error: e.message,
      values: e.values,
      budget: e.budget,
      ...(e.steps !== undefined ? { steps: e.steps } : {}),
      suggestion: wireSuggestion(e.suggestion),
    };
    const bound = wireSuggestion(e.bound);
    if (Object.keys(bound).length > 0) body.bound = bound;
    return { kind: 'error', status: 413, body };
  }
  if (e instanceof S100NoDataError) return { kind: 'error', status: 404, body: { error: e.message } };
  if (e instanceof S100RequestError) return { kind: 'error', status: 400, body: { error: e.message } };
  if (e instanceof S100UnavailableError) return { kind: 'error', status: 501, body: { error: e.message } };
  console.warn(`${TAG} /s111 failed: ${describe(e)}`);
  return { kind: 'error', status: 500, body: { error: 's111 unavailable' } };
}

// ── The generation job ──

/**
 * The queued job: recompute the context, contributors and ETag in ONE synchronous block right before sampling (the data
 * may have reloaded while it waited; the answer carries the recomputed ETag, and the entry is also reachable under it),
 * sample from that SAME context, write the file. Rejects promptly when `signal` aborts (sampler and writer both stop).
 */
async function generate(
  state: ApiState,
  req: S111Request,
  etagAtQueueTime: string,
  isRunning: (() => boolean) | undefined,
  { signal, alias }: JobContext,
): Promise<JobResult> {
  generations++;
  if (signal.aborted) throw abortError();
  if (isRunning && !isRunning()) throw new S111Reject(503, { error: `${CURRENTS_API_PROVIDER_ID} is not running` });
  if (noCurrentData(state)) throw new S111Reject(503, { error: NO_CURRENT_DATA });
  // One synchronous block: the context, what it contributes and the ETag that names exactly this data.
  const ctx = createResolveCtxForBox(state, stationReachKm(state), req.box);
  const c = s111Contributing(state, req, ctx);
  if ('status' in c) throw new S111Reject(c.status, { error: c.error });
  const etag = s111Etag(state, req, c);
  if (etag !== etagAtQueueTime) alias(etag);
  const fileName = s111FileName(req, c.depths);

  const lease = thePool().lease();
  try {
    const opts = { alloc: lease.alloc, signal, ctx };
    const data: S111Data =
      req.layout === 'grid'
        ? await sampleS111Grid(
            state,
            {
              box: req.box,
              start: req.start,
              end: req.end,
              source: req.source,
              stride: req.res,
              ...(req.depth !== undefined ? { depth: req.depth } : {}),
            },
            opts,
          )
        : await sampleS111Stations(state, { box: req.box, start: req.start, end: req.end, source: req.source, stepMs: req.stepMs }, opts);
    data.issued = s111Issued(c.contributors, req.start);
    const shared = await writeS111Shared(data, { signal });
    return {
      shared,
      depths: c.depths,
      etag,
      fileName,
      size: shared.size,
      source: req.source,
      layout: req.layout,
      dataCodingFormat: req.layout === 'grid' ? 2 : 1,
      depth: data.depth?.kind === 'heightOrDepth' ? { kind: 'heightOrDepth', depth: data.depth.depth, verticalDatum: 3 } : null,
    };
  } finally {
    lease.release();
  }
}

// ── The core ──

/** The plan-only check behind the 304 / HEAD shortcuts: throws as the sampler would (404 / 400), true when it fits the budget. */
function precheck(state: ApiState, req: S111Request, ctx: ResolveCtx): boolean {
  return req.layout === 'grid'
    ? precheckS111Grid(
        state,
        {
          box: req.box,
          start: req.start,
          end: req.end,
          source: req.source,
          stride: req.res,
          ...(req.depth !== undefined ? { depth: req.depth } : {}),
        },
        { ctx },
      ).fits
    : precheckS111Stations(state, { box: req.box, start: req.start, end: req.end, source: req.source, stepMs: req.stepMs }, { ctx }).fits;
}

/**
 * Answers one `/s111` request: an error, a 304, or the file as an independent reader the caller must consume or
 * destroy. Throws an `AbortError` when `opts.signal` aborts before the answer (the request is gone).
 */
export async function runS111(state: ApiState, query: Record<string, unknown>, opts: RunS111Options = {}): Promise<S111Outcome> {
  const stopped = (): boolean => opts.isRunning !== undefined && !opts.isRunning();
  if (stopped()) return notRunning();

  let req: S111Request;
  try {
    const parsed = parseS111Query(query, Date.now());
    if ('status' in parsed) return { kind: 'error', status: 400, body: { error: parsed.error } };
    req = parsed;
  } catch (e) {
    return mapS111Failure(e); // a RangeError: the clock, a server fault
  }

  let avail: Awaited<ReturnType<typeof s100WriterAvailable>>;
  try {
    avail = await s100WriterAvailable();
  } catch (e) {
    return mapS111Failure(e);
  }
  if (opts.signal?.aborted) throw abortError();
  if (!avail.ok) return { kind: 'error', status: 501, body: { error: avail.reason } };
  if (stopped()) return notRunning();
  if (noCurrentData(state)) return { kind: 'error', status: 503, body: { error: NO_CURRENT_DATA } };

  let etag: string;
  let fileName: string;
  let ctx: ResolveCtx;
  try {
    // The ETag and the pre-check read the same resolve context (one snapshot of the data).
    ctx = createResolveCtxForBox(state, stationReachKm(state), req.box);
    const c = s111Contributing(state, req, ctx);
    if ('status' in c) return { kind: 'error', status: c.status, body: { error: c.error } };
    etag = s111Etag(state, req, c);
    fileName = s111FileName(req, c.depths);
  } catch (e) {
    return mapS111Failure(e);
  }
  // A 304 or a HEAD answer promises that a file could be made: check the plan first (no sampling, no writing). An empty plan
  // is the 404 the generation would give, an over-budget plan skips the shortcut and goes through the queue, which produces
  // the 413 with verified suggestions. Emptiness that depends on ownership (every node shadowed, all land) is only known by
  // sampling, so such a request can still be answered 304 / HEAD 200.
  const matched = ifNoneMatch(opts.ifNoneMatch, etag);
  if (matched || opts.headOnly) {
    let fits: boolean;
    try {
      fits = precheck(state, req, ctx);
    } catch (e) {
      return mapS111Failure(e);
    }
    if (fits) return matched ? { kind: 'notModified', etag, fileName } : { kind: 'head', etag, fileName };
  }

  let answer: Answer;
  try {
    reachedQueue++;
    answer = await theQueue().run(etag, (jc) => generate(state, req, etag, opts.isRunning, jc), { signal: opts.signal });
  } catch (e) {
    return mapS111Failure(e);
  }
  // The plugin stopped while the generation ran: the answer is not served (the file goes with the reader).
  if (stopped()) {
    answer.reader.destroy();
    return notRunning();
  }
  // Waiters of one run may have asked with a differently defaulted window (same ETag, different name hash), and the job
  // may have recomputed the depths after a data change: every waiter derives its OWN name from the job's depths.
  const { depths, ...rest } = answer;
  const ownName = s111FileName(req, depths);
  // The job may have produced a different ETag than the one this request queued under (data changed meanwhile): the
  // waiter's own If-None-Match is checked against what was actually made.
  if (ifNoneMatch(opts.ifNoneMatch, answer.etag)) {
    answer.reader.destroy();
    return { kind: 'notModified', etag: answer.etag, fileName: ownName };
  }
  return { kind: 'file', ...rest, fileName: ownName };
}

// ── HTTP adapter ──

const header = (req: Req, name: string): unknown => req.headers?.[name];

/**
 * `GET /s111`: 200 with the HDF5 file, 304, or a JSON error. `isRunning` gates it (503 while stopped). A client that
 * closes before the answer is handed over leaves the queue (the last one aborts the generation); one that closes while
 * streaming destroys only its own reader. The response socket is dropped after {@link S111_RESPONSE_TIMEOUT_MS} of
 * inactivity (an idle timeout, not a deadline). HEAD runs every check up to the ETag / 304 step and answers the headers
 * of the 200 without generating anything.
 */
export async function handleS111Request(state: ApiState, req: Req, res: Res, isRunning?: () => boolean): Promise<void> {
  const ac = new AbortController();
  let reader: S100FileStream | undefined;
  let closed = false;
  res.on?.('close', () => {
    closed = true;
    if (reader) reader.destroy();
    else ac.abort();
  });
  res.setTimeout?.(S111_RESPONSE_TIMEOUT_MS, () => res.destroy?.());

  const fail = (): void => {
    res.status(500).json({ error: 's111 unavailable' });
  };
  let out: S111Outcome;
  try {
    out = await runS111(state, req.query, {
      ifNoneMatch: header(req, 'if-none-match'),
      signal: ac.signal,
      isRunning,
      headOnly: req.method === 'HEAD',
    });
  } catch (e) {
    if (isAbort(e) && ac.signal.aborted) return; // this client is gone: nothing to send
    console.warn(`${TAG} /s111 failed: ${describe(e)}`);
    fail();
    return;
  }
  if (out.kind === 'file') reader = out.reader;
  if (out.kind === 'file' && req.method === 'HEAD') {
    // An over-budget plan went through the queue and (the data having changed) made a file: HEAD never sends the body.
    out.reader.destroy();
    out = { kind: 'head', etag: out.etag, fileName: out.fileName };
  }
  if (ac.signal.aborted) {
    reader?.destroy();
    return;
  }

  if (out.kind === 'error') {
    if (out.retryAfterSec !== undefined) res.setHeader?.('Retry-After', String(out.retryAfterSec));
    res.status(out.status).json(out.body);
    return;
  }
  res.setHeader?.('ETag', out.etag);
  // no-transform: a compressing wrapper (`compression`) skips such responses; it does not forward write callbacks when it
  // compresses, which pipeS100Stream's backpressure relies on.
  res.setHeader?.('Cache-Control', 'no-cache, no-transform');
  if (out.kind === 'notModified') {
    res.status(304);
    res.end?.();
    return;
  }
  res.setHeader?.('Content-Type', 'application/x-hdf5');
  res.setHeader?.('Content-Disposition', `attachment; filename="${out.fileName}"`);
  if (out.kind === 'head') {
    // No Content-Length: the size is only known after generating.
    res.status(200);
    res.end?.();
    return;
  }
  res.setHeader?.('Content-Length', String(out.size));
  res.status(200);
  try {
    await pipeS100Stream(out.reader, res as unknown as Writable);
  } catch (e) {
    // The client went away (or the file read failed) mid-body: the connection is the only thing left to drop.
    const code = (e as { code?: unknown } | null)?.code;
    const clientGone =
      closed ||
      ac.signal.aborted ||
      (typeof code === 'string' && ['ECONNRESET', 'EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code)) ||
      /destination closed early/.test(e instanceof Error ? e.message : '');
    if (!clientGone) console.warn(`${TAG} /s111 stream ended early: ${describe(e)}`);
    if (!clientGone && res.headersSent === false) {
      // Nothing was sent yet (the first read failed): a proper 500 instead of a dropped connection.
      for (const h of ['Content-Length', 'Content-Type', 'Content-Disposition', 'ETag']) res.removeHeader?.(h);
      fail();
      return;
    }
    res.destroy?.();
  }
}

// ── In-process adapter ──

const SECOND_CONSUME = 'the s111 body was already consumed or destroyed';

/** A number as a plain decimal (no exponent notation), as the query parser requires; non-finite stays `NaN` / `Infinity` (a 400). */
export function plainDecimal(n: number): string {
  const s = String(n); // the shortest string that round-trips: the exponent is expanded exactly, nothing is rounded
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(s);
  if (!Number.isFinite(n) || !m) return s;
  const digits = m[2] + (m[3] ?? '');
  const point = m[2].length + Number(m[4]); // where the decimal point falls within `digits`
  if (point <= 0) return `${m[1]}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${m[1]}${digits}${'0'.repeat(point - digits.length)}`;
  return `${m[1]}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** The query strings the HTTP route takes, from the in-process arguments (`bbox` as `west,south,east,north`). */
function queryOf(bbox: S100Bbox, opts: S111InProcessOptions): Record<string, unknown> {
  const b = bbox ?? ({} as Partial<S100Bbox>);
  const q: Record<string, unknown> = { bbox: `${b.west},${b.south},${b.east},${b.north}` };
  for (const k of ['start', 'end', 'step', 'source', 'layout'] as const) if (opts[k] !== undefined) q[k] = opts[k];
  // A number the query grammar refuses must not be turned into a valid one on the way (-1e-13 -> "0" would select the surface).
  const bad = (v: number): string => (Number.isFinite(v) ? 'x' : String(v)); // a non-numeric string: the parser's 400
  if (opts.depth !== undefined)
    q.depth = typeof opts.depth === 'number' ? (opts.depth < 0 ? bad(NaN) : plainDecimal(opts.depth)) : opts.depth;
  if (opts.res !== undefined) q.res = typeof opts.res === 'number' ? (opts.res < 1 ? bad(NaN) : plainDecimal(opts.res)) : opts.res;
  return q;
}

/**
 * `tidalCurrentsS100.s111(bbox, opts)`: the same core as the route. Resolves with `{ notModified: true, ... }` or the file
 * (a body consumed at most once: `bytes()`, `pipeTo()` or `chunks()`; `destroy()` releases it unread). Errors reject with a
 * `CurrentsApiError` carrying the HTTP status and body; an aborted `signal` rejects with the `AbortError`.
 */
export async function runS111InProcess(
  state: ApiState,
  bbox: S100Bbox,
  opts: S111InProcessOptions = {},
  isRunning?: () => boolean,
): Promise<S111InProcessResult> {
  const out = await runS111(state, queryOf(bbox, opts), { ifNoneMatch: opts.ifNoneMatch, signal: opts.signal, isRunning });
  // Aborted while the core ran: whatever it answered (even a 304 or an error) is not for this caller.
  if (opts.signal?.aborted) {
    if (out.kind === 'file') out.reader.destroy();
    throw abortError();
  }
  if (out.kind === 'error') throw new CurrentsApiError(out.status, JSON.parse(JSON.stringify(out.body)));
  if (out.kind === 'notModified') return { notModified: true, etag: out.etag, fileName: out.fileName };

  if (out.kind === 'head') throw new Error('unreachable: headOnly is not set here');
  const file = out;
  const reader = file.reader;
  const signal = opts.signal;
  // Aborted after the queue handed the file over but before this adapter resumed: nobody wants it.
  if (signal?.aborted) {
    reader.destroy();
    throw abortError();
  }
  let used = false;
  // A caller abort ends the body with an AbortError (never a quiet end that looks like a whole file).
  const onAbort = (): void => (reader.abort ? reader.abort(abortError()) : reader.destroy());
  const done = (): void => signal?.removeEventListener('abort', onAbort);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  // The listener also goes when the reader ends on its own (the stall guard, a failed read): nothing keeps it alive.
  void reader.terminated?.then(done);
  const take = (): S100FileStream => {
    if (signal?.aborted) throw abortError();
    if (used) throw new Error(SECOND_CONSUME);
    used = true;
    return reader;
  };
  return {
    notModified: false,
    etag: file.etag,
    fileName: file.fileName,
    size: file.size,
    source: file.source,
    layout: file.layout,
    dataCodingFormat: file.dataCodingFormat,
    depth: file.depth,
    async pipeTo(w: Writable): Promise<void> {
      const r = take();
      try {
        await pipeS100Stream(r, w, signal);
      } finally {
        done();
      }
    },
    chunks(): AsyncIterable<Uint8Array> {
      const r = take();
      const it = r[Symbol.asyncIterator]();
      let total = 0;
      // A hand-written iterator (not an async generator) so that return() without any next() still releases the file.
      const close = (): void => {
        r.destroy();
        done();
      };
      return {
        [Symbol.asyncIterator]: () => ({
          next: async (): Promise<IteratorResult<Uint8Array>> => {
            try {
              const x = await it.next();
              if (!x.done) {
                total += x.value.length;
                return x;
              }
              if (signal?.aborted && total < file.size) throw abortError();
              if (total < file.size) throw new Error('s111 file is shorter than announced');
              done();
              return x;
            } catch (e) {
              close();
              throw e;
            }
          },
          return: async (): Promise<IteratorResult<Uint8Array>> => {
            close();
            return { done: true, value: undefined };
          },
        }),
      };
    },
    async bytes(): Promise<Uint8Array> {
      const r = take();
      try {
        const readAll = (r as { readAll?: () => Promise<Uint8Array> }).readAll;
        if (typeof readAll === 'function') return await readAll.call(r); // one exact-size array, large reads
        const bytes = new Uint8Array(file.size);
        let at = 0;
        for await (const c of r) {
          if (at + c.length > bytes.length) throw new Error('s111 file is longer than announced');
          bytes.set(c, at);
          at += c.length;
        }
        if (at !== bytes.length) throw new Error('s111 file is shorter than announced');
        return bytes;
      } finally {
        r.destroy();
        done();
      }
    },
    destroy(): void {
      used = true;
      reader.destroy();
      done();
    },
  };
}
