// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Generation queue for /s111: one job at a time, a bounded FIFO behind it, and
 * requests with the same key share one run. Generic (no S-100 imports). No timers
 * and no module state: nothing runs when idle. The only timer is the grace timer between
 * the abort of a RUNNING job (its last waiter left) and that job settling.
 */

/** The queue is full: answer 503 with `Retry-After: retryAfterSec`. */
export class QueueFullError extends Error {
  readonly retryAfterSec: number;
  constructor(retryAfterSec: number) {
    super(`generation queue full, retry in ${retryAfterSec} s`);
    this.name = 'QueueFullError';
    this.retryAfterSec = retryAfterSec;
  }
}

export interface JobContext {
  /**
   * Aborted when the last waiter of the running entry left. The job MUST then reject promptly:
   * the slot stays busy until it settles (or `abortGraceMs` passes and the queue gives up on it).
   */
  signal: AbortSignal;
  /** Re-key the running entry: it is joinable only under `key` from now on; when another entry owns `key` the old keys are still retired and this entry has none. */
  alias(key: string): void;
}

export interface GenerationQueueOptions<T, U> {
  /** Distinct entries WAITING behind the running one. Default 4. */
  maxQueued?: number;
  /** Waiters that may share ONE entry (running or queued); a further joiner is refused like a full queue. Default 32. */
  maxWaiters?: number;
  /** Per waiter, synchronously when the job resolves (e.g. `shared.open()`). */
  fanOut: (value: T) => U;
  /** Once after all current waiters got their fanOut (e.g. `shared.close()`); also when nobody was left. */
  dispose: (value: T) => void;
  /** Clock in ms for Retry-After. Default performance.now. */
  now?: () => number;
  /** How long an aborted running job may take to settle before its slot is freed anyway. Default 30000. */
  abortGraceMs?: number;
  /** Timer for the grace period (unref'd, cancellable). Default setTimeout. */
  schedule?: (fn: () => void, ms: number) => { cancel(): void };
  /** Non-fatal problems: a throwing dispose, an aborted job that did not stop in time. */
  onError?: (err: unknown) => void;
}

const defaultSchedule = (fn: () => void, ms: number): { cancel(): void } => {
  const t = setTimeout(fn, ms);
  t.unref();
  return { cancel: () => clearTimeout(t) };
};

export interface GenerationQueue<T, U> {
  run(key: string, job: (ctx: JobContext) => Promise<T>, waiter?: { signal?: AbortSignal }): Promise<U>;
  stats(): { running: boolean; waiting: number; keys: number };
}

interface Waiter<U> {
  resolve: (u: U) => void;
  reject: (e: unknown) => void;
  cleanup: () => void;
}

interface Entry<T, U> {
  keys: Set<string>;
  waiters: Set<Waiter<U>>;
  job: (ctx: JobContext) => Promise<T>;
  controller: AbortController;
  /** The job's promise settled. */
  settled: boolean;
  /** The grace timer fired: the slot was freed while the job was still pending. */
  released: boolean;
  timer?: { cancel(): void };
  /** All waiters left: the entry no longer owns its keys. */
  abandoned: boolean;
}

function abortError(): Error {
  return new DOMException('The operation was aborted', 'AbortError');
}

