// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Gridded water level (sea surface height) from GRIB2 files, the input of the
 * S-104 output. Scalar fields: discipline 10, category 3, parameter 1, in
 * metres. Decoded with the same `grib2.ts` decoder as the currents.
 *
 * Mirrors the conventions of `gribcurrents.ts` where they fit: one series per
 * distinct grid geometry (finest first), each deduped per valid time (newest
 * `refTime`, then later file name), bilinear in space with missing (NaN)
 * corners dropped and the weights renormalised, linear in time between the
 * bracketing slots with the same clamp slack at the range edges.
 *
 * NOT wired into plugin start: nothing here is loaded unless a caller asks
 * (the S-104 route), so users without S-104 pay nothing. There is no per-file
 * parse cache and no coverage mask yet; add them when the route needs them.
 */

import * as fs from 'fs';
import * as path from 'path';

import { Grib2Field, Grib2Grid, isUsableWaterLevelField, isWaterLevelField, parseGrib2, sampleGrid } from './grib2.js';
import { GRIB_EXT_RE, bracketIndex, sameGrid } from './gribcurrents.js';
import { listDataFilesRecursive } from './utcef.js';

/** One valid time of water level on one grid. */
export interface LevelSlot {
  time: number; // ms epoch (valid time)
  grid: Grib2Grid;
  /** Metres, row-major (j*ni + i), south to north / west to east. NaN = missing. */
  values: Float64Array;
  file: string;
  /** Model cycle (analysis/reference time) the field belongs to, ms epoch. */
  refTime: number;
}

/** All the slots of ONE grid geometry, deduped per valid time (newest refTime, then later file name). */
export interface LevelSeries {
  grid: Grib2Grid;
  /** Files contributing slots to this grid, sorted. */
  files: string[];
  /** Deduped per valid time, sorted by time. */
  slots: LevelSlot[];
}

export interface WaterLevelData {
  dir: string;
  /** Files that contributed at least one slot. */
  files: string[];
  /** One entry per distinct grid geometry, finest resolution first (ties by file name). */
  series: LevelSeries[];
  /** Reasons for anything skipped during parsing. */
  warnings: string[];
}

/** Water-level slots of one decoded file (fields of other kinds are ignored; the surface only, see isUsableWaterLevelField). */
function buildLevelSlots(fields: Grib2Field[], file: string): LevelSlot[] {
  const byKey: LevelSlot[] = [];
  for (const f of fields) {
    if (!isUsableWaterLevelField(f)) continue;
    // Within one file, the same (time, grid, cycle) twice: the later message wins.
    const i = byKey.findIndex((s) => s.time === f.validTime && s.refTime === f.refTime && sameGrid(s.grid, f.grid));
    const slot: LevelSlot = { time: f.validTime, grid: f.grid, values: f.values, file, refTime: f.refTime };
    if (i >= 0) byKey[i] = slot;
    else byKey.push(slot);
  }
  return byKey.sort((a, b) => a.time - b.time);
}

function makeLevelSeries(grid: Grib2Grid, raw: LevelSlot[]): LevelSeries {
  const ranked = raw.slice().sort((a, b) => a.time - b.time || b.refTime - a.refTime || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  const slots: LevelSlot[] = [];
  for (const s of ranked) if (slots.length === 0 || slots[slots.length - 1].time !== s.time) slots.push(s);
  return { grid, files: [...new Set(raw.map((s) => s.file))].sort(), slots };
}

/** Group slots by grid geometry into series (one slot per valid time), finest resolution first, then by first file name. */
export function buildLevelSeries(all: LevelSlot[]): LevelSeries[] {
  const groups: Array<{ grid: Grib2Grid; raw: LevelSlot[] }> = [];
  for (const s of all) {
    let g = groups.find((x) => sameGrid(x.grid, s.grid));
    if (!g) groups.push((g = { grid: s.grid, raw: [] }));
    g.raw.push(s);
  }
  return groups
    .map(({ grid, raw }) => makeLevelSeries(grid, raw))
    .sort((a, b) => {
      const ra = Math.abs(a.grid.di * a.grid.dj);
      const rb = Math.abs(b.grid.di * b.grid.dj);
      return ra !== rb ? ra - rb : a.files[0] < b.files[0] ? -1 : a.files[0] > b.files[0] ? 1 : 0;
    });
}

/**
 * Parse every GRIB2 file in a directory (recursively) for water-level fields.
 * Files without any water-level field are skipped silently unless the parser
 * skipped messages in them (they are current files); a file with water-level fields but none usable, and an undecodable
 * file, add a warning. Null when the directory is absent or holds
 * no GRIB file or no water-level field.
 */
export function loadWaterLevelDir(dir: string): WaterLevelData | null {
  if (!fs.existsSync(dir)) return null;
  const entries = listDataFilesRecursive(dir, GRIB_EXT_RE);
  const warnings: string[] = [];
  const slots: LevelSlot[] = [];
  const files: string[] = [];
  for (const name of entries) {
    try {
      const { fields, skipped } = parseGrib2(fs.readFileSync(path.join(dir, name)));
      const isLevel = fields.some(isWaterLevelField);
      // A file that yields no water-level field keeps the skipped messages only when it yields nothing at all (an
      // undecodable file) or they are truncation reasons; a current file's other skips are the current loader's to report.
      for (const s of skipped) if (isLevel || fields.length === 0 || /truncated/.test(s)) warnings.push(`${name}: ${s}`);
      if (!isLevel && fields.length === 0 && skipped.length === 0) warnings.push(`${name}: no GRIB messages found (empty file)`);
      if (!isLevel) continue; // a current file: not ours
      const fileSlots = buildLevelSlots(fields, name);
      if (fileSlots.length === 0) {
        warnings.push(`${name}: no usable water-level fields (surface level, discipline 10, category 3, parameter 1) found`);
        continue;
      }
      slots.push(...fileSlots);
      files.push(name);
    } catch (e) {
      warnings.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (slots.length === 0) return null;
  return { dir, files, series: buildLevelSeries(slots), warnings };
}

/** Is `timeMs` inside the series' slots (plus the clamp slack)? */
export function levelSeriesInRange(series: LevelSeries, timeMs: number): boolean {
  return bracketIndex(series.slots, timeMs) >= 0;
}

/**
 * Water level in metres at a point from one series: bilinear in space (missing
 * corners dropped, weights renormalised), linear in time. Null when the time
 * is out of range, the point is outside the grid, or every contributing
 * corner is missing. Where only one of the two bracketing slots has a value,
 * that value is used (as the current sampler does).
 */
export function waterLevelSeriesSample(series: LevelSeries, lat: number, lon: number, timeMs: number): number | null {
  const lo = bracketIndex(series.slots, timeMs);
  if (lo < 0) return null;
  const s0 = series.slots[lo];
  const s1 = series.slots[Math.min(lo + 1, series.slots.length - 1)];
  const a = sampleGrid(s0.grid, s0.values, lat, lon);
  const b = s1 === s0 ? a : sampleGrid(s1.grid, s1.values, lat, lon);
  if (a !== null && b !== null && s1.time > s0.time && timeMs >= s0.time) {
    const w = Math.min(1, (timeMs - s0.time) / (s1.time - s0.time));
    return a * (1 - w) + b * w;
  }
  return a ?? b;
}

/** Water level at a point: the first series (finest grid first) that has a value. */
export function waterLevelAt(data: WaterLevelData, lat: number, lon: number, timeMs: number): number | null {
  for (const s of data.series) {
    const v = waterLevelSeriesSample(s, lat, lon, timeMs);
    if (v !== null) return v;
  }
  return null;
}
