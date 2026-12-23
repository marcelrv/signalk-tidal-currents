// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * UTCEF 1.2.0 height grids (spec §5.4): harmonic tide heights on the nodes of a regular lattice, stored in columns,
 * normally as a second member of a region's currents file. Read into typed arrays and predicted with the constituent
 * terms of `astro.ts`, computed once per instant for all nodes.
 *
 * NOT loaded at plugin start: the UTCEF source only notes which files hold a grid (`UtcefData.heightGrids`);
 * `waterLevelStore.ts` (behind the lazy holder) calls {@link loadHeightGrids} on the first S-100 request.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isKnownConstituent } from './astro.js';
import { HeightGridFile, UtcefGridDescriptor, constituentTerms, parseGridDescriptor, readUtcefMember, utcefPrimaryText } from './utcef.js';
import { ServedDatum, datumMethodPairAllowed, resolveServedDatum } from './waterLevelDatum.js';

const DEG2RAD = Math.PI / 180;

/** `chart_datum` of a height grid -> catalog datum name. Other datums are not allowed in one (§5.4). */
const CHART_DATUMS: ReadonlyMap<unknown, string> = new Map([
  ['LAT', 'lat'],
  ['MLLW', 'mllw'],
  ['MSL', 'msl'],
]);
/** `units.amplitude` -> metres per step. */
const AMPLITUDE_UNITS: ReadonlyMap<unknown, number> = new Map([
  ['millimeters', 0.001],
  ['tenths_of_millimeters', 0.0001],
]);
/** Unknown constituents may add up to this at any node, metres; above it the grid is not offered (§5.4). */
const MAX_UNKNOWN_M = 0.002;
/** Limits that keep a damaged or hostile file from taking all memory: uncompressed member, and lattice positions. */
const MAX_MEMBER_BYTES = 256 * 1024 * 1024;
const MAX_LATTICE = 16_000_000;

/** One constituent at every node as `A cos g` and `A sin g`, metres. */
interface GridConstituent {
  name: string;
  cos: Float32Array;
  sin: Float32Array;
}

export interface HeightGrid {
  /** Path of the `.utcef` file under the Data Directory. */
  file: string;
  /** The lattice; node n is at `lon0 + i[n] * dlon`, `lat0 + j[n] * dlat`. */
  grid: UtcefGridDescriptor;
  i: Int32Array;
  j: Int32Array;
  /** Height of the mean level above the datum per node, metres. */
  meanLevel: Float32Array;
  constituents: GridConstituent[];
  /** Datum of the heights and whether S-104 may serve them, by the same rule as a GRIB file. Its `method` is null when the nodes' methods differ. */
  datum: ServedDatum;
  /** Datum surface per node (`datum_source`), only when the grid mixes surfaces: never interpolate between two of them. */
  datumSource?: Int32Array;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** An integer column of `n` values within `lo..hi`, or a throw naming it. */
function ints(v: unknown, n: number, lo: number, hi: number, what: string): Int32Array {
  if (!Array.isArray(v) || v.length !== n) throw new Error(`${what} is missing or has the wrong length`);
  const out = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    const x = v[k];
    if (!Number.isInteger(x) || x < lo || x > hi) throw new Error(`${what} has an invalid value`);
    out[k] = x;
  }
  return out;
}

/** Parse a height grid document; throws when an engine must reject it (§5.4). */
export function parseHeightGrid(text: string, file: string, warnings: string[]): HeightGrid {
  const doc: any = JSON.parse(text);
  const meta = doc?.metadata;
  const hg = doc?.height_grid;
  if (meta?.content !== 'height_grid' || !hg || typeof hg !== 'object') throw new Error('not a height grid document');
  if (!/^1\.\d+\.\d+$/.test(String(meta.schema_version))) throw new Error(`unsupported schema_version ${meta.schema_version}`);

  const grid = parseGridDescriptor(hg.grid);
  if (!grid || grid.nx * grid.ny > MAX_LATTICE) throw new Error('grid is missing, invalid or too large');
  const perStep = AMPLITUDE_UNITS.get(hg.units?.amplitude ?? 'millimeters');
  if (hg.units?.height !== 'millimeters' || hg.units?.phase !== 'decidegrees' || perStep === undefined) throw new Error('unknown units');

  const n = Array.isArray(hg.i) ? hg.i.length : 0;
  if (n === 0) throw new Error('no nodes');
  const i = ints(hg.i, n, 0, grid.nx - 1, 'i');
  const j = ints(hg.j, n, 0, grid.ny - 1, 'j');
  const seen = new Uint8Array(grid.nx * grid.ny);
  for (let k = 0; k < n; k++) {
    const cell = j[k] * grid.nx + i[k];
    if (seen[cell]) throw new Error('a lattice position occurs twice');
    seen[cell] = 1;
  }

  if (hg.flags !== undefined) ints(hg.flags, n, 0, 0x7fffffff, 'flags'); // not used, but a wrong length means a damaged grid

  const meanLevel = Float32Array.from(ints(hg.mean_sea_level, n, -100_000, 100_000, 'mean_sea_level'), (v) => v * 0.001);
  const constituents: GridConstituent[] = [];
  const unknown: string[] = [];
  const unknownSum = new Float64Array(n);
  if (!hg.constituents || typeof hg.constituents !== 'object') throw new Error('constituents is missing');
  for (const [name, c] of Object.entries<any>(hg.constituents)) {
    const amplitude = ints(c?.amplitude, n, 0, 1_000_000, `${name} amplitude`);
    const phase = ints(c?.phase_g, n, 0, 3599, `${name} phase_g`);
    if (!isKnownConstituent(name)) {
      unknown.push(name);
      for (let k = 0; k < n; k++) unknownSum[k] += amplitude[k] * perStep;
      continue;
    }
    const cos = new Float32Array(n);
    const sin = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const g = phase[k] * 0.1 * DEG2RAD;
      cos[k] = amplitude[k] * perStep * Math.cos(g);
      sin[k] = amplitude[k] * perStep * Math.sin(g);
    }
    constituents.push({ name, cos, sin });
  }
  if (constituents.length === 0) throw new Error('no known constituents');
  if (unknown.length > 0) {
    let max = 0;
    for (const v of unknownSum) if (v > max) max = v;
    const what = `unknown constituent(s) ${unknown.join(', ')}, together up to ${(max * 1000).toFixed(1)} mm`;
    if (max > MAX_UNKNOWN_M + 1e-9) throw new Error(what);
    warnings.push(`${file}: height grid: ${what} — left out`);
  }

  return { file, grid, i, j, meanLevel, constituents, ...verticalOf(meta.vertical, hg.datum_source, n) };
}

