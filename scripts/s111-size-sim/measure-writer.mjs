// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0
//
// Real-writer size/time measurement (docs/s100-bench.md, "Writer"): predicts
// every UTCEF current station inside a bbox with the plugin's own predictor,
// then writes the result through src/s100Writer.ts (child process + @dirkwa/s-100)
// as a grid (stations on a regular lattice) or as stations, at the default
// precision and, for comparison, with `precision: null` (no rounding in the writer). NOTE: the
// plugin's `utcefSampleAt` already rounds to 0.01 kn / 0.1 degree, so the null-precision column is
// NOT full-mantissa data; see measure-writer-synthetic.mjs for that.
//
// Needs `npm run build` and the dataset (router-data). Usage:
//   node scripts/s111-size-sim/measure-writer.mjs <file.utcef> <days> <stepMin> <w,s,e,n> <grid|stations>
import fs from 'node:fs';
import zlib from 'node:zlib';

const { parseUtcef, utcefSampleAt } = await import(new URL('../../dist/utcef.js', import.meta.url));
const { writeS111File, s100WriterTestHooks } = await import(new URL('../../dist/s100Writer.js', import.meta.url));

const [, , file, days, stepMin, bbox, layout] = process.argv;
if (!file || !days || !stepMin || !bbox || !layout) {
  console.error('usage: measure-writer.mjs <file.utcef> <days> <stepMin> <w,s,e,n> <grid|stations>');
  process.exit(2);
}
let buf = fs.readFileSync(file);
if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
else if (buf[0] === 0x50 && buf[1] === 0x4b) {
  // ZIP container, single deflated entry: skip the local header and inflate (no external unzip).
  const start = 30 + buf.readUInt16LE(26) + buf.readUInt16LE(28);
  buf = buf.readUInt16LE(8) === 0 ? buf.subarray(start, start + buf.readUInt32LE(18)) : zlib.inflateRawSync(buf.subarray(start));
}
const [w, s, e, n] = bbox.split(',').map(Number);
const st = parseUtcef(buf.toString('utf8'), file, []).currentStations.filter(
  (x) => x.longitude >= w && x.longitude <= e && x.latitude >= s && x.latitude <= n,
);

const t0 = Date.UTC(2027, 0, 1);
const nt = Math.round((+days * 1440) / +stepMin) + 1;
const times = Array.from({ length: nt }, (_, k) => t0 + k * +stepMin * 60000);

let tp = performance.now();
const sp = st.length ? times.map(() => new Float32Array(0)) : [];
const dr = sp.slice();

// Node order: stations sorted south->north, west->east on the lattice, or as listed.
let nodes;
let order = st.map((_, i) => i);
let instance;
if (layout === 'grid') {
  // Spacing from the unrounded coordinates (4-decimal rounding turns 1/60 deg into 0.0167 and adds columns);
  // values within 1e-6 deg are one position.
  const axis = (vals) => {
    const u = [];
    for (const v of [...vals].sort((p, q) => p - q)) if (!u.length || v - u.at(-1) > 1e-6) u.push(v);
    return u;
  };
  const lons = axis(st.map((x) => x.longitude));
  const lats = axis(st.map((x) => x.latitude));
  const diffs = (a) => a.slice(1).map((v, i) => v - a[i]);
  // A single column or row has no spacing to measure: any positive value is fine (1 column / 1 row).
  const spacing = (a) => (a.length > 1 ? Math.min(...diffs(a)) : 1);
  const dx = spacing(lons);
  const dy = spacing(lats);
  const columns = Math.round((lons.at(-1) - lons[0]) / dx) + 1;
  const rows = Math.round((lats.at(-1) - lats[0]) / dy) + 1;
  const idx = st.map((x) => Math.round((x.latitude - lats[0]) / dy) * columns + Math.round((x.longitude - lons[0]) / dx));
  order = idx;
  instance = { grid: { origin: [lons[0], lats[0]], spacing: [dx, dy], columns, rows } };
  nodes = columns * rows;
} else {
  instance = {
    stations: { longitude: Float64Array.from(st, (x) => x.longitude), latitude: Float64Array.from(st, (x) => x.latitude), ids: [] },
  };
  nodes = st.length;
}
const speeds = times.map(() => new Float32Array(nodes).fill(NaN));
const dirs = times.map(() => new Float32Array(nodes).fill(NaN));
for (let k = 0; k < nt; k++) {
  for (let i = 0; i < st.length; i++) {
    const v = utcefSampleAt(st[i], times[k]);
    speeds[k][order[i]] = v.speedKn;
    dirs[k][order[i]] = v.direction;
  }
}
const predictMs = Math.round(performance.now() - tp);
const mk = () => ({
  issued: t0,
  layout,
  instances: [
    {
      datasetId: 'utcef:measure',
      dataDynamicity: 2,
      times,
      ...(instance.grid
        ? instance
        : { stations: { longitude: instance.stations.longitude.slice(), latitude: instance.stations.latitude.slice(), ids: [] } }),
    },
  ],
  values: [{ speeds: speeds.map((a) => a.slice()), directions: dirs.map((a) => a.slice()) }],
});

const mb = (b) => (b / 1e6).toFixed(2);
console.log(
  `${file.split('/').pop()} ${bbox} ${days} d @ ${stepMin} min: ${st.length} stations, ${nodes} nodes, ${nt} steps, predict ${predictMs} ms`,
);
for (const [label, opts] of [
  ['default precision (0.01 kn, 1 deg)', {}],
  ['no rounding in the writer (precision null)', { precision: null }],
  ['default again (warm worker)', {}],
]) {
  const cold = s100WriterTestHooks.stats().childrenStarted === 0;
  const t = performance.now();
  const bytes = await writeS111File(mk(), opts);
  const ms = Math.round(performance.now() - t);
  console.log(`  ${label}: ${mb(bytes.length)} MB, ${ms} ms${cold ? ' (includes cold child start + module load)' : ''}`);
}
// No reset: the idle child holds nothing open, the process exits by itself.
