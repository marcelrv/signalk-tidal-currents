// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0
//
// Does the writer leave memory behind in the PLUGIN process? Linux only (/proc).
//
//   npm run build
//   node --expose-gc scripts/s111-size-sim/measure-writer-memory.mjs            # the whole table
//   node --expose-gc scripts/s111-size-sim/measure-writer-memory.mjs <mode> <cycles>   # one run
//
// Method (a fresh process per row): take the baseline RSS, then for <cycles> x 3 jobs build a FRESH
// 65 x 65 grid x 337 steps answer (speeds and directions as views on one new shared buffer each, like
// the samplers do per request), write it, drop it; kill the child after every 3; GC, wait 3 s, read the RSS. Modes: `control` (builds and drops the same answers, no writer), `concat`
// (writeS111File: the whole file in one buffer), `stream` (writeS111Stream
// consumed in chunks and discarded: nothing big is ever held here), `pool` (like `stream`, but the
// answer arrays come from a `createAnswerPool()` lease as in the /s111 endpoint: one reused slab, released after
// every job, dropped when the burst ends as the 60 s idle timer would).
//
// Compare default malloc with the pinned threshold:  MALLOC_MMAP_THRESHOLD_=131072 node --expose-gc <this file>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const gc = globalThis.gc; // the measurement's own GCs only; the plugin never calls GC (run with --expose-gc)
const rss = () => Math.round(Number(fs.readFileSync('/proc/self/status', 'utf8').match(/^VmRSS:\s+(\d+) kB/m)[1]) / 1024);
const [, , mode, cyclesArg] = process.argv;

if (!mode) {
  const self = fileURLToPath(import.meta.url);
  const rows = [];
  for (const env of [{}]) {
    // set MALLOC_MMAP_THRESHOLD_ in the environment to compare (the row label shows it)
    for (const m of ['control', 'concat', 'stream', 'pool']) {
      for (const n of [1, 5, 20]) {
        const childEnv = { ...process.env, ...env };
        const r = spawnSync(process.execPath, ['--expose-gc', self, m, String(n)], { env: childEnv, encoding: 'utf8' });
        console.log(
          `${childEnv.MALLOC_MMAP_THRESHOLD_ ? `MMAP_THRESHOLD=${childEnv.MALLOC_MMAP_THRESHOLD_}` : 'default malloc    '} ${r.stdout.trim()}${r.stderr ? ' ERR ' + r.stderr : ''}`,
        );
      }
    }
  }
  process.exit(0);
}

const { writeS111File, writeS111Stream, s100WriterTestHooks: hooks } = await import(new URL('../../dist/s100Writer.js', import.meta.url));
const { createAnswerPool } = await import(new URL('../../dist/s100Pool.js', import.meta.url));
// The pool's idle timer is replaced by a manual one: `dropIdle()` is "60 s without a request" between two bursts.
let idleFn;
const pool = createAnswerPool({
  schedule: (fn) => {
    idleFn = fn;
    return { cancel: () => (idleFn = undefined) };
  },
});
const dropIdle = () => {
  const f = idleFn;
  idleFn = undefined;
  f?.();
};
const columns = 65;
const rows = 65;
const steps = 337;
const nodes = columns * rows;
const times = Array.from({ length: steps }, (_, k) => Date.UTC(2027, 0, 1) + k * 1800_000);

/** A fresh answer, like the sampler builds per request: new shared buffers, one view per step. */
function makeAnswer(alloc = (n) => new Float32Array(n)) {
  const sp = alloc(nodes * steps);
  const dr = alloc(nodes * steps);
  for (let t = 0; t < steps; t++) {
    for (let i = 0; i < nodes; i++) {
      const ph = (t / 12.42) * 2 * Math.PI + i * 0.013;
      const u = 1.3 * Math.sin(ph) + 0.11 * Math.sin(ph * 2.05 + i);
      const v = 0.6 * Math.cos(ph + 0.4);
      sp[t * nodes + i] = Math.hypot(u, v);
      dr[t * nodes + i] = ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
    }
  }
  const views = (a) => Array.from({ length: steps }, (_, t) => a.subarray(t * nodes, (t + 1) * nodes));
  return {
    issued: 0,
    layout: 'grid',
    instances: [{ datasetId: 'm', dataDynamicity: 2, times, grid: { origin: [0, 0], spacing: [0.0625, 0.0625], columns, rows } }],
    values: [{ speeds: views(sp), directions: views(dr) }],
  };
}

gc();
const before = rss();
let fileMb = 0;
let peakParent = before;
const sampler = setInterval(() => (peakParent = Math.max(peakParent, rss())), 20);
const t0 = performance.now();
hooks.configure({ idleMs: 600_000 });
/** One request: a fresh answer, written, dropped. In its own function so no stale reference to the answer or the stream survives. */
async function oneJob() {
  if (mode === 'pool') {
    const lease = pool.lease();
    try {
      const st = await writeS111Stream(makeAnswer(lease.alloc));
      let n = 0;
      for await (const chunk of st) n += chunk.length;
      return n / 1e6;
    } finally {
      lease.release();
    }
  }
  const data = makeAnswer();
  if (mode === 'concat') return (await writeS111File(data)).length / 1e6;
  if (mode === 'stream') {
    const st = await writeS111Stream(data);
    let n = 0;
    for await (const chunk of st) n += chunk.length;
    return n / 1e6;
  }
  return 0;
}
for (let c = 0; c < Number(cyclesArg); c++) {
  for (let w = 0; w < 3; w++) fileMb = await oneJob();
  await hooks.reset(); // kill the child, as the idle timer would
  dropIdle(); // and the pool's slab
}
const ms = Math.round(performance.now() - t0);
clearInterval(sampler);
gc();
await new Promise((r) => setTimeout(r, 3000));
gc();
console.log(
  `${mode.padEnd(7)} cycles=${String(cyclesArg).padEnd(2)} file ${fileMb.toFixed(1)} MB  RSS before ${before}  peak ${peakParent}  after ${rss()}  (${ms} ms)`,
);