/** The datum of a grid from its own metadata (never from the file name or the catalog). */
function verticalOf(vertical: any, datumSource: unknown, n: number): Pick<HeightGrid, 'datum' | 'datumSource'> {
  const datum = CHART_DATUMS.get(vertical?.chart_datum);
  if (datum === undefined) throw new Error(`chart_datum '${vertical?.chart_datum}' is missing or not allowed`);
  const checked = (method: unknown): string => {
    if (typeof method !== 'string' || !datumMethodPairAllowed(datum, method))
      throw new Error(`datum_method '${method}' is missing or not allowed with ${vertical.chart_datum}`);
    return method;
  };
  const sources = vertical.datum_sources;
  if (sources === undefined) {
    if (datumSource !== undefined) throw new Error('datum_source without datum_sources');
    return { datum: resolveServedDatum(datum, checked(vertical.datum_method)) };
  }
  if (!Array.isArray(sources) || sources.length === 0) throw new Error('datum_sources is invalid');
  const methods = new Set(sources.map((s) => checked(s?.datum_method)));
  const method = methods.size === 1 ? [...methods][0] : undefined;
  if ((vertical.datum_method ?? undefined) !== method) throw new Error('datum_method does not agree with datum_sources');
  return { datum: resolveServedDatum(datum, method), datumSource: ints(datumSource, n, 0, sources.length - 1, 'datum_source') };
}

/** Tide height of every node above the grid's datum at an instant, metres (into `out` when given). */
export function heightsAt(grid: HeightGrid, timeMs: number, out: Float32Array = new Float32Array(grid.meanLevel.length)): Float32Array {
  out.set(grid.meanLevel);
  for (const c of grid.constituents) {
    const t = constituentTerms(timeMs, c.name)!; // known: checked when the grid was read
    const fc = t.f * Math.cos(t.base * DEG2RAD);
    const fs = t.f * Math.sin(t.base * DEG2RAD);
    const { cos, sin } = c;
    for (let k = 0; k < out.length; k++) out[k] += fc * cos[k] + fs * sin[k];
  }
  return out;
}

/**
 * Read the noted height grids. A grid that cannot be used is left out with a warning; it never affects the file's
 * currents. A file that is no longer the one the grid was noted from is left out too: the UTCEF source sees the change at
 * its next check, which changes the holder's stamp and loads again.
 */
export function loadHeightGrids(dataDir: string, refs: readonly HeightGridFile[], warnings: string[]): HeightGrid[] {
  const out: HeightGrid[] = [];
  for (const ref of refs) {
    try {
      const full = path.join(dataDir, ref.file);
      const buf = fs.readFileSync(full);
      const st = fs.statSync(full);
      if (`${st.size}:${st.mtimeMs}` !== ref.sig || buf.length !== st.size) throw new Error('the file changed since it was listed');
      out.push(parseHeightGrid(gridText(buf, ref), ref.file, warnings));
    } catch (e) {
      warnings.push(`${ref.file}: height grid not used: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

function gridText(buf: Buffer, ref: HeightGridFile): string {
  if (ref.member === null) return utcefPrimaryText(buf);
  const size = ref.sizeBytes!;
  if (size > MAX_MEMBER_BYTES) throw new Error(`member ${ref.member} is too large (${size} bytes)`);
  const raw = readUtcefMember(buf, ref.member, size);
  if (raw.length !== size) throw new Error(`member ${ref.member} has ${raw.length} bytes, declared ${size}`);
  if (ref.sha256 !== undefined && crypto.createHash('sha256').update(raw).digest('hex') !== ref.sha256.toLowerCase())
    throw new Error(`member ${ref.member} does not match its sha256`);
  return raw.toString('utf8');
}
