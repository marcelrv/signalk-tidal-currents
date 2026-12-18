// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The generation machinery `/s111` and `/s104` share: ONE queue (one file is generated at a time across both routes, so
 * a Pi or Cerbo GX never builds two answers at once), ONE answer pool (one 32 MiB slab) and the failure mapping of
 * their queued jobs. Module state is created on the first request; neither holds a timer beyond the unref'd 60 s idle
 * drops (the pool's slab, the writer child) and the queue's 30 s abort-grace timer, which exists only between the
 * abort of a running job and its settle.
 *
 * Loaded lazily by the route modules; nothing here runs at plugin start.
 */

import { CURRENTS_API_PROVIDER_ID } from './currentsApi.js';
import { isoDuration } from './s100Coverage.js';
import { AnswerPool, createAnswerPool } from './s100Pool.js';
import { QueueFullError, createGenerationQueue, type GenerationQueue, type JobContext } from './s100Queue.js';
import { S100BudgetError, S100NoDataError, S100RequestError, S100Suggestion } from './s100Sample.js';
import { S100FileStream, S100SharedFile, S100UnavailableError } from './s100Writer.js';

export const TAG = '[signalk-tidal-currents]';

/** What every queued job resolves with: the finished file (one shared handle) plus the metadata each route adds. */
export interface GenResult {
  shared: S100SharedFile;
  etag: string;
  fileName: string;
  size: number;
}

/** What each waiter receives: the job's metadata and its own independent reader. */
export type GenAnswer<T extends GenResult> = Omit<T, 'shared'> & { reader: S100FileStream };

let queue: GenerationQueue<GenResult, GenAnswer<GenResult>> | undefined;
let pool: AnswerPool | undefined;
let generations = 0;
let reachedQueue = 0;

export const describe = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));
export const isAbort = (e: unknown): boolean => e instanceof Error && e.name === 'AbortError';

const theQueue = (): GenerationQueue<GenResult, GenAnswer<GenResult>> =>
  (queue ??= createGenerationQueue<GenResult, GenAnswer<GenResult>>({
    maxQueued: 4,
    fanOut: ({ shared, ...meta }) => ({ ...meta, reader: shared.open() }),
    dispose: (r) => r.shared.close(),
    onError: (e) => console.warn(`${TAG} generation queue: ${describe(e)}`),
  }));

/** The shared answer pool (the sampler's `alloc` comes from a lease of it; release in a `finally`). */
export const thePool = (): AnswerPool => (pool ??= createAnswerPool());

/** Runs `job` through the one generation queue: requests with the same `key` share one run. */
export function runGeneration<T extends GenResult>(
  key: string,
  job: (jc: JobContext) => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<GenAnswer<T>> {
  reachedQueue++;
  const q = theQueue() as unknown as GenerationQueue<T, GenAnswer<T>>;
  return q.run(
    key,
    (jc) => {
      generations++;
      return job(jc);
    },
    { signal },
  );
}

/** Diagnostics for tests: the queue and pool state and the number of generations that started (both routes). */
export function generationStats(): {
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
export class S100Reject extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(typeof body.error === 'string' ? body.error : `HTTP ${status}`);
    this.name = 'S100Reject';
  }
}

export const notRunningBody = (): Record<string, unknown> => ({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });

/** The suggestion / bound of a 413 in the wire vocabulary: stride -> `res`, end epoch ms -> ISO date-time, stepMs -> ISO 8601 duration. */
function wireSuggestion(s: S100Suggestion | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (s?.stride !== undefined) out.res = s.stride;
  if (s?.end !== undefined) out.end = new Date(s.end).toISOString();
  if (s?.stepMs !== undefined) out.step = isoDuration(s.stepMs);
  return out;
}

export interface FailureAnswer {
  kind: 'error';
  status: number;
  body: Record<string, unknown>;
  retryAfterSec?: number;
}

/** Maps what a job or a pre-check threw to the HTTP answer of route `tag` (`s111` / `s104`); rethrows an `AbortError` (the request is gone). */
export function mapGenerationFailure(e: unknown, tag: string): FailureAnswer {
  if (isAbort(e)) throw e;
  if (e instanceof S100Reject) return { kind: 'error', status: e.status, body: e.body };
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
  console.warn(`${TAG} /${tag} failed: ${describe(e)}`);
  return { kind: 'error', status: 500, body: { error: `${tag} unavailable` } };
}
