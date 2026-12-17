// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s111` and the in-process `tidalCurrentsS100.s111()` (subproject 6 of docs/s100-design.md): ONE core,
 * {@link runS111}, joins the pure pieces (`s100S111.ts`), the samplers, the answer pool, the generation queue and the
 * writer. The HTTP route ({@link handleS111Request}) and the in-process call ({@link runS111InProcess}) are thin
 * adapters over it, so both give the same answers by construction.
 *
 * Loaded lazily (the `api.ts` stubs `handleS111` / `s111InProcess` import it on the first call); nothing here runs at
 * plugin start. The queue and the pool are module state created on the first request; neither holds a timer while idle.
 *
 * Order of checks: stopped (503), query (400), writer available (501), any current data loaded (503), contributing data
 * (400 / 404), ETag + file name, `If-None-Match` (304), then the generation queue (503 + Retry-After when full). Every
 * error of the queued job (413, 404, 400, 501, 500) is mapped by {@link failure}; an `AbortError` means the request is
 * gone and is rethrown to the adapter.
 */

import type { Writable } from 'node:stream';

import type { ApiState, Req, Res } from './api.js';
import { createResolveCtxForBox } from './bbox.js';
import { CURRENTS_API_PROVIDER_ID, CurrentsApiError } from './currentsApi.js';
import type { CoverageDepthDto, S100Bbox, S111InProcessOptions, S111InProcessResult } from './currentsS100Api.js';
import { stationReachKm } from './resolve.js';
import { NO_CURRENT_DATA, isoDuration, noCurrentData } from './s100Coverage.js';
import { AnswerPool, createAnswerPool } from './s100Pool.js';
import { QueueFullError, createGenerationQueue, type GenerationQueue, type JobContext } from './s100Queue.js';
import { S111Layout, S111Request, ifNoneMatch, parseS111Query, s111Contributing, s111Etag, s111FileName, s111Issued } from './s100S111.js';
import { S100BudgetError, S100NoDataError, S100RequestError, S100Suggestion, abortError, sampleS111Grid } from './s100Sample.js';
import { sampleS111Stations } from './s100SampleStations.js';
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
/** A response that has not finished this long after the request arrived is dropped (generation wait included). */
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
}

/** What each waiter receives: its own independent reader. */
interface Answer extends FileMeta {
  reader: S100FileStream;
}

export type S111Outcome =
  | { kind: 'error'; status: number; body: Record<string, unknown>; retryAfterSec?: number }
  | { kind: 'notModified'; etag: string; fileName: string }
  | ({ kind: 'file' } & Answer);

export interface RunS111Options {
  /** The request's `If-None-Match` header (a string or the header lines). */
  ifNoneMatch?: unknown;
  /** The request is gone (client disconnect, caller abort): the waiter leaves, the last one aborts the generation. */
  signal?: AbortSignal;
  /** False while the plugin is stopped: answers 503. */
  isRunning?: () => boolean;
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
  try {
    const c = s111Contributing(state, req);
    if ('status' in c) return { kind: 'error', status: c.status, body: { error: c.error } };
    etag = s111Etag(state, req, c);
    fileName = s111FileName(req, c.depths);
  } catch (e) {
    return mapS111Failure(e);
  }
  if (ifNoneMatch(opts.ifNoneMatch, etag)) return { kind: 'notModified', etag, fileName };

  let answer: Answer;
  try {
    reachedQueue++;
    answer = await theQueue().run(etag, (jc) => generate(state, req, etag, opts.isRunning, jc), { signal: opts.signal });
  } catch (e) {
    return mapS111Failure(e);
  }
  // Waiters of one run may have asked with a differently defaulted window (same ETag, different name hash): keep our own name.
  return { kind: 'file', ...answer, fileName: answer.etag === etag ? fileName : answer.fileName };
}

// ── HTTP adapter ──

const header = (req: Req, name: string): unknown => req.headers?.[name];

/**
 * `GET /s111`: 200 with the HDF5 file, 304, or a JSON error. `isRunning` gates it (503 while stopped). A client that
 * closes before the answer is handed over leaves the queue (the last one aborts the generation); one that closes while
 * streaming destroys only its own reader. The response times out after {@link S111_RESPONSE_TIMEOUT_MS}.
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

  let out: S111Outcome;
  try {
    out = await runS111(state, req.query, { ifNoneMatch: header(req, 'if-none-match'), signal: ac.signal, isRunning });
  } catch (e) {
    if (isAbort(e)) return; // the client is gone: nothing to send
    throw e;
  }
  if (out.kind === 'file') reader = out.reader;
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
  res.setHeader?.('Cache-Control', 'no-cache');
  if (out.kind === 'notModified') {
    res.status(304);
    res.end?.();
    return;
  }
  res.setHeader?.('Content-Type', 'application/x-hdf5');
  res.setHeader?.('Content-Length', String(out.size));
  res.setHeader?.('Content-Disposition', `attachment; filename="${out.fileName}"`);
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
    res.destroy?.();
  }
}

// ── In-process adapter ──

const SECOND_CONSUME = 'the s111 body was already consumed or destroyed';

/** The query strings the HTTP route takes, from the in-process arguments (`bbox` as `west,south,east,north`). */
function queryOf(bbox: S100Bbox, opts: S111InProcessOptions): Record<string, unknown> {
  const b = bbox ?? ({} as Partial<S100Bbox>);
  const q: Record<string, unknown> = { bbox: `${b.west},${b.south},${b.east},${b.north}` };
  for (const k of ['start', 'end', 'step', 'source', 'layout'] as const) if (opts[k] !== undefined) q[k] = opts[k];
  if (opts.depth !== undefined) q.depth = typeof opts.depth === 'number' ? String(opts.depth) : opts.depth;
  if (opts.res !== undefined) q.res = typeof opts.res === 'number' ? String(opts.res) : opts.res;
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
  if (out.kind === 'error') throw new CurrentsApiError(out.status, JSON.parse(JSON.stringify(out.body)));
  if (out.kind === 'notModified') return { notModified: true, etag: out.etag, fileName: out.fileName };

  const reader = out.reader;
  const signal = opts.signal;
  let used = false;
  const onAbort = (): void => reader.destroy();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const done = (): void => signal?.removeEventListener('abort', onAbort);
  const take = (): S100FileStream => {
    if (used) throw new Error(SECOND_CONSUME);
    used = true;
    return reader;
  };
  return {
    notModified: false,
    etag: out.etag,
    fileName: out.fileName,
    size: out.size,
    source: out.source,
    layout: out.layout,
    dataCodingFormat: out.dataCodingFormat,
    depth: out.depth,
    async pipeTo(w: Writable): Promise<void> {
      const r = take();
      try {
        await pipeS100Stream(r, w);
      } finally {
        done();
      }
    },
    chunks(): AsyncIterable<Uint8Array> {
      const r = take();
      return (async function* () {
        try {
          for await (const c of r) yield c;
        } finally {
          r.destroy();
          done();
        }
      })();
    },
    async bytes(): Promise<Uint8Array> {
      const r = take();
      try {
        const bytes = new Uint8Array(out.size);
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
