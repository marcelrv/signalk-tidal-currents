// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests against real-world data: the HARMONICS_NO_US pair
 * shipped with OpenCPN (https://github.com/OpenCPN/OpenCPN, data/tcdata).
 *
 * The files are NOT bundled with this project — their license is not
 * explicit (derived from XTide harmonic data whose non-US portions were
 * withdrawn over licensing; OpenCPN distributes them under its own GPL
 * umbrella), so vendoring them into this Apache-2.0 repo is not safely
 * possible. Instead the test downloads them into a gitignored cache on
 * first run and SKIPS (does not fail) when offline.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONSTITUENTS, astronomicalArgs, equilibriumArg, nodeFactors } from '../dist/astro.js';
import { loadHarmonicsDir } from '../dist/harmonics.js';
import { currentSampleAt, currentSpeedAt, nearestCurrentStations, predictReference } from '../dist/predict.js';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'data-opencpn');

// Formerly exported by src/download.ts (the removed OpenCPN auto-download
// feature — superseded by the catalog download manager). Only this test
// still fetches the pair, into its gitignored cache.
const OPENCPN_BASE_URL = 'https://raw.githubusercontent.com/OpenCPN/OpenCPN/master/data/tcdata';
const OPENCPN_FILES = ['HARMONICS_NO_US', 'HARMONICS_NO_US.IDX'];

async function ensureData(): Promise<boolean> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const name of OPENCPN_FILES) {
    const dest = path.join(DATA_DIR, name);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 10_000) continue;
    try {
      const resp = await fetch(`${OPENCPN_BASE_URL}/${name}`);
      if (!resp.ok) return false;
      fs.writeFileSync(dest, Buffer.from(await resp.arrayBuffer()));
    } catch {
      return false;
    }
  }
  return true;
}

const angleDiff = (a: number, b: number): number => ((((a - b) % 360) + 540) % 360) - 180;

const available = await ensureData();

test('OpenCPN HARMONICS_NO_US real-data integration', { skip: !available && 'data unavailable (offline?)' }, async (t) => {
  const data = loadHarmonicsDir(DATA_DIR);

  await t.test('parses the full file without desync', () => {
    assert.ok(data.constituents.names.length >= 100, `constituents: ${data.constituents.names.length}`);
    assert.ok(data.records.size >= 500, `records: ${data.records.size}`);
    assert.ok(data.stations.length >= 2000, `stations: ${data.stations.length}`);
  });

  await t.test('contains current stations (Canada/Caribbean)', () => {
    const currents = data.stations.filter((s) => s.isCurrent);
    assert.ok(currents.length >= 50, `current stations: ${currents.length}`);
    const vectorCapable = currents.filter((s) => s.offsets && s.offsets.floodDir !== null && s.offsets.ebbDir !== null);
    assert.ok(vectorCapable.length >= 20, `vector-capable: ${vectorCapable.length}`);
  });

  await t.test('height reference predictions are plausible', () => {
    // Any tide reference station: 25h of predictions must oscillate within
    // a plausible tidal range around its datum.
    const ref = data.stations.find((s) => s.type === 'T' && !s.isSubordinate && currentSpeedAt(data, s, Date.now()) !== null);
    assert.ok(ref, 'no resolvable reference station found');
    const rec = data.records.get(ref!.name) ?? [...data.records.values()].find((r) => !r.isCurrent);
    let min = Infinity,
      max = -Infinity;
    const t0 = Date.now();
    for (let m = 0; m <= 25 * 60; m += 15) {
      const h = predictReference(rec!, data.constituents, t0 + m * 60_000);
      assert.ok(Number.isFinite(h), 'prediction not finite');
      min = Math.min(min, h);
      max = Math.max(max, h);
    }
    assert.ok(max - min > 0.1, `no tidal oscillation (range ${(max - min).toFixed(3)})`);
    assert.ok(max - min < 20, `implausible range ${(max - min).toFixed(1)}`);
  });

  await t.test('current stations produce signed flood/ebb with directions', () => {
    // British Columbia has dense subordinate current coverage.
    const near = nearestCurrentStations(data, 48.8, -123.2, 10).filter((n) => n.vectorCapable);
    assert.ok(near.length > 0, 'no vector-capable current stations near BC');
    const st = near[0].station;
    let sawFlood = false,
      sawEbb = false;
    const t0 = Date.now();
    for (let m = 0; m <= 14 * 60; m += 20) {
      const s = currentSampleAt(data, st, t0 + m * 60_000)!;
      assert.ok(Number.isFinite(s.speedKn));
      assert.ok(Math.abs(s.speedKn) < 15, `implausible current ${s.speedKn} kn`);
      if (s.speedKn > 0.3) {
        sawFlood = true;
        assert.equal(s.direction, st.offsets!.floodDir);
      }
      if (s.speedKn < -0.3) {
        sawEbb = true;
        assert.equal(s.direction, st.offsets!.ebbDir);
        assert.ok(s.u !== null && s.v !== null);
      }
    }
    assert.ok(sawFlood && sawEbb, `no full cycle at ${st.name} (flood=${sawFlood} ebb=${sawEbb})`);
  });

  await t.test('astro.ts matches the Schureman year tables for every constituent and year', () => {
    // The tables hold V₀ at 1 Jan 00:00 UTC plus u at mid-year, and f at mid-year
    // (XTide congen, Schureman 1958). This is UTCEF's reference convention (§5.0).
    const { names, firstYear, numYears, equilibrium, nodeFactor } = data.constituents;
    const fileName = (c: string): string => (c === 'LAMBDA2' ? 'LDA2' : c);
    const row = (c: string): number => {
      const k = names.indexOf(fileName(c));
      assert.ok(k >= 0, `${c} missing from the file`);
      return k;
    };
    // The file has no MTM (3s − p) and MSQM (4s − 2h). MF is 2s, MM is s − p and
    // N2 − NU2 is 2p − 2h (their u cancels), so the sums below give both. f is MF's.
    const DERIVED: Record<string, [string, number][]> = {
      MTM: [
        ['MF', 1],
        ['MM', 1],
      ],
      MSQM: [
        ['MF', 1],
        ['MM', 2],
        ['N2', 1],
        ['NU2', -1],
      ],
    };
    for (const name of Object.keys(CONSTITUENTS)) {
      const terms = (DERIVED[name] ?? [[name, 1]]).map(([c, n]) => [row(c), n]);
      const k = terms[0][0];
      for (let y = 0; y < numYears; y++) {
        const year = firstYear + y;
        const v0 = equilibriumArg(astronomicalArgs(Date.UTC(year, 0, 1)), name)!;
        const nf = nodeFactors(astronomicalArgs(Date.UTC(year, 6, 2)), name)!;
        const ref = terms.reduce((sum, [r, n]) => sum + n * equilibrium[r][y], 0);
        const d = angleDiff(v0 + nf.u, ref);
        assert.ok(Math.abs(d) < 0.3, `${name} ${year}: V0+u off by ${d.toFixed(2)}°`);
        assert.ok(Math.abs(nf.f - nodeFactor[k][y]) < 0.003, `${name} ${year}: f ${nf.f.toFixed(4)} vs ${nodeFactor[k][y]}`);
      }
    }
  });
});
