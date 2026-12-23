// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  CONSTITUENTS,
  astronomicalArgs,
  canonical,
  constituentSpeed,
  equilibriumArg,
  isKnownConstituent,
  nodeFactors,
} from '../dist/astro.js';

const HOUR_MS = 3600_000;

// The single strongest correctness check available without an external
// reference prediction: the time-derivative of the Greenwich equilibrium
// argument V₀ must equal the constituent's catalog angular speed. This
// validates both the Doodson combination and the mean-longitude rates.
test('V0 time-derivative matches each catalog speed', () => {
  const t0 = Date.UTC(2026, 5, 1, 0, 0, 0);
  const dtH = 0.02;
  for (const name of Object.keys(CONSTITUENTS)) {
    const a0 = astronomicalArgs(t0);
    const a1 = astronomicalArgs(t0 + dtH * HOUR_MS);
    const v0 = equilibriumArg(a0, name)!;
    const v1 = equilibriumArg(a1, name)!;
    // Unwrap the mod-360 difference to the nearest branch.
    let d = v1 - v0;
    d -= 360 * Math.round(d / 360);
    const rate = d / dtH;
    assert.ok(Math.abs(rate - constituentSpeed(name)!) < 1e-3, `${name}: dV0/dt ${rate.toFixed(6)} vs speed ${constituentSpeed(name)}`);
  }
});

test('fundamental arguments equal the standard J2000.0 mean longitudes', () => {
  // 2000-01-01 12:00 UTC ≈ J2000.0; the polynomials' constant terms should show.
  const a = astronomicalArgs(Date.UTC(2000, 0, 1, 12, 0, 0));
  assert.ok(Math.abs(a.s - 218.3164477) < 1e-4);
  assert.ok(Math.abs(a.h - 280.4664567) < 1e-4);
  assert.ok(Math.abs(a.p - 83.3532465) < 1e-4);
  assert.ok(Math.abs(a.N - 125.0445479) < 1e-4);
  assert.ok(Math.abs(a.T15 - 180) < 1e-6); // 12 UT hours × 15°
});

test('solar constituents have no nodal modulation', () => {
  const a = astronomicalArgs(Date.UTC(2026, 0, 1));
  for (const name of ['S2', 'P1', 'T2', 'S1', 'SSA']) {
    const nf = nodeFactors(a, name)!;
    assert.equal(nf.f, 1, `${name} f`);
    assert.equal(nf.u, 0, `${name} u`);
  }
});

test('node factors stay within physically plausible bounds over a nodal cycle', () => {
  // Sample across the full 18.6-year node cycle.
  const ranges: Record<string, [number, number]> = {
    M2: [0.96, 1.04],
    K1: [0.88, 1.13],
    O1: [0.8, 1.2],
    K2: [0.73, 1.32],
    MF: [0.6, 1.46],
  };
  for (let yr = 2000; yr <= 2020; yr++) {
    const a = astronomicalArgs(Date.UTC(yr, 0, 1));
    for (const [name, [lo, hi]] of Object.entries(ranges)) {
      const f = nodeFactors(a, name)!.f;
      assert.ok(f >= lo && f <= hi, `${name} f=${f.toFixed(4)} out of [${lo},${hi}] at ${yr}`);
    }
  }
});

test('M4 is the M2² shallow-water compound', () => {
  const a = astronomicalArgs(Date.UTC(2026, 3, 15));
  const fM2 = nodeFactors(a, 'M2')!.f;
  const nf4 = nodeFactors(a, 'M4')!;
  assert.ok(Math.abs(nf4.f - fM2 * fM2) < 1e-9);
  assert.ok(Math.abs(nf4.u - 2 * nodeFactors(a, 'M2')!.u) < 1e-9);
});

test('constituent name lookup is case/space-insensitive', () => {
  assert.equal(canonical(' m2 '), 'M2');
  assert.ok(isKnownConstituent('k1'));
  assert.ok(!isKnownConstituent('ZZ9'));
  assert.equal(equilibriumArg(astronomicalArgs(0), 'ZZ9'), null);
  assert.equal(nodeFactors(astronomicalArgs(0), 'ZZ9'), null);
});

