// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** The answer-buffer pool (src/s100Pool.ts). Fake scheduler: no real timers, no sleeps. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { createAnswerPool } from '../dist/s100Pool.js';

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

test('slices are NaN-filled and disjoint; a reused slab is NaN again on the next lease', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ minFloats: 64, maxFloats: 1024, schedule: s.schedule });
  let lease = pool.lease();
  lease.alloc(10).fill(1); // first lease: no slab yet, standalone, requested 10 -> slab 64
  lease.release();
  assert.equal(pool.stats().capacity, 64);
  lease = pool.lease();
  const a = lease.alloc(20);
  const b = lease.alloc(20);
  assert.equal(a.length, 20);
  assert.ok(allNaN(a) && allNaN(b));
  a.fill(7);
  assert.ok(allNaN(b), 'writing one slice leaves the next untouched');
  b.fill(9);
  assert.ok(a.every((x) => x === 7));
  assert.equal(pool.stats().standaloneAllocs, 1);
  lease.release();
  lease = pool.lease();
  const c = lease.alloc(40);
  assert.ok(allNaN(c));
  assert.equal(pool.stats().standaloneAllocs, 1);
  lease.release();
});

test('a second concurrent lease throws; after release a new one works; release is idempotent', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ minFloats: 8, schedule: s.schedule });
  const l1 = pool.lease();
  assert.throws(() => pool.lease(), /lease/);
  assert.equal(pool.stats().leased, true);
  l1.alloc(100);
  l1.release();
  l1.release();
  assert.equal(pool.stats().leased, false);
  assert.equal(s.timers.length, 1, 'the second release scheduled nothing');
  const l2 = pool.lease();
  l1.release(); // a stale lease cannot end the new one
  assert.equal(pool.stats().leased, true);
  assert.throws(() => l2.alloc(1) && pool.lease(), /lease/);
  l2.release();
});

test('overflow is standalone, grows the slab for the next lease: power of two, min and max respected', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ minFloats: 64, maxFloats: 512, schedule: s.schedule });
  let lease = pool.lease();
  const x = lease.alloc(5);
  assert.equal(x.length, 5);
  assert.ok(allNaN(x));
  lease.release();
  assert.equal(pool.stats().capacity, 64, 'at least minFloats');
  lease = pool.lease();
  lease.alloc(60);
  const over = lease.alloc(70); // does not fit the remaining 4
  assert.equal(over.length, 70);
  assert.ok(allNaN(over));
  assert.equal(pool.stats().capacity, 64, 'never grown while in use');
  assert.equal(pool.stats().standaloneAllocs, 2);
  lease.release();
  assert.equal(pool.stats().capacity, 256, 'next power of two >= 130');
  lease = pool.lease();
  lease.alloc(100_000);
  lease.release();
  assert.equal(pool.stats().capacity, 512, 'capped at maxFloats');
  lease = pool.lease();
  const huge = lease.alloc(100_000);
  assert.equal(huge.length, 100_000);
  assert.ok(allNaN(huge.subarray(0, 100)));
  lease.release();
  assert.equal(pool.stats().capacity, 512);
});

test('idle: the drop fires after idleMs, a new lease cancels it, no timer before the first lease or after the drop', () => {
  const s = fakeScheduler();
  const pool = createAnswerPool({ idleMs: 1234, minFloats: 16, schedule: s.schedule });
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
  lease.alloc(8);
  assert.equal(pool.stats().standaloneAllocs >= 2, true, 'after the drop the next lease starts without a slab');
  lease.release();
  assert.equal(pool.stats().capacity, 16);
});