export function createGenerationQueue<T, U>(opts: GenerationQueueOptions<T, U>): GenerationQueue<T, U> {
  const maxQueued = opts.maxQueued ?? 4;
  const maxWaiters = opts.maxWaiters ?? 32;
  const now = opts.now ?? (() => performance.now());
  const graceMs = opts.abortGraceMs ?? 30_000;
  const schedule = opts.schedule ?? defaultSchedule;
  const onError = (err: unknown): void => {
    try {
      opts.onError?.(err);
    } catch {
      // ignore
    }
  };
  const map = new Map<string, Entry<T, U>>();
  const waiting: Entry<T, U>[] = [];
  let current: Entry<T, U> | undefined;
  let lastDurationMs: number | undefined;

  const retryAfter = (): number => {
    if (lastDurationMs === undefined) return 5;
    const sec = Math.ceil((lastDurationMs / 1000) * (waiting.length + 1));
    return Math.min(60, Math.max(1, sec));
  };

  const dropKeys = (e: Entry<T, U>): void => {
    for (const k of e.keys) if (map.get(k) === e) map.delete(k);
  };

  const startNext = (): void => {
    if (current) return;
    const e = waiting.shift();
    if (e) start(e);
  };

  const start = (e: Entry<T, U>): void => {
    current = e;
    const t0 = now();
    let p: Promise<T>;
    try {
      p = Promise.resolve(
        e.job({
          signal: e.controller.signal,
          alias: (k) => {
            if (current !== e || e.settled || e.abandoned || e.keys.has(k)) return;
            // The entry now produces what `k` names, so it stays joinable only under `k`: a later request for the OLD key
            // (an A -> B -> A flip of the data) must start its own run, not join one that makes B. Its waiters stay attached.
            // When another entry owns `k` that mapping is left alone and this entry is then joinable under no key.
            dropKeys(e);
            e.keys.clear();
            if (!map.has(k)) {
              e.keys.add(k);
              map.set(k, e);
            }
          },
        }),
      );
    } catch (err) {
      p = Promise.reject(err);
    }
    // Bookkeeping first (keys, slot, duration), then the waiters, then the next job: no
    // microtask gap in which stats() or a new request sees the finished entry.
    const settle = (ok: boolean): Waiter<U>[] => {
      e.settled = true;
      e.timer?.cancel();
      if (e.released) return []; // the slot and keys were given up already
      if (ok && !e.abandoned) lastDurationMs = Math.max(0, now() - t0);
      dropKeys(e);
      current = undefined;
      const ws = [...e.waiters];
      e.waiters.clear();
      for (const w of ws) w.cleanup();
      return ws;
    };
    p.then(
      (value) => {
        for (const w of settle(true)) {
          try {
            w.resolve(opts.fanOut(value));
          } catch (err) {
            w.reject(err);
          }
        }
        try {
          opts.dispose(value);
        } catch (err) {
          onError(err);
        }
        startNext();
      },
      (err) => {
        for (const w of settle(false)) w.reject(err);
        startNext();
      },
    );
  };

  const detach = (e: Entry<T, U>, w: Waiter<U>): void => {
    if (!e.waiters.delete(w)) return;
    w.cleanup();
    if (e.waiters.size > 0) return;
    e.abandoned = true;
    dropKeys(e);
    if (current === e) {
      e.controller.abort();
      e.timer = schedule(() => {
        if (e.settled) return;
        e.released = true;
        if (current === e) current = undefined;
        onError(new Error(`aborted generation did not stop within ${graceMs} ms`));
        startNext();
      }, graceMs);
    } else {
      const i = waiting.indexOf(e);
      if (i >= 0) waiting.splice(i, 1);
    }
  };

  return {
    run(key, job, waiter) {
      const signal = waiter?.signal;
      if (signal?.aborted) return Promise.reject(abortError());
      let e = map.get(key);
      if (!e) {
        if ((current || waiting.length > 0) && waiting.length >= maxQueued) return Promise.reject(new QueueFullError(retryAfter()));
        e = {
          keys: new Set([key]),
          waiters: new Set(),
          job,
          controller: new AbortController(),
          settled: false,
          released: false,
          abandoned: false,
        };
        map.set(key, e);
        const entry = e;
        const w = attach(entry, signal);
        if (current || waiting.length > 0) waiting.push(entry);
        else start(entry);
        return w;
      }
      if (e.waiters.size >= maxWaiters) return Promise.reject(new QueueFullError(retryAfter()));
      return attach(e, signal);
    },
    stats: () => ({ running: current !== undefined, waiting: waiting.length, keys: map.size }),
  };

  function attach(e: Entry<T, U>, signal: AbortSignal | undefined): Promise<U> {
    return new Promise<U>((resolve, reject) => {
      const w: Waiter<U> = { resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
      const onAbort = (): void => {
        if (!e.waiters.has(w)) return;
        detach(e, w);
        reject(abortError());
      };
      e.waiters.add(w);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