// Reference values from the XTide/congen year tables shipped in OpenCPN's
// HARMONICS_NO_US, an implementation of Schureman (1958). Per constituent, one
// pair per year in REF_YEARS: V₀ at 1 Jan 00:00 UTC + u (deg), and f, with u
// and f at mid-year (taken as 2 July 00:00 UTC). Pinned here so the check runs
// offline; opencpn-data.test.ts compares every year of the file. The file has no
// MTM and MSQM: their rows are sums of its other rows (see DERIVED there).
const REF_YEARS = [2000, 2026, 2030, 2037];
const SCHUREMAN_REF: Record<string, number[]> = {
  M2: [134.53, 1.0162, 66.36, 0.9674, 86.05, 1.0098, 18.65, 1.0188],
  S2: [0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0],
  N2: [6.08, 1.0162, 59.67, 0.9674, 71.41, 1.0098, 76.83, 1.0188],
  K2: [183.36, 0.8936, 208.93, 1.2815, 218.93, 0.9415, 185.98, 0.8751],
  NU2: [39.44, 1.0162, 138.41, 0.9674, 184.69, 1.0098, 340.98, 1.0188],
  MU2: [270.99, 1.0162, 131.72, 0.9674, 170.05, 1.0098, 39.15, 1.0188],
  '2N2': [237.63, 1.0162, 52.99, 0.9674, 56.77, 1.0098, 135.0, 1.0188],
  L2: [83.71, 1.2402, 250.95, 1.3288, 275.5, 1.2309, 150.45, 0.8768],
  T2: [2.97, 1.0, 2.72, 1.0, 2.76, 1.0, 2.58, 1.0],
  R2: [177.03, 1.0, 177.28, 1.0, 177.24, 1.0, 177.42, 1.0],
  LAMBDA2: [49.63, 1.0162, 174.31, 0.9674, 167.42, 1.0098, 236.33, 1.0188],
  EPS2: [142.57, 1.0165, 125.06, 0.9671, 155.39, 1.0102, 97.35, 1.019],
  MKS2: [317.89, 0.9081, 275.29, 1.2397, 304.98, 0.9507, 204.63, 0.8916],
  '2SM2': [225.47, 1.0162, 293.64, 0.9674, 273.95, 1.0098, 341.35, 1.0188],
  K1: [1.46, 0.9629, 14.26, 1.1031, 19.55, 0.9845, 2.72, 0.9541],
  O1: [137.21, 0.9394, 50.65, 1.1668, 62.35, 0.9745, 20.01, 0.925],
  P1: [350.03, 1.0, 349.33, 1.0, 349.3, 1.0, 349.0, 1.0],
  Q1: [8.76, 0.9394, 43.96, 1.1668, 47.71, 0.9745, 78.18, 0.925],
  S1: [180.0, 1.0, 180.0, 1.0, 180.0, 1.0, 180.0, 1.0],
  J1: [125.78, 0.9532, 22.39, 1.1522, 38.34, 0.9854, 300.47, 0.9399],
  '2Q1': [240.31, 0.9394, 37.28, 1.1668, 33.07, 0.9745, 136.36, 0.925],
  RHO1: [42.12, 0.9394, 122.7, 1.1668, 160.99, 0.9745, 342.34, 0.925],
  MM: [128.45, 1.055, 6.69, 0.8856, 14.64, 1.0323, 301.83, 1.0639],
  MF: [40.12, 0.868, 145.06, 1.4069, 141.35, 0.9401, 158.63, 0.8397],
  SSA: [199.95, 1.0, 201.33, 1.0, 201.39, 1.0, 201.99, 1.0],
  SA: [279.97, 1.0, 280.67, 1.0, 280.7, 1.0, 281.0, 1.0],
  MSF: [225.47, 1.0162, 293.64, 0.9674, 273.95, 1.0098, 341.35, 1.0188],
  MTM: [168.57, 0.868, 151.75, 1.4069, 155.99, 0.9401, 100.46, 0.8397],
  MSQM: [263.66, 0.868, 79.7, 1.4069, 57.35, 0.9401, 138.14, 0.8397],
  M3: [21.8, 1.0245, 99.54, 0.9515, 309.08, 1.0147, 27.98, 1.0283],
  MK3: [135.99, 0.9785, 80.62, 1.0671, 105.6, 0.9941, 21.37, 0.972],
  '2MK3': [267.61, 0.9944, 118.46, 1.0323, 152.56, 1.0039, 34.59, 0.9902],
  M4: [269.07, 1.0327, 132.72, 0.9358, 172.11, 1.0196, 37.31, 1.0379],
  MS4: [134.53, 1.0162, 66.36, 0.9674, 86.05, 1.0098, 18.65, 1.0188],
  MN4: [140.62, 1.0327, 126.03, 0.9358, 157.47, 1.0196, 95.48, 1.0379],
  N4: [12.17, 1.0327, 119.34, 0.9358, 142.83, 1.0196, 153.65, 1.0379],
  S4: [0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0],
  M6: [43.6, 1.0495, 199.08, 0.9052, 258.16, 1.0296, 55.96, 1.0573],
  S6: [0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0],
  M8: [178.14, 1.0665, 265.43, 0.8757, 344.22, 1.0396, 74.61, 1.0772],
};

