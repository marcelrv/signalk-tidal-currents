// Size simulation for S-111 from UTCEF data (see docs/s100-design.md).
// Predicts set/drift for every UTCEF current station (optionally inside a
// bbox) with the plugin's own predictor and dumps float32 arrays that
// write.py turns into S-111-style HDF5.
//
// Needs a build first (npm run build). Usage:
//   node scripts/s111-size-sim/predict.mjs <file.utcef> <outPrefix> <days> <stepMin> [west,south,east,north]
// Large regions need more heap: node --max-old-space-size=8000 ...
//
// Output: <outPrefix>.sp / .dr (float32 [station][time] speed kn / direction °T),
// <outPrefix>.pos (float64 [station][lat,lon]), <outPrefix>.json (counts, timing).
import fs from 'node:fs';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const { parseUtcef, utcefSampleAt } = await import(new URL('../../dist/utcef.js', import.meta.url));

const [, , file, out, days, stepMin, bbox] = process.argv;
if (!file || !out || !days || !stepMin) {
  console.error('usage: predict.mjs <file.utcef> <outPrefix> <days> <stepMin> [w,s,e,n]');
  process.exit(2);
}

// Same container detection as the plugin: ZIP (spec), gzip (deprecated) or raw JSON.
let buf = fs.readFileSync(file);
if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
else if (buf[0] === 0x50 && buf[1] === 0x4b) buf = execFileSync('unzip', ['-p', file], { maxBuffer: 2e9 });

let st = parseUtcef(buf.toString('utf8'), file, []).currentStations;
if (bbox) {
  const [w, s, e, n] = bbox.split(',').map(Number);
  st = st.filter((x) => x.longitude >= w && x.longitude <= e && x.latitude >= s && x.latitude <= n);
}

const t0 = Date.UTC(2027, 0, 1);
const step = +stepMin * 60000;
const nt = Math.round((+days * 1440) / +stepMin) + 1;
const sp = new Float32Array(st.length * nt);
const dr = new Float32Array(st.length * nt);
const pos = new Float64Array(st.length * 2);

const t1 = performance.now();
// Time-outer loop: utcefSampleAt memoizes the astronomical terms per instant.
for (let k = 0; k < nt; k++) {
  for (let i = 0; i < st.length; i++) {
    const s = utcefSampleAt(st[i], t0 + k * step);
    sp[i * nt + k] = s.speedKn;
    dr[i * nt + k] = s.direction;
  }
}
const ms = Math.round(performance.now() - t1);
st.forEach((s, i) => {
  pos[2 * i] = s.latitude;
  pos[2 * i + 1] = s.longitude;
});

fs.writeFileSync(out + '.sp', Buffer.from(sp.buffer));
fs.writeFileSync(out + '.dr', Buffer.from(dr.buffer));
fs.writeFileSync(out + '.pos', Buffer.from(pos.buffer));
const ncons = st.length ? st.reduce((a, s) => a + s.constituents.length, 0) / st.length : 0;
fs.writeFileSync(out + '.json', JSON.stringify({ ns: st.length, nt, stepMin: +stepMin, ms, ncons }));
console.log(`${out}: ${st.length} stations, ${nt} steps, ${ms} ms`);
