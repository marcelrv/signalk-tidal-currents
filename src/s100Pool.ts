// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * A reused answer-buffer pool for the S-111 samplers (`alloc` option). Freeing and re-allocating the 10-30 MB
 * answer arrays on every request ratchets glibc's mmap threshold, so RSS grows burst after burst; one slab, reused
 * by one generation at a time and dropped after an idle period, avoids that without a long-lived cache.
 * Imported only by the /s111 module (S-100 lazy, never at plugin start).
 */

import { S100_DEFAULT_BUDGET } from './s100Sample.js';

/**
 * Slab size in floats: a full default budget of speeds plus directions, but never below 8.4 M floats (> 32 MiB).
 * 64-bit glibc raises its dynamic mmap threshold whenever it frees a mmapped chunk up to
 * DEFAULT_MMAP_THRESHOLD_MAX (32 MiB), after which later allocations of that size come from the brk heap and the
 * freed memory stays in the process. A chunk above 32 MiB does not move the threshold, so the slab (allocated once,
 * lazily, at this fixed size, never grown) stays mmapped and goes back to the OS when dropped. 64-bit-glibc
 * specific: 32-bit glibc caps the dynamic threshold at 512 KB, musl and macOS have no such ratchet; harmless there.
 * A fresh large typed array is zero-mapped, so only the pages `fill(NaN)` touches become resident.
 */
export const S100_ANSWER_SLAB_FLOATS = Math.max(2 * S100_DEFAULT_BUDGET, 8_400_000);

export interface AnswerLease {
  /** A NaN-filled `Float32Array` of exactly length `n`, valid until `release()`. */
  alloc(n: number): Float32Array;
  /**
   * Ends the lease (idempotent); every array handed out is invalid afterwards, and so is everything that views them
   * (the `S111Data` step arrays). ALWAYS call it in a `finally`, also when the sampler throws (abort, no values,
   * mixed depth). Never allocates or throws.
   */
  release(): void;
}

export interface AnswerPoolStats {
  /** Floats in the current slab (0 = none allocated). */
  capacity: number;
  leased: boolean;
  /** Allocations that did not come from the slab, in total (cumulative). */
  standaloneAllocs: number;
}

export interface AnswerPool {
  /** One pooled lease at a time; while one is open, further leases degrade to plain allocation (counted in stats). */
  lease(): AnswerLease;
  stats(): AnswerPoolStats;
}

export interface AnswerPoolOptions {
  /** Drop the slab this long after the last release (default 60 000). */
  idleMs?: number;
  /** @internal Slab size in floats (default {@link S100_ANSWER_SLAB_FLOATS}); tests only. */
  slabFloats?: number;
  /** Timer factory, for tests (default `setTimeout` + `unref`). */
  schedule?: (fn: () => void, ms: number) => { cancel(): void };
}

const defaultSchedule = (fn: () => void, ms: number): { cancel(): void } => {
  const t = setTimeout(fn, ms);
  t.unref();
  return { cancel: () => clearTimeout(t) };
};

const EMPTY = new Float32Array(0);

export function createAnswerPool(opts: AnswerPoolOptions = {}): AnswerPool {
  const idleMs = opts.idleMs ?? 60_000;
  const slabFloats = opts.slabFloats ?? S100_ANSWER_SLAB_FLOATS;
  const schedule = opts.schedule ?? defaultSchedule;

  let slab: Float32Array | null = null;
  let leased = false;
  let standaloneAllocs = 0;
  let idle: { cancel(): void } | null = null;

  const standalone = (n: number): Float32Array => {
    standaloneAllocs++;
    return new Float32Array(n).fill(NaN);
  };

  return {
    lease(): AnswerLease {
      if (leased) {
        // A caller bug (two generations at once) degrades to plain allocation instead of wedging the pool.
        return {
          alloc: (n) => (n === 0 ? EMPTY : standalone(n)),
          release() {},
        };
      }
      leased = true;
      idle?.cancel();
      idle = null;
      let mySlab: Float32Array | null = slab;
      let offset = 0;
      let done = false;
      let slabTried = false;
      return {
        alloc(n: number): Float32Array {
          if (done) throw new Error('answer pool: lease released');
          if (n === 0) return EMPTY;
          // Create the slab at most once per lease, and only for a request that fits it (an oversized one goes
          // standalone without allocating the slab). `slab` is null here only when `mySlab` is, as no other pooled
          // lease can create it meanwhile.
          if (!mySlab && !slabTried && n <= slabFloats) {
            slabTried = true;
            try {
              slab = mySlab = new Float32Array(slabFloats);
            } catch {
              // out of memory: plain allocation for the rest of this lease
            }
          }
          if (mySlab && offset + n <= mySlab.length) {
            const out = mySlab.subarray(offset, offset + n);
            offset += n;
            return out.fill(NaN);
          }
          return standalone(n);
        },
        release(): void {
          if (done) return;
          done = true;
          leased = false;
          mySlab = null;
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
