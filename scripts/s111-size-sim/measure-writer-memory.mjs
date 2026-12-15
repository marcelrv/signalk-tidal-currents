// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0
//
// Does the writer leave memory behind in the PLUGIN process? Linux only (/proc).
//
//   npm run build
//   node scripts/s111-size-sim/measure-writer-memory.mjs            # the whole table
//   node scripts/s111-size-sim/measure-writer-memory.mjs <mode> <cycles>   # one run
//
// Method (a fresh process per row): build one 65 x 65 grid x 337 steps answer
// (speeds and directions as views on one shared buffer each, like the samplers
// do), take the baseline RSS, run <cycles> x 3 writes, kill the child, GC,
// wait 3 s, read the RSS. Modes: `control` (no writer), `concat`
// (writeS111File: the whole file in one buffer), `stream` (writeS111Stream
// consumed in chunks and discarded: nothing big is ever held here).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

// The measurement's own GCs; the writer finds its collector the same way (no --expose-gc needed).
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');
const rss = () => Math.round(Number(fs.readFileSync('/proc/self/status', 'utf8').match(/^VmRSS:\s+(\d+) kB/m)[1]) / 1024);
const [, , mode, cyclesArg] = process.argv;

if (!mode) {
  const self = fileURLToPath(import.meta.url);
  const rows = [];
  for (const env of [{}, { MALLOC_MMAP_THRESHOLD_: '131072' }]) {
    for (const m of ['control', 'concat', 'stream']) {
      for (const n of m === 'control' ? [1] : [1, 5, 20]) {
        const r = spawnSync(process.execPath, [self, m, String(n)], { env: { ...process.env, ...env }, encoding: 'utf8' });
        console.log(
          `${env.MALLOC_MMAP_THRESHOLD_ ? 'MMAP_THRESHOLD=128K' : 'default malloc    '} ${r.stdout.trim()}${r.stderr ? ' ERR ' + r.stderr : ''}`,
        );
      }
    }
  }
  process.exit(0);
}

const { writeS111File, writeS111Stream, s100WriterTestHooks: hooks } = await import(new URL('../../dist/s100Writer.js', import.meta.url));
const columns = 65;
const rows = 65;
const steps = 337;
const nodes = columns * rows;
const sp = new Float32Array(nodes * steps);
const dr = new Float32Array(nodes * steps);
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
const data = {
  issued: 0,
  layout: 'grid',
  instances: [
    {
      datasetId: 'm',
      dataDynamicity: 2,
      times: Array.from({ length: steps }, (_, k) => Date.UTC(2027, 0, 1) + k * 1800_000),
      grid: { origin: [0, 0], spacing: [0.0625, 0.0625], columns, rows },
    },
  ],
  values: [{ speeds: views(sp), directions: views(dr) }],
};

gc();
const before = rss();
let fileMb = 0;
let peakParent = before;
const sampler = setInterval(() => (peakParent = Math.max(peakParent, rss())), 20);
const t0 = performance.now();
if (mode !== 'control') {
  hooks.configure({ idleMs: 600_000 });
  for (let c = 0; c < Number(cyclesArg); c++) {
    for (let w = 0; w < 3; w++) {
      if (mode === 'concat') fileMb = (await writeS111File(data)).length / 1e6;
      else {
        const s = await writeS111Stream(data);
        let n = 0;
        for await (const chunk of s) n += chunk.length;
        fileMb = n / 1e6;
      }
    }
    await hooks.reset(); // kill the child, as the idle timer would
  }
}
const ms = Math.round(performance.now() - t0);
clearInterval(sampler);
gc();
await new Promise((r) => setTimeout(r, 3000));
gc();
console.log(
  `${mode.padEnd(7)} cycles=${String(cyclesArg).padEnd(2)} file ${fileMb.toFixed(1)} MB  RSS before ${before}  peak ${peakParent}  after ${rss()}  (${ms} ms)`,
);
