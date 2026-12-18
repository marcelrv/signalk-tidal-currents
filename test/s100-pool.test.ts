// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** The answer-buffer pool (src/s100Pool.ts). Fake scheduler: no real timers, no sleeps. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { S100_DEFAULT_BUDGET } from '../dist/s100Sample.js';
import { S100_ANSWER_SLAB_FLOATS, createAnswerPool } from '../dist/s100Pool.js';

function fakeScheduler() {
  const timers: { fn: () => void; ms: number; cancelled: boolean; fired: boolean }[] = [];
  return {
    timers,
    schedule: (fn: () => void, ms: number) => {
      const t = { fn, ms, cancelled: false, fired: false };
      timers.push(t);
      return { cancel: () => void (t.cancelled = true) };
    },
    pending: () => timers.filter((t) => !t.cancelled && !t.fired),
    fire: (t: (typeof timers)[number]) => {
      t.fired = true;
      t.fn();
    },
  };
}

const allNaN = (a: Float32Array) => a.every((x) => Number.isNaN(x));

test('the default capacity is above 32 MiB and covers a full budget of speeds and directions', () => {
  assert.ok(S100_ANSWER_SLAB_FLOATS * 4 > 32 * 1024 * 1024);
  assert.ok(S100_ANSWER_SLAB_FLOATS >= 2 * S100_DEFAULT_BUDGET);
});

test('the slab is allocated lazily at the first alloc, at one fixed size; slices are NaN-filled and disjoint', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ slabFloats: 64, schedule: s.schedule });
  assert.equal(pool.stats().capacity, 0);
  const lease = pool.lease();
  assert.equal(pool.stats().capacity, 0, 'lease() allocates nothing');
  const a = lease.alloc(20);
  assert.equal(pool.stats().capacity, 64);
  const b = lease.alloc(20);
  assert.equal(a.length, 20);
  assert.ok(allNaN(a) && allNaN(b));
  a.fill(7);
  assert.ok(allNaN(b), 'writing one slice leaves the next untouched');
  b.fill(9);
  assert.ok(a.every((x) => x === 7));
  assert.equal(pool.stats().standaloneAllocs, 0);
  lease.release();
});

test('a reused slab is NaN again on the next lease, with the same capacity', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ slabFloats: 64, schedule: s.schedule });
  let lease = pool.lease();
  lease.alloc(50).fill(1);
  lease.release();
  lease = pool.lease();
  const c = lease.alloc(50);
  assert.ok(allNaN(c));
  assert.equal(pool.stats().capacity, 64);
  assert.equal(pool.stats().standaloneAllocs, 0);
  lease.release();
});

test('overflow goes standalone, never grows the slab; alloc(0) is a shared empty array and not counted', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ slabFloats: 64, schedule: s.schedule });
  const lease = pool.lease();
  lease.alloc(60);
  const over = lease.alloc(10);
  assert.equal(over.length, 10);
  assert.ok(allNaN(over));
  const big = lease.alloc(1000);
  assert.equal(big.length, 1000);
  assert.ok(allNaN(big));
  assert.equal(pool.stats().standaloneAllocs, 2);
  assert.equal(lease.alloc(0).length, 0);
  assert.equal(lease.alloc(0), lease.alloc(0));
  assert.equal(pool.stats().standaloneAllocs, 2);
  lease.release();
  assert.equal(pool.stats().capacity, 64, 'fixed capacity');
});

test('a busy pool degrades: a second concurrent lease allocates plainly (counted) and does not disturb the first', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ slabFloats: 64, schedule: s.schedule });
  const l1 = pool.lease();
  const a = l1.alloc(10).fill(3);
  const l2 = pool.lease();
  assert.equal(pool.stats().leased, true);
  const b = l2.alloc(10);
  assert.ok(allNaN(b));
  assert.equal(pool.stats().standaloneAllocs, 1);
  l2.release();
  assert.equal(pool.stats().leased, true, 'the degraded lease does not end the pooled one');
  assert.ok(a.every((x) => x === 3));
  l1.release();
  l1.release();
  assert.equal(pool.stats().leased, false);
  assert.equal(s.timers.length, 1, 'only the first release scheduled the idle drop');
  const l3 = pool.lease();
  l1.release(); // a stale lease cannot end the new one
  assert.equal(pool.stats().leased, true);
  l3.release();
  assert.equal(pool.stats().leased, false);
});

test('release allocates nothing and a released lease refuses further allocs', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ slabFloats: 64, schedule: s.schedule });
  const lease = pool.lease();
  lease.release();
  assert.equal(pool.stats().capacity, 0, 'releasing a lease that never allocated creates no slab');
  assert.equal(s.timers.length, 0);
  assert.throws(() => lease.alloc(1), /released/);
});

test('idle: the drop fires after idleMs, a new lease cancels it, no timer before the first alloc or after the drop', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ idleMs: 1234, slabFloats: 16, schedule: s.schedule });
  assert.equal(s.timers.length, 0, 'no timer without a lease');
  let lease = pool.lease();
  assert.equal(s.timers.length, 0);
  lease.alloc(10);
  lease.release();
  assert.equal(s.pending().length, 1);
  assert.equal(s.timers[0].ms, 1234);
  assert.equal(pool.stats().capacity, 16);
  lease = pool.lease();
  assert.equal(s.pending().length, 0, 'a new lease cancels the pending drop');
  assert.equal(s.timers[0].cancelled, true);
  lease.alloc(5);
  lease.release();
  assert.equal(s.pending().length, 1);
  s.fire(s.pending()[0]);
  assert.equal(pool.stats().capacity, 0, 'the slab is dropped');
  assert.equal(s.pending().length, 0);
  lease = pool.lease();
  assert.equal(pool.stats().capacity, 0);
  lease.alloc(8);
  assert.equal(pool.stats().capacity, 16, 'allocated afresh, lazily');
  lease.release();
});

test('an oversized first alloc goes standalone without creating the slab; a later fitting one creates it', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ slabFloats: 64, schedule: s.schedule });
  const lease = pool.lease();
  const big = lease.alloc(65);
  assert.equal(big.length, 65);
  assert.ok(allNaN(big));
  assert.equal(pool.stats().capacity, 0);
  assert.equal(pool.stats().standaloneAllocs, 1);
  lease.alloc(10);
  assert.equal(pool.stats().capacity, 64);
  lease.release();
});

test('a failed slab allocation is tried once per lease and again on the next lease', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ slabFloats: 2 ** 53, schedule: s.schedule }); // not allocatable: RangeError
  let lease = pool.lease();
  assert.ok(allNaN(lease.alloc(8)));
  assert.ok(allNaN(lease.alloc(8)));
  assert.equal(pool.stats().capacity, 0);
  assert.equal(pool.stats().standaloneAllocs, 2);
  lease.release();
  assert.equal(s.timers.length, 0, 'no slab, no idle timer');
  lease = pool.lease();
  assert.ok(allNaN(lease.alloc(8)));
  assert.equal(pool.stats().standaloneAllocs, 3);
  lease.release();
});
