// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s104` and the in-process `tidalCurrentsS100.s104()` (subproject 8c of docs/s100-design.md): ONE core,
 * {@link runS104}, joins the pure pieces (`s100S104.ts`), the sampler (`s100SampleLevel.ts`), the shared answer pool and
 * generation queue (`s100Generation.ts`: ONE generation at a time across `/s111` and `/s104`) and the writer. The HTTP
 * route ({@link handleS104Request}) and the in-process call ({@link runS104InProcess}) are thin adapters over it
 * (`s100Http.ts`), so both give the same answers by construction. Mirrors `s100S111Route.ts`.
 *
 * Loaded lazily (the `api.ts` stubs `handleS104` / `s104InProcess` import it on the first call); nothing here runs at
 * plugin start.
 *
 * Order of checks: stopped (503), query (400), writer available (501), water-level data loaded (503, independent of the
 * current data), contributing data (400 / 404), ETag + file name, `If-None-Match` (304), then the generation queue (503 +
 * Retry-After when full). Every error of the queued job (413, 404, 400, 501, 500) is mapped by `mapGenerationFailure`; an
 * `AbortError` means the request is gone and is rethrown to the adapter. The job loads the data again and recomputes the
 * group, the series and the ETag in one synchronous block right before sampling, so the file always matches its ETag.
 */

import type { ApiState, Req, Res } from './api.js';
import { createResolveCtxForBox } from './bbox.js';
import type { S100Bbox, S104InProcessOptions, S104InProcessResult } from './currentsS100Api.js';
import type { WaterLevelData } from './gribwaterlevel.js';
import { levelDataAt } from './harmonicLevel.js';
import { stationReachKm } from './resolve.js';
import { GenAnswer, GenResult, S100Reject, mapGenerationFailure, notRunningBody, runGeneration, thePool } from './s100Generation.js';
import { StreamOutcome, inProcessBody, inProcessOutcome, plainOrBad, serveStreamRequest } from './s100Http.js';
import type { JobContext } from './s100Queue.js';
import { S104Contributing, S104Request, parseS104Query, s104Contributing, s104Etag, s104FileName, s104Issued } from './s100S104.js';
import { ifNoneMatch } from './s100S111.js';
import { abortError } from './s100Sample.js';
import { S104SampleRequest, precheckS104Grid, prepareLevelSeries, sampleS104Grid } from './s100SampleLevel.js';
import { selectExplicitSource } from './s100Source.js';
import { s100WriterAvailable, writeS104Shared } from './s100Writer.js';

/** The fixed answer when no water level is loaded (no `waterlevel/` folder and no height grid, or nothing usable in them). */
export const NO_WATER_LEVEL_DATA = 'no water-level data loaded';

/** What `/s104` knows about a file besides its name and size. */
interface FileMeta {
  etag: string;
  fileName: string;
  size: number;
  source: string;
  layout: 'grid';
  /** S-100 dataCodingFormat: 2 = regular grid. */
  dataCodingFormat: 2;
  /** S-100 vertical datum code of the file's values. */
  verticalDatum: number;
  /** Catalog name of that datum (`lat`, `bscd2000`, `mllw`, `lwd`, `msl`). */
  servedDatum: string;
  datumValidated: boolean;
}

/** The queue's job result: the finished file (one shared handle) plus its metadata. */
interface JobResult extends FileMeta, GenResult {
  /** The water-level holder the job loaded from: a plugin restart replaces it, which makes the answer stale. */
  holder: ApiState['waterLevel'];
}

export type S104Outcome = StreamOutcome<GenAnswer<Omit<JobResult, 'holder'>>>;

export interface RunS104Options {
  /** The request's `If-None-Match` header (a string or the header lines). */
  ifNoneMatch?: unknown;
  /** The request is gone (client disconnect, caller abort): the waiter leaves, the last one aborts the generation. */
  signal?: AbortSignal;
  /** False while the plugin is stopped: answers 503. */
  isRunning?: () => boolean;
  /** HEAD: stop after the ETag / 304 step and answer `kind: 'head'` (no generation, no queue). */
  headOnly?: boolean;
}

