// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0
//
// One real end-to-end /s111 grid answer near the 4 M value budget, in process, on SYNTHETIC data
// (sampler + pool + queue + writer child + read back). Dev-machine number only; the Pi number stays open.
//
//   npm run bench      # (or `npm test`) leaves the test fixtures builders in dist-test/
//   node --expose-gc scripts/s111-size-sim/measure-s111-e2e.mjs [slots=40] [n=300] [runs=3]
//
// n x n nodes at 0.01 degree, `slots` hourly forecast fields: n*n*slots values (300 x 300 x 40 = 3.6 M).
import fs from 'node:fs';

const [, , slotsArg, nArg, runsArg] = process.argv;
const positiveInt = (name, raw, dflt) => {
  const v = raw === undefined ? dflt : Number(raw);
  if (!Number.isSafeInteger(v) || v < 1) {
    console.error(
      `${name} must be a positive integer (got ${JSON.stringify(raw)}); usage: measure-s111-e2e.mjs [slots=40] [n=300] [runs=3]`,
    );
    process.exit(2);
  }
  return v;
};
const slots = positiveInt('slots', slotsArg, 40);
const n = positiveInt('n', nArg, 300);
const runs = positiveInt('runs', runsArg, 3);
const rss = () => Math.round(Number(fs.readFileSync('/proc/self/status', 'utf8').match(/^VmRSS:\s+(\d+) kB/m)[1]) / 1024);

const root = new URL('../../', import.meta.url);
const { uvFields, gribDirOf, T0, HOUR } = await import(new URL('dist-test/grid-testutil.js', root));
const { createGribSource } = await import(new URL('dist/gribcurrents.js', root));
const { createS100Api } = await import(new URL('dist/currentsS100Api.js', root));
const { s111Stats } = await import(new URL('dist/s100S111Route.js', root));

const fields = Array.from({ length: slots }, (_, h) =>
  uvFields(51.9, 3.9, 0.01, n, {
    u: Array.from({ length: n * n }, (_, i) => 0.5 + 0.3 * Math.sin(i * 0.01 + h)),
    v: Array.from({ length: n * n }, (_, i) => 0.2 * Math.cos(i * 0.013 + h)),
    forecastHours: h,
  }),
).flat();
const state = { data: null, error: null, preferGrib: true, grib: createGribSource(gribDirOf({ 'big.grb2': fields }), 0) };
const api = createS100Api(state, () => true);
// The box follows the generated grid (51.9 / 3.9 + (n - 1) x 0.01 degrees); n = 300 gives the original 3.8..7.0 x 51.8..55.0.
const extent = (n - 1) * 0.01;
const bbox = {
  west: 3.8,
  south: 51.8,
  east: Math.max(7.0, Math.ceil((3.9 + extent + 0.05) * 10) / 10),
  north: Math.max(55.0, Math.ceil((51.9 + extent + 0.05) * 10) / 10),
};
const q = { start: new Date(T0).toISOString(), end: new Date(T0 + (slots - 1) * HOUR).toISOString() };

console.log(`grid ${n} x ${n} x ${slots} slots = ${((n * n * slots) / 1e6).toFixed(2)} M values (budget 4 M); RSS at start ${rss()} MB`);
for (let i = 0; i < runs; i++) {
  const t0 = performance.now();
  const f = await api.s111(bbox, q);
  const tAnswer = performance.now() - t0;
  const bytes = await f.bytes();
  const total = performance.now() - t0;
  console.log(
    `run ${i + 1}: first byte available ${tAnswer.toFixed(0)} ms, whole file ${total.toFixed(0)} ms, ${(bytes.length / 1e6).toFixed(1)} MB, RSS ${rss()} MB, pool capacity ${s111Stats().pool?.capacity ?? 0} floats`,
  );
}
process.exit(0);
