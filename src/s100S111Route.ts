// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s111` and the in-process `tidalCurrentsS100.s111()` (subproject 6 of docs/s100-design.md): ONE core,
 * {@link runS111}, joins the pure pieces (`s100S111.ts`), the samplers, the answer pool, the generation queue and the
 * writer. The HTTP route ({@link handleS111Request}) and the in-process call ({@link runS111InProcess}) are thin
 * adapters over it, so both give the same answers by construction.
 *
 * Loaded lazily (the `api.ts` stubs `handleS111` / `s111InProcess` import it on the first call); nothing here runs at
 * plugin start. The generation queue and the answer pool are shared with `/s104` (`s100Generation.ts`); the HTTP
 * streaming and in-process body adapters are shared too (`s100Http.ts`).
 *
 * Order of checks: stopped (503), query (400), writer available (501), any current data loaded (503), contributing data
 * (400 / 404), ETag + file name, `If-None-Match` (304), then the generation queue (503 + Retry-After when full). Every
 * error of the queued job (413, 404, 400, 501, 500) is mapped by {@link mapS111Failure}; an `AbortError` means the request is
 * gone and is rethrown to the adapter.
 */

import type { ApiState, Req, Res } from './api.js';
import { createResolveCtxForBox } from './bbox.js';
import type { CoverageDepthDto, S100Bbox, S111InProcessOptions, S111InProcessResult } from './currentsS100Api.js';
import { ResolveCtx, stationReachKm } from './resolve.js';
import { NO_CURRENT_DATA, noCurrentData } from './s100Coverage.js';
import {
  FailureAnswer,
  GenAnswer,
  GenResult,
  S100Reject,
  generationStats,
  mapGenerationFailure,
  notRunningBody,
  runGeneration,
  thePool,
} from './s100Generation.js';
import {
  S100_RESPONSE_TIMEOUT_MS,
  StreamOutcome,
  inProcessBody,
  inProcessOutcome,
  plainDecimal,
  plainOrBad,
  serveStreamRequest,
} from './s100Http.js';
import type { JobContext } from './s100Queue.js';
import { S111Layout, S111Request, ifNoneMatch, parseS111Query, s111Contributing, s111Etag, s111FileName, s111Issued } from './s100S111.js';
import { abortError, precheckS111Grid, sampleS111Grid } from './s100Sample.js';
import { precheckS111Stations, sampleS111Stations } from './s100SampleStations.js';
import type { S111Data } from './s100Types.js';
import { s100WriterAvailable, writeS111Shared } from './s100Writer.js';

export { plainDecimal };
/** Idle timeout of the response socket; see `S100_RESPONSE_TIMEOUT_MS`. */
export const S111_RESPONSE_TIMEOUT_MS = S100_RESPONSE_TIMEOUT_MS;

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
interface JobResult extends FileMeta, GenResult {
  /** The candidate depths the job saw: each waiter derives its OWN file name from them. */
  depths: number[];
}

/** What each waiter receives: its own independent reader. */
type Answer = GenAnswer<JobResult>;

export type S111Outcome = StreamOutcome<Omit<Answer, 'depths'>>;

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

/** Diagnostics for tests: the shared queue and pool state and the number of generations that started (both routes). */
export const s111Stats = generationStats;

const notRunning = (): S111Outcome => ({ kind: 'error', status: 503, body: notRunningBody() });

/** Maps what the job or a pre-check threw to the HTTP answer; rethrows an `AbortError` (the request is gone). */
export const mapS111Failure = (e: unknown): FailureAnswer => mapGenerationFailure(e, 's111');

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
  if (signal.aborted) throw abortError();
  if (isRunning && !isRunning()) throw new S100Reject(503, notRunningBody());
  if (noCurrentData(state)) throw new S100Reject(503, { error: NO_CURRENT_DATA });
  // One synchronous block: the context, what it contributes and the ETag that names exactly this data.
  const ctx = createResolveCtxForBox(state, stationReachKm(state), req.box);
  const c = s111Contributing(state, req, ctx);
  if ('status' in c) throw new S100Reject(c.status, { error: c.error });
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
    answer = await runGeneration(etag, (jc) => generate(state, req, etag, opts.isRunning, jc), opts.signal);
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
 * `GET /s111`: 200 with the HDF5 file, 304, or a JSON error (`serveStreamRequest` has the streaming rules). `isRunning`
 * gates it (503 while stopped). HEAD runs every check up to the ETag / 304 step and answers the headers of the 200
 * without generating anything.
 */
export function handleS111Request(state: ApiState, req: Req, res: Res, isRunning?: () => boolean): Promise<void> {
  return serveStreamRequest('s111', req, res, (signal) =>
    runS111(state, req.query, { ifNoneMatch: header(req, 'if-none-match'), signal, isRunning, headOnly: req.method === 'HEAD' }),
  );
}

// ── In-process adapter ──

/** The query strings the HTTP route takes, from the in-process arguments (`bbox` as `west,south,east,north`). */
function queryOf(bbox: S100Bbox, opts: S111InProcessOptions): Record<string, unknown> {
  const b = bbox ?? ({} as Partial<S100Bbox>);
  const q: Record<string, unknown> = { bbox: `${b.west},${b.south},${b.east},${b.north}` };
  for (const k of ['start', 'end', 'step', 'source', 'layout'] as const) if (opts[k] !== undefined) q[k] = opts[k];
  // A number the query grammar refuses must not be turned into a valid one on the way (-1e-13 -> "0" would select the surface).
  if (opts.depth !== undefined) q.depth = typeof opts.depth === 'number' ? plainOrBad(opts.depth, 0) : opts.depth;
  if (opts.res !== undefined) q.res = typeof opts.res === 'number' ? plainOrBad(opts.res, 1) : opts.res;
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
  const out = inProcessOutcome(
    await runS111(state, queryOf(bbox, opts), { ifNoneMatch: opts.ifNoneMatch, signal: opts.signal, isRunning }),
    opts.signal,
  );
  if (out.kind === 'notModified') return { notModified: true, etag: out.etag, fileName: out.fileName };
  const body = inProcessBody('s111', out, opts.signal);
  return {
    notModified: false,
    etag: out.etag,
    fileName: out.fileName,
    size: out.size,
    source: out.source,
    layout: out.layout,
    dataCodingFormat: out.dataCodingFormat,
    depth: out.depth,
    ...body,
  };
}