const notRunning = (): S104Outcome => ({ kind: 'error', status: 503, body: notRunningBody() });

/** The loaded water-level data with the astronomical series at the request's steps; a 503 when there is none. A failing load rejects (the caller maps it to a 500). */
async function loadLevel(holder: ApiState['waterLevel'], req: S104Request): Promise<WaterLevelData> {
  const level = (await holder?.get()) ?? null;
  if (!level) throw new S100Reject(503, { error: NO_WATER_LEVEL_DATA });
  return levelDataAt(level, req.start, req.end, req.stepMs);
}

/** A small id per water-level holder (one per plugin start), so queue keys of two lifecycles never meet. */
const holderIds = new WeakMap<object, number>();
let nextHolderId = 1;
/**
 * The generation-queue key of an ETag for one holder: the public ETag stays holder-free, but a request after a restart
 * must not join (and then be refused by) a job the previous lifecycle queued under the same ETag. The step is in it because
 * the ETag leaves it out while no tide is involved, and the data may gain one before the job runs.
 */
function queueKey(holder: ApiState['waterLevel'], etag: string, stepMs: number): string {
  if (!holder) return `0|${stepMs}|${etag}`;
  let id = holderIds.get(holder);
  if (id === undefined) holderIds.set(holder, (id = nextHolderId++));
  return `${id}|${stepMs}|${etag}`;
}

/** Is `id` a current source (`/s111`'s)? Only asked for an id that is no water-level source, to tell the caller where it belongs. */
function currentSourceCheck(state: ApiState, req: S104Request): (id: string) => boolean {
  return (id) => {
    try {
      const ctx = createResolveCtxForBox(state, stationReachKm(state), req.box);
      for (const layout of ['grid', 'stations'] as const) {
        const sel = selectExplicitSource(ctx, id, layout);
        if (!('error' in sel) || sel.reason !== 'unknown') return true;
      }
    } catch {
      /* no usable current data: not a current source */
    }
    return false;
  };
}

const samplerRequest = (level: WaterLevelData, req: S104Request, c: S104Contributing): S104SampleRequest => ({
  box: req.box,
  start: req.start,
  end: req.end,
  stride: req.res,
  series: c.series,
  ids: level.seriesIds,
  verticalDatum: c.verticalDatum,
  owned: c.owned,
});

// ── The generation job ──

/**
 * The queued job: reload the water level, recompute the group, series and ETag in ONE synchronous block right before
 * sampling (the data may have reloaded while it waited; the answer carries the recomputed ETag, and the entry is also
 * reachable under it), sample from that SAME snapshot, write the file. Rejects promptly when `signal` aborts.
 */
async function generate(
  state: ApiState,
  req: S104Request,
  etagAtQueueTime: string,
  holder: ApiState['waterLevel'],
  isRunning: (() => boolean) | undefined,
  { signal, alias }: JobContext,
): Promise<JobResult> {
  // Bound to the holder the request was admitted with: queued work of an old lifecycle never runs against a new one.
  const stale = (): boolean => (isRunning !== undefined && !isRunning()) || state.waterLevel !== holder;
  if (signal.aborted) throw abortError();
  if (stale()) throw new S100Reject(503, notRunningBody());
  const level = await loadLevel(holder, req);
  if (signal.aborted) throw abortError();
  if (stale()) throw new S100Reject(503, notRunningBody());
  await prepareLevelSeries(
    level.groups.flatMap((g) => g.series),
    undefined,
    signal,
  );
  if (signal.aborted) throw abortError();
  if (stale()) throw new S100Reject(503, notRunningBody());
  // One synchronous block: what contributes, and the ETag that names exactly this data.
  const c = s104Contributing(level, req, currentSourceCheck(state, req));
  if ('status' in c) throw new S100Reject(c.status, { error: c.error });
  const etag = s104Etag(level, req, c);
  if (etag !== etagAtQueueTime) alias(queueKey(holder, etag, req.stepMs));
  const fileName = s104FileName(req, c.servedDatum);
  const issued = s104Issued(level, c, req.start);

  const lease = thePool().lease();
  try {
    const data = await sampleS104Grid(samplerRequest(level, req, c), { alloc: lease.alloc, signal });
    data.issued = issued;
    const shared = await writeS104Shared(data, { signal });
    const writtenIds = new Set(data.instances.map((inst) => inst.datasetId));
    const writtenSeries = c.series.filter((s) => writtenIds.has(level.seriesIds.get(s)!));
    return {
      shared,
      holder,
      etag,
      fileName,
      size: shared.size,
      source: req.source,
      layout: 'grid',
      dataCodingFormat: 2,
      verticalDatum: c.verticalDatum,
      servedDatum: c.servedDatum,
      datumValidated: writtenSeries.length > 0 && writtenSeries.every((s) => s.datum.datumValidated === true),
    };
  } finally {
    lease.release();
  }
}

