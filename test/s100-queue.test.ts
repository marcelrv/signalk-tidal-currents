// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** The generation queue (src/s100Queue.ts). Deferred promises and an injected clock only. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { QueueFullError, createGenerationQueue } from '../dist/s100Queue.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T = string>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>((r) => setImmediate(r));

function setup(maxQueued?: number) {
  const disposed: string[] = [];
  let clock = 0;
  let n = 0;
  const q = createGenerationQueue<string, string>({
    maxQueued,
    fanOut: (v) => `${v}#${++n}`,
    dispose: (v) => void disposed.push(v),
    now: () => clock,
  });
  return { q, disposed, advance: (ms: number) => (clock += ms) };
}

test('one at a time, FIFO', async () => {
  const { q } = setup();
  const order: string[] = [];
  const d = { a: deferred(), b: deferred(), c: deferred() };
  const job = (k: 'a' | 'b' | 'c') => () => {
    order.push(k);
    return d[k].promise;
  };
  const pa = q.run('a', job('a'));
  const pb = q.run('b', job('b'));
  const pc = q.run('c', job('c'));
  assert.deepEqual(order, ['a']);
  assert.deepEqual(q.stats(), { running: true, waiting: 2, keys: 3 });
  d.a.resolve('A');
  await pa;
  assert.deepEqual(order, ['a', 'b']);
  d.b.resolve('B');
  await pb;
  assert.deepEqual(order, ['a', 'b', 'c']);
  d.c.resolve('C');
  await pc;
  assert.deepEqual(q.stats(), { running: false, waiting: 0, keys: 0 });
});