/** V₀ at the start of the year plus u and f at mid-year, as the XTide tables define them. */
function yearArgs(year: number, name: string): { arg: number; f: number } {
  const v0 = equilibriumArg(astronomicalArgs(Date.UTC(year, 0, 1)), name)!;
  const nf = nodeFactors(astronomicalArgs(Date.UTC(year, 6, 2)), name)!;
  return { arg: v0 + nf.u, f: nf.f };
}

const angleDiff = (a: number, b: number): number => ((((a - b) % 360) + 540) % 360) - 180;

test('every constituent matches the Schureman (XTide) reference', () => {
  assert.deepEqual(Object.keys(SCHUREMAN_REF).sort(), Object.keys(CONSTITUENTS).sort());
  for (const [name, rows] of Object.entries(SCHUREMAN_REF)) {
    REF_YEARS.forEach((year, k) => {
      const [refArg, refF] = [rows[2 * k], rows[2 * k + 1]];
      const { arg, f } = yearArgs(year, name);
      const d = angleDiff(arg, refArg);
      assert.ok(Math.abs(d) < 0.3, `${name} ${year}: V0+u off by ${d.toFixed(2)}°`);
      assert.ok(Math.abs(f - refF) < 0.003, `${name} ${year}: f ${f.toFixed(4)} vs ${refF}`);
    });
  }
});

test('odd-species constituents carry the 180° of Schureman’s T (S1, M3)', () => {
  // Schureman's T is the mean sun's hour angle, 15°·UT + 180°: S1 = T, M3 = 3T − 3s + 3h.
  const a = astronomicalArgs(Date.UTC(2026, 0, 1));
  assert.ok(Math.abs(angleDiff(equilibriumArg(a, 'S1')!, 180)) < 1e-9);
  const T = a.T15 + 180;
  const m3 = equilibriumArg(a, 'M3')!;
  assert.ok(Math.abs(angleDiff(m3, 3 * T - 3 * a.s + 3 * a.h)) < 1e-6, `M3 ${m3}`);
});

test('L2 node factors follow the perigee, not only the lunar node', () => {
  // Over 5 years M2's f moves by a few percent; L2's swings by far more through
  // Schureman's 1/Ra, which follows 2P (P = p − ξ, a period of about 4.4 years).
  const fL2: number[] = [];
  const fM2: number[] = [];
  for (let m = 0; m < 60; m += 3) {
    const a = astronomicalArgs(Date.UTC(2026, m, 1));
    fL2.push(nodeFactors(a, 'L2')!.f);
    fM2.push(nodeFactors(a, 'M2')!.f);
  }
  const range = (v: number[]): number => Math.max(...v) - Math.min(...v);
  assert.ok(range(fL2) > 0.4, `L2 f range ${range(fL2).toFixed(3)}`);
  assert.ok(range(fM2) < 0.1, `M2 f range ${range(fM2).toFixed(3)}`);
});