// ── The core ──

/**
 * Answers one `/s104` request: an error, a 304, or the file as an independent reader the caller must consume or
 * destroy. Throws an `AbortError` when `opts.signal` aborts before the answer (the request is gone).
 */
export async function runS104(state: ApiState, query: Record<string, unknown>, opts: RunS104Options = {}): Promise<S104Outcome> {
  const holder = state.waterLevel;
  // Stopped, or stopped and restarted meanwhile (the live flag is true again, but the holder it loaded from was replaced).
  const stopped = (): boolean => (opts.isRunning !== undefined && !opts.isRunning()) || state.waterLevel !== holder;
  if (stopped()) return notRunning();

  let req: S104Request;
  try {
    const parsed = parseS104Query(query, Date.now());
    if ('status' in parsed) return { kind: 'error', status: 400, body: { error: parsed.error } };
    req = parsed;
  } catch (e) {
    return mapGenerationFailure(e, 's104'); // a RangeError: the clock, a server fault
  }

  let avail: Awaited<ReturnType<typeof s100WriterAvailable>>;
  try {
    avail = await s100WriterAvailable();
  } catch (e) {
    return mapGenerationFailure(e, 's104');
  }
  if (opts.signal?.aborted) throw abortError();
  if (!avail.ok) return { kind: 'error', status: 501, body: { error: avail.reason } };
  if (stopped()) return notRunning();

  let level: WaterLevelData;
  let c: S104Contributing;
  let etag: string;
  let fileName: string;
  try {
    level = await loadLevel(holder, req);
    if (opts.signal?.aborted) throw abortError();
    if (stopped()) return notRunning();
    await prepareLevelSeries(
      level.groups.flatMap((g) => g.series),
      undefined,
      opts.signal,
    ); // the per-node value flags, built off the synchronous block below
    if (opts.signal?.aborted) throw abortError();
    if (stopped()) return notRunning();
    const found = s104Contributing(level, req, currentSourceCheck(state, req));
    if ('status' in found) return { kind: 'error', status: found.status, body: { error: found.error } };
    c = found;
    etag = s104Etag(level, req, c);
    fileName = s104FileName(req, c.servedDatum);
  } catch (e) {
    return mapGenerationFailure(e, 's104');
  }
  // A 304 or a HEAD answer promises that a file could be made: check the plan first (no sampling, no writing). An empty plan
  // is the 404 the generation would give, an over-budget plan skips the shortcut and goes through the queue, which produces
  // the 413 with verified suggestions.
  const matched = ifNoneMatch(opts.ifNoneMatch, etag);
  if (matched || opts.headOnly) {
    let fits: boolean;
    try {
      fits = precheckS104Grid(samplerRequest(level, req, c)).fits;
    } catch (e) {
      return mapGenerationFailure(e, 's104');
    }
    if (fits) return matched ? { kind: 'notModified', etag, fileName } : { kind: 'head', etag, fileName };
  }

  let answer: GenAnswer<JobResult>;
  try {
    answer = await runGeneration(
      queueKey(holder, etag, req.stepMs),
      (jc) => generate(state, req, etag, holder, opts.isRunning, jc),
      opts.signal,
    );
  } catch (e) {
    return mapGenerationFailure(e, 's104');
  }
  // The plugin stopped while the generation ran: the answer is not served (the file goes with the reader).
  if (stopped() || answer.holder !== holder) {
    answer.reader.destroy();
    return notRunning();
  }
  // Waiters of one run may have asked with a differently defaulted window (same ETag, different name hash): every waiter
  // derives its OWN name from the datum the job served.
  const ownName = s104FileName(req, answer.servedDatum);
  // The job may have produced a different ETag than the one this request queued under (data changed meanwhile): the
  // waiter's own If-None-Match is checked against what was actually made.
  if (ifNoneMatch(opts.ifNoneMatch, answer.etag)) {
    answer.reader.destroy();
    return { kind: 'notModified', etag: answer.etag, fileName: ownName };
  }
  const { holder: _holder, ...served } = answer;
  return { kind: 'file', ...served, fileName: ownName };
}

