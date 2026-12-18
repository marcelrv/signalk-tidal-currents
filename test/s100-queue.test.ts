// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** The generation queue (src/s100Queue.ts). Deferred promises and an injected clock only. */

import { strict as assert } from 'node:assert';
import { getEventListeners } from 'node:events';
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
  advance(0);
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

test('alias: re-keys the running entry; its key is removed on settle', async () => {
  const { q } = setup();
  const d = deferred();
  let alias!: (k: string) => void;
  const p1 = q.run('old', (ctx) => ((alias = ctx.alias), d.promise));
  const dOther = deferred();
  const pOther = q.run('other', () => dOther.promise);
  alias('new');
  assert.equal(q.stats().keys, 2, "'old' was dropped, 'new' and 'other' remain");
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

test('alias after settle or from an abandoned job is ignored', async () => {
  const { q } = setup();
  let alias!: (k: string) => void;
  const p = q.run('a', (ctx) => ((alias = ctx.alias), Promise.resolve('A')));
  await p;
  alias('late');
  assert.equal(q.stats().keys, 0);
  const p2 = q.run('late', () => Promise.resolve('L'));
  assert.match(await p2, /^L#/);

  const d = deferred();
  const ac = new AbortController();
  const pb = q.run('b', (ctx) => ((alias = ctx.alias), d.promise), { signal: ac.signal });
  ac.abort();
  await assert.rejects(pb, { name: 'AbortError' });
  alias('ghost');
  assert.equal(q.stats().keys, 0);
  d.resolve('B');
  await tick();
  assert.equal(q.stats().keys, 0);
});

test('an aborted job that never settles is given up after the grace period', async () => {
  const sch = fakeScheduler();
  const errors: unknown[] = [];
  const disposed: string[] = [];
  const q = createGenerationQueue<string, string>({
    fanOut: (v) => v,
    dispose: (v) => void disposed.push(v),
    abortGraceMs: 1234,
    schedule: sch.schedule,
    onError: (e) => void errors.push(e),
  });
  assert.equal(sch.timers.length, 0);
  const stuck = deferred();
  const ac = new AbortController();
  const p1 = q.run('a', () => stuck.promise, { signal: ac.signal });
  const p2 = q.run('b', () => Promise.resolve('B'));
  assert.equal(sch.timers.length, 0);
  ac.abort();
  await assert.rejects(p1, { name: 'AbortError' });
  assert.equal(sch.pending().length, 1);
  assert.equal(sch.timers[0].ms, 1234);
  sch.fire(sch.timers[0]);
  assert.equal(await p2, 'B');
  assert.equal(errors.length, 1);
  assert.match((errors[0] as Error).message, /did not stop within 1234 ms/);
  // the late settle touches nothing, a late value is disposed
  const d3 = deferred();
  const p3 = q.run('c', () => d3.promise);
  stuck.resolve('LATE');
  await tick();
  assert.deepEqual(disposed, ['B', 'LATE']);
  assert.deepEqual(q.stats(), { running: true, waiting: 0, keys: 1 });
  d3.resolve('C');
  assert.equal(await p3, 'C');
});

test('the grace timer is cancelled when the job settles first', async () => {
  const sch = fakeScheduler();
  const q = createGenerationQueue<string, string>({ fanOut: (v) => v, dispose: () => undefined, schedule: sch.schedule });
  const d = deferred();
  const ac = new AbortController();
  const p = q.run('a', () => d.promise, { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, { name: 'AbortError' });
  d.reject(new Error('aborted'));
  await tick();
  assert.equal(sch.pending().length, 0);
  assert.equal(sch.timers[0].cancelled, true);
});

test('Retry-After uses only resolved, non-abandoned jobs', async () => {
  const { q, advance } = setup(1);
  const d = deferred();
  const p = q.run('a', () => d.promise);
  advance(10_000);
  d.reject(new Error('fast fail'));
  await assert.rejects(p);
  // no resolved job yet: still the 5 s default
  const d2 = deferred();
  const p2 = q.run('b', () => d2.promise);
  const p3 = q.run('c', () => deferred().promise);
  p3.catch(() => undefined);
  await assert.rejects(
    q.run('d', () => assert.fail('x')),
    (e: unknown) => e instanceof QueueFullError && e.retryAfterSec === 5,
  );
  advance(3000);
  d2.resolve('r');
  await p2;
  const p4 = q.run('e', () => deferred().promise);
  p4.catch(() => undefined);
  await assert.rejects(
    q.run('f', () => assert.fail('x')),
    (e: unknown) => e instanceof QueueFullError && e.retryAfterSec === 6,
  );
});

test('a reentrant run() from fanOut does not jump the FIFO', async () => {
  const order: string[] = [];
  let reentrant: Promise<string> | undefined;
  const q: ReturnType<typeof createGenerationQueue<string, string>> = createGenerationQueue<string, string>({
    fanOut: (v) => {
      if (v === 'A') reentrant = q.run('r', () => (order.push('r'), Promise.resolve('R')));
      return v;
    },
    dispose: () => undefined,
  });
  const da = deferred();
  const pa = q.run('a', () => (order.push('a'), da.promise));
  const pb = q.run('b', () => (order.push('b'), Promise.resolve('B')));
  da.resolve('A');
  await Promise.all([pa, pb, reentrant]);
  assert.deepEqual(order, ['a', 'b', 'r']);
});

test('a throwing dispose goes to onError and does not wedge the queue', async () => {
  const errors: unknown[] = [];
  const q = createGenerationQueue<string, string>({
    fanOut: (v) => v,
    dispose: () => {
      throw new Error('dispose failed');
    },
    onError: (e) => void errors.push(e),
  });
  assert.equal(await q.run('a', () => Promise.resolve('A')), 'A');
  assert.equal(await q.run('b', () => Promise.resolve('B')), 'B');
  assert.equal(errors.length, 2);
});

test('abort listeners are removed after resolve and after a sibling aborts', async () => {
  const { q } = setup();
  const long = new AbortController();
  const d = deferred();
  const p1 = q.run('a', () => d.promise, { signal: long.signal });
  const sibling = new AbortController();
  const p2 = q.run('a', () => assert.fail('join'), { signal: sibling.signal });
  assert.equal(getEventListeners(long.signal, 'abort').length, 1);
  sibling.abort();
  await assert.rejects(p2, { name: 'AbortError' });
  assert.equal(getEventListeners(sibling.signal, 'abort').length, 0);
  d.resolve('V');
  await p1;
  assert.equal(getEventListeners(long.signal, 'abort').length, 0);
  // rejection path too
  const d2 = deferred();
  const p3 = q.run('b', () => d2.promise, { signal: long.signal });
  d2.reject(new Error('x'));
  await assert.rejects(p3);
  assert.equal(getEventListeners(long.signal, 'abort').length, 0);
});

test('maxWaiters: a joiner beyond the cap is refused like a full queue; a leaving waiter frees a place', async () => {
  const q = createGenerationQueue<string, string>({ maxWaiters: 3, fanOut: (v) => v, dispose: () => undefined });
  const d = deferred();
  const ac = new AbortController();
  const job = () => d.promise;
  const ps = [q.run('k', job), q.run('k', job, { signal: ac.signal }), q.run('k', job)];
  await assert.rejects(q.run('k', job), (e: unknown) => e instanceof QueueFullError && e.retryAfterSec === 5);
  ac.abort();
  await assert.rejects(ps[1], { name: 'AbortError' });
  const again = q.run('k', job); // a place is free again
  d.resolve('X');
  assert.deepEqual(await Promise.all([ps[0], ps[2], again]), ['X', 'X', 'X']);
});

test('alias ABA: after A -> B the old key A no longer joins the run that makes B', async () => {
  const { q } = setup();
  const dRun = deferred();
  let alias!: (k: string) => void;
  const waiter = q.run('A', (ctx) => ((alias = ctx.alias), dRun.promise));
  alias('B'); // the data changed while it waited: the job makes what B names
  const dNew = deferred();
  let started = 0;
  const fresh = q.run('A', () => (started++, dNew.promise)); // data flipped back: A is a different answer than the running one
  assert.equal(q.stats().waiting, 1, 'a separate queued entry');
  const joinB = q.run('B', () => assert.fail('B joins the running entry'));
  dRun.resolve('made-B');
  assert.match(await waiter, /^made-B#/);
  assert.match(await joinB, /^made-B#/);
  await tick();
  assert.equal(started, 1);
  dNew.resolve('made-A');
  assert.match(await fresh, /^made-A#/);
});

test('alias to a key another entry owns: the old key is still retired, the other mapping stays, nothing joins the re-keyed run', async () => {
  const { q } = setup();
  const dA = deferred();
  let alias!: (k: string) => void;
  const first = q.run('A', (ctx) => ((alias = ctx.alias), dA.promise));
  const dB = deferred();
  const owner = q.run('B', () => dB.promise); // queued: owns B
  alias('B'); // the running job now makes what B names, but another entry already owns B
  assert.equal(q.stats().keys, 1, "only the other entry's B is left");
  let started = 0;
  const again = q.run('A', () => (started++, Promise.resolve('fresh-A'))); // the data came back to A: must not join the run that makes B
  assert.equal(q.stats().waiting, 2);
  dA.resolve('made-B');
  assert.match(await first, /^made-B#/);
  dB.resolve('B');
  assert.match(await owner, /^B#/);
  assert.match(await again, /^fresh-A#/);
  assert.equal(started, 1);
  assert.equal(q.stats().keys, 0);
});
