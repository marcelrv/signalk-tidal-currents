// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * A reused answer-buffer pool for the S-111 samplers (`alloc` option). Freeing and re-allocating the 10-30 MB
 * answer arrays on every request ratchets glibc's mmap threshold, so RSS grows burst after burst; one slab, reused
 * by one generation at a time and dropped after an idle period, avoids that without a long-lived cache.
 * Imported only by the /s111 module (S-100 lazy, never at plugin start).
 */

import { S100_DEFAULT_BUDGET } from './s100Sample.js';

export interface AnswerLease {
  /** A NaN-filled `Float32Array` of exactly length `n`, valid until `release()`. */
  alloc(n: number): Float32Array;
  /** Ends the lease (idempotent); the arrays handed out must not be used afterwards. */
  release(): void;
}

export interface AnswerPoolStats {
  /** Floats in the current slab (0 = none). */
  capacity: number;
  leased: boolean;
  /** Allocations that did not come from the slab, in total. */
  standaloneAllocs: number;
}

export interface AnswerPool {
  lease(): AnswerLease;
  stats(): AnswerPoolStats;
}

export interface AnswerPoolOptions {
  /** Drop the slab this long after the last release (default 60 000). */
  idleMs?: number;
  /** Largest slab in floats (default 2 x {@link S100_DEFAULT_BUDGET}: speed + direction of a full budget). */
  maxFloats?: number;
  /** Smallest slab in floats (default 1 Mi). */
  minFloats?: number;
  /** Timer factory, for tests (default `setTimeout` + `unref`). */
  schedule?: (fn: () => void, ms: number) => { cancel(): void };
}

const defaultSchedule = (fn: () => void, ms: number): { cancel(): void } => {
  const t = setTimeout(fn, ms);
  t.unref();
  return { cancel: () => clearTimeout(t) };
};

const nextPow2 = (n: number): number => {
  let p = 1;
  while (p < n) p *= 2;
  return p;
};

export function createAnswerPool(opts: AnswerPoolOptions = {}): AnswerPool {
  const idleMs = opts.idleMs ?? 60_000;
  const minFloats = opts.minFloats ?? 1 << 20;
  const maxFloats = opts.maxFloats ?? 2 * S100_DEFAULT_BUDGET;
  const schedule = opts.schedule ?? defaultSchedule;

  let slab: Float32Array | null = null;
  let leased = false;
  let standaloneAllocs = 0;
  let idle: { cancel(): void } | null = null;

  return {
    lease(): AnswerLease {
      if (leased) throw new Error('answer pool: a lease is already open');
      leased = true;
      idle?.cancel();
      idle = null;
      const mySlab = slab;
      let offset = 0;
      let requested = 0;
      let done = false;
      return {
        alloc(n: number): Float32Array {
          if (done) throw new Error('answer pool: lease released');
          requested += n;
          if (mySlab && offset + n <= mySlab.length) {
            const out = mySlab.subarray(offset, offset + n);
            offset += n;
            return out.fill(NaN);
          }
          standaloneAllocs++;
          return new Float32Array(n).fill(NaN);
        },
        release(): void {
          if (done) return;
          done = true;
          leased = false;
          const have = mySlab ? mySlab.length : 0;
          if (requested > have) {
            const want = Math.min(maxFloats, Math.max(minFloats, nextPow2(requested)));
            if (want > have) slab = new Float32Array(want);
          }
          if (slab) {
            idle = schedule(() => {
              idle = null;
              if (!leased) slab = null;
            }, idleMs);
          }
        },
      };
    },
    stats: () => ({ capacity: slab ? slab.length : 0, leased, standaloneAllocs }),
  };
}