// ── HTTP adapter ──

const header = (req: Req, name: string): unknown => req.headers?.[name];

/**
 * `GET /s104`: 200 with the HDF5 file, 304, or a JSON error (`serveStreamRequest` has the streaming rules). `isRunning`
 * gates it (503 while stopped). HEAD runs every check up to the ETag / 304 step and answers the headers of the 200
 * without generating anything.
 */
export function handleS104Request(state: ApiState, req: Req, res: Res, isRunning?: () => boolean): Promise<void> {
  return serveStreamRequest('s104', req, res, (signal) =>
    runS104(state, req.query, { ifNoneMatch: header(req, 'if-none-match'), signal, isRunning, headOnly: req.method === 'HEAD' }),
  );
}

// ── In-process adapter ──

/** The query strings the HTTP route takes, from the in-process arguments (`bbox` as `west,south,east,north`). */
function queryOf(bbox: S100Bbox, opts: S104InProcessOptions): Record<string, unknown> {
  const b = bbox ?? ({} as Partial<S100Bbox>);
  const q: Record<string, unknown> = { bbox: `${b.west},${b.south},${b.east},${b.north}` };
  for (const k of ['start', 'end', 'step', 'source'] as const) if (opts[k] !== undefined) q[k] = opts[k];
  // A number the query grammar refuses must not be turned into a valid one on the way (-1e-13 -> "0").
  if (opts.verticalDatum !== undefined)
    q.verticalDatum = typeof opts.verticalDatum === 'number' ? plainOrBad(opts.verticalDatum, 0) : opts.verticalDatum;
  if (opts.res !== undefined) q.res = typeof opts.res === 'number' ? plainOrBad(opts.res, 1) : opts.res;
  return q;
}

/**
 * `tidalCurrentsS100.s104(bbox, opts)`: the same core as the route. Resolves with `{ notModified: true, ... }` or the file
 * (a body consumed at most once: `bytes()`, `pipeTo()` or `chunks()`; `destroy()` releases it unread). Errors reject with a
 * `CurrentsApiError` carrying the HTTP status and body; an aborted `signal` rejects with the `AbortError`.
 */
export async function runS104InProcess(
  state: ApiState,
  bbox: S100Bbox,
  opts: S104InProcessOptions = {},
  isRunning?: () => boolean,
): Promise<S104InProcessResult> {
  const out = inProcessOutcome(
    await runS104(state, queryOf(bbox, opts), { ifNoneMatch: opts.ifNoneMatch, signal: opts.signal, isRunning }),
    opts.signal,
  );
  if (out.kind === 'notModified') return { notModified: true, etag: out.etag, fileName: out.fileName };
  const body = inProcessBody('s104', out, opts.signal);
  return {
    notModified: false,
    etag: out.etag,
    fileName: out.fileName,
    size: out.size,
    source: out.source,
    layout: 'grid',
    dataCodingFormat: 2,
    verticalDatum: out.verticalDatum,
    servedDatum: out.servedDatum,
    datumValidated: out.datumValidated,
    ...body,
  };
}