test('same key joins; each waiter gets its own fanOut; dispose once afterwards', async () => {
  const { q, disposed } = setup();
  const d = deferred();
  let calls = 0;
  const job = () => (calls++, d.promise);
  const p1 = q.run('k', job);
  const p2 = q.run('k', job);
  assert.equal(calls, 1);
  d.resolve('X');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.notEqual(r1, r2);
  assert.match(r1, /^X#\d$/);
  assert.match(r2, /^X#\d$/);
  assert.deepEqual(disposed, ['X']);
});

test('full queue: QueueFullError with Retry-After; joins never count', async () => {
  const { q, advance } = setup();
  const ds = [0, 1, 2, 3, 4].map(() => deferred());
  const ps = ds.map((d, i) => q.run(`k${i}`, () => d.promise)); // k0 running, k1..k4 waiting
  const joined = q.run('k4', () => assert.fail('must join'));
  await assert.rejects(
    q.run('k5', () => assert.fail('must not run')),
    (e: unknown) => e instanceof QueueFullError && e.retryAfterSec === 5,
  );
  advance(2000);
  ds[0].resolve('r');
  await ps[0];
  await tick();
  // k1 running, k2..k4 waiting: one slot free again
  const p5 = q.run('k5', () => deferred().promise);
  p5.catch(() => undefined);
  assert.equal(q.stats().waiting, 4);
  // last job took 2 s, 4 waiting + 1 -> 10 s
  await assert.rejects(
    q.run('k6', () => assert.fail('x')),
    (e: unknown) => e instanceof QueueFullError && e.retryAfterSec === 10,
  );
  ds[1].resolve('r');
  ds[2].resolve('r');
  ds[3].resolve('r');
  ds[4].resolve('r');
  await Promise.all([ps[1], ps[2], ps[3], ps[4], joined]);
});

test('Retry-After is clamped to 1..60 s', async () => {
  const { q, advance } = setup(1);
  const d = deferred();
  const p = q.run('a', () => d.promise);
  advance(1);
  d.resolve('r');
  await p;
  await tick();
  const d2 = deferred();
  const p2 = q.run('b', () => d2.promise);
  const p3 = q.run('c', () => deferred().promise);
  p3.catch(() => undefined);
  await assert.rejects(
    q.run('d', () => assert.fail('x')),
    (e: unknown) => e instanceof QueueFullError && e.retryAfterSec === 1,
  );
  advance(100_000);
  d2.resolve('r');
  await p2;
  await tick();
  // c is running now, nothing waiting: fill the slot, then overflow
  const p4 = q.run('e', () => deferred().promise);
  p4.catch(() => undefined);
  await assert.rejects(
    q.run('f', () => assert.fail('x')),
    (e: unknown) => e instanceof QueueFullError && e.retryAfterSec === 60,
  );
});

test('one of two waiters aborting rejects only it', async () => {
  const { q } = setup();
  const d = deferred();
  const ac = new AbortController();
  const p1 = q.run('k', () => d.promise, { signal: ac.signal });
  const p2 = q.run('k', () => assert.fail('join'));
  ac.abort();
  await assert.rejects(p1, { name: 'AbortError' });
  d.resolve('V');
  assert.match(await p2, /^V#/);
});

test('an already aborted signal rejects without starting', async () => {
  const { q } = setup();
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    q.run('k', () => assert.fail('x'), { signal: ac.signal }),
    { name: 'AbortError' },
  );
  assert.equal(q.stats().keys, 0);
});

test('all waiters of a queued entry aborting removes it', async () => {
  const { q } = setup();
  const order: string[] = [];
  const da = deferred();
  const pa = q.run('a', () => (order.push('a'), da.promise));
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const pb1 = q.run('b', () => (order.push('b'), deferred().promise), { signal: ac1.signal });
  const pb2 = q.run('b', () => assert.fail('join'), { signal: ac2.signal });
  const pc = q.run('c', () => (order.push('c'), Promise.resolve('C')));
  ac1.abort();
  assert.equal(q.stats().waiting, 2);
  ac2.abort();
  await assert.rejects(pb1, { name: 'AbortError' });
  await assert.rejects(pb2, { name: 'AbortError' });
  assert.deepEqual(q.stats(), { running: true, waiting: 1, keys: 2 });
  da.resolve('A');
  await pa;
  assert.match(await pc, /^C#/);
  assert.deepEqual(order, ['a', 'c']);
});

test('all waiters of a running entry aborting aborts the job; a late result is disposed', async () => {
  const { q, disposed } = setup();
  const d = deferred();
  let jobSignal!: AbortSignal;
  const ac = new AbortController();
  const p = q.run(
    'k',
    ({ signal }) => {
      jobSignal = signal;
      return d.promise;
    },
    { signal: ac.signal },
  );
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  assert.equal(jobSignal.aborted, true);
  assert.equal(q.stats().keys, 0);
  assert.equal(q.stats().running, true);
  // a new request for the same key queues a fresh run instead of joining the aborted one
  const d2 = deferred();
  const p2 = q.run('k', () => d2.promise);
  assert.equal(q.stats().waiting, 1);
  d.resolve('LATE');
  await tick();
  assert.deepEqual(disposed, ['LATE']);
  d2.resolve('NEW');
  assert.match(await p2, /^NEW#/);
  assert.deepEqual(q.stats(), { running: false, waiting: 0, keys: 0 });
});

test('job rejection rejects all waiters, removes keys and the queue continues', async () => {
  const { q } = setup();
  const d = deferred();
  const p1 = q.run('a', () => d.promise);
  const p2 = q.run('a', () => assert.fail('join'));
  const pb = q.run('b', () => Promise.resolve('B'));
  const boom = new Error('boom');
  d.reject(boom);
  await assert.rejects(p1, boom);
  await assert.rejects(p2, boom);
  assert.match(await pb, /^B#/);
  assert.deepEqual(q.stats(), { running: false, waiting: 0, keys: 0 });
});

test('synchronous throw in job is a rejection and does not wedge the queue', async () => {
  const { q } = setup();
  const boom = new Error('sync');
  const p1 = q.run('a', () => {
    throw boom;
  });
  const p2 = q.run('b', () => Promise.resolve('B'));
  await assert.rejects(p1, boom);
  assert.match(await p2, /^B#/);
  assert.equal(q.stats().keys, 0);
});

test('alias: joins the running entry; all keys removed on settle; taken alias ignored', async () => {
  const { q } = setup();
  const d = deferred();
  let alias!: (k: string) => void;
  const p1 = q.run('old', (ctx) => ((alias = ctx.alias), d.promise));
  const dOther = deferred();
  const pOther = q.run('other', () => dOther.promise);
  alias('new');
  alias('old'); // own key: ignored
  alias('other'); // owned by another entry: ignored
  assert.equal(q.stats().keys, 3);
  const p2 = q.run('new', () => assert.fail('join'));
  const p3 = q.run('other', () => assert.fail('join other'));
  d.resolve('V');
  assert.match(await p1, /^V#/);
  assert.match(await p2, /^V#/);
  assert.equal(q.stats().keys, 1); // only 'other', now running
  dOther.resolve('O');
  assert.match(await pOther, /^O#/);
  assert.match(await p3, /^O#/);
  assert.equal(q.stats().keys, 0);
});

test('fanOut throwing rejects only that waiter; dispose is still called', async () => {
  const disposed: string[] = [];
  let n = 0;
  const q = createGenerationQueue<string, string>({
    fanOut: (v) => {
      if (++n === 1) throw new Error('open failed');
      return v;
    },
    dispose: (v) => void disposed.push(v),
  });
  const d = deferred();
  const p1 = q.run('k', () => d.promise);
  const p2 = q.run('k', () => assert.fail('join'));
  d.resolve('V');
  await assert.rejects(p1, /open failed/);
  assert.equal(await p2, 'V');
  assert.deepEqual(disposed, ['V']);
});
