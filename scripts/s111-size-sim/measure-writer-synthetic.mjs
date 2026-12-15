// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0
//
// Writer sizes on full-mantissa synthetic data, plus process memory around the
// writer child (docs/s100-bench.md, "Writer"). Linux only (reads /proc).
//
//   npm run build && node --expose-gc scripts/s111-size-sim/measure-writer-synthetic.mjs
//
// Rows: (1) 2535 stations x 337 steps (the Philippines 4x4 degree box shape),
// smooth tidal-like u/v, float32 with the full mantissa; (2) a GRIB-like grid,
// 160 x 120 nodes x 73 hourly steps, 30 % land (NaN). Each is written with the
// default precision and with `precision: null` (no rounding). Memory: parent
// RSS before the first call, after the child is up, peak during jobs (VmHWM),
// the child's RSS and peak, and the parent's RSS after the idle kill + GC.
import fs from 'node:fs';

const { writeS111File, s100WriterTestHooks: hooks } = await import(new URL('../../dist/s100Writer.js', import.meta.url));

const status = (pid, key) => {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'));
    return m ? Math.round(Number(m[1]) / 1024) : NaN;
  } catch {
    return NaN;
  }
};
const parentRss = () => status('self', 'VmRSS');
const parentHwm = () => status('self', 'VmHWM');
const gc = () => globalThis.gc?.();

function field(nodes, steps, landFraction, seed) {
  const speeds = [];
  const dirs = [];
  for (let t = 0; t < steps; t++) {
    const s = new Float32Array(nodes);
    const d = new Float32Array(nodes);
    for (let i = 0; i < nodes; i++) {
      const ph = (t / 12.42) * 2 * Math.PI + i * 0.013 + seed;
      const u = 1.3 * Math.sin(ph) * (1 + 0.3 * Math.sin(i * 0.0071)) + 0.11 * Math.sin(ph * 2.05 + i);
      const v = 0.6 * Math.cos(ph + 0.4) + 0.07 * Math.sin(ph * 1.93 - i * 0.3);
      s[i] = Math.hypot(u, v);
      d[i] = ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
      if ((i * 2654435761) % 1000 < landFraction * 1000) ((s[i] = NaN), (d[i] = NaN));
    }
    speeds.push(s);
    dirs.push(d);
  }
  return { speeds, directions: dirs };
}

function stationsAnswer() {
  const n = 2535;
  const times = Array.from({ length: 337 }, (_, k) => Date.UTC(2027, 0, 1) + k * 1800_000);
  return {
    issued: Date.UTC(2027, 0, 1),
    layout: 'stations',
    instances: [
      {
        datasetId: 'syn:stations',
        dataDynamicity: 2,
        times,
        stations: {
          longitude: Float64Array.from({ length: n }, (_, i) => 122 + (i % 50) * 0.08),
          latitude: Float64Array.from({ length: n }, (_, i) => 8 + Math.floor(i / 50) * 0.08),
          ids: [],
        },
      },
    ],
    values: [field(n, 337, 0, 0)],
  };
}
function gribAnswer() {
  const columns = 160;
  const rows = 120;
  const times = Array.from({ length: 73 }, (_, k) => Date.UTC(2027, 0, 1) + k * 3600_000);
  return {
    issued: Date.UTC(2027, 0, 1),
    layout: 'grid',
    instances: [{ datasetId: 'syn:grib', dataDynamicity: 5, times, grid: { origin: [3, 51], spacing: [0.05, 0.05], columns, rows } }],
    values: [field(columns * rows, 73, 0.3, 1)],
  };
}

const mb = (b) => (b / 1e6).toFixed(2);
hooks.configure({ idleMs: 1500 });
const tinyAnswer = () => ({
  issued: 0,
  layout: 'grid',
  instances: [{ datasetId: 't', dataDynamicity: 2, times: [0], grid: { origin: [0, 0], spacing: [1, 1], columns: 2, rows: 1 } }],
  values: [{ speeds: [Float32Array.of(1, 2)], directions: [Float32Array.of(1, 2)] }],
});

// The test data is built before the baseline and reused (the writer copies, it does not consume),
// so the RSS figures show the writer's cost only.
const answers = [
  ['2535 stations x 337 steps, full mantissa', stationsAnswer()],
  ['GRIB-like grid 160x120 x 73 steps, 30 % NaN', gribAnswer()],
];
gc();
const rssBefore = parentRss();
console.log(`parent RSS before any call (test data resident): ${rssBefore} MB`);

let t = performance.now();
await writeS111File(tinyAnswer());
const cold = Math.round(performance.now() - t);
t = performance.now();
await writeS111File(tinyAnswer());
const warm = Math.round(performance.now() - t);
gc();
const pid = hooks.childPid();
console.log(`cold first call (fork + load + warm-up write): ${cold} ms; warm tiny call: ${warm} ms`);
console.log(`after the child is up: parent ${parentRss()} MB, child ${status(pid, 'VmRSS')} MB`);

for (const [name, data] of answers) {
  for (const [label, opts] of [
    ['default precision', {}],
    ['precision null (no rounding)', { precision: null }],
  ]) {
    t = performance.now();
    const bytes = await writeS111File(data, opts);
    console.log(`${name} / ${label}: ${mb(bytes.length)} MB, ${Math.round(performance.now() - t)} ms`);
  }
}
console.log(
  `peaks: parent VmHWM ${parentHwm()} MB (includes the resident test data), child VmHWM ${status(pid, 'VmHWM')} MB, child VmRSS ${status(pid, 'VmRSS')} MB`,
);

const deadline = Date.now() + 15_000;
while (hooks.stats().childAlive && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
await new Promise((r) => setTimeout(r, 200));
gc();
console.log(`child gone after idle kill: ${!hooks.stats().childAlive}; parent RSS after GC: ${parentRss()} MB (before: ${rssBefore} MB)`);
