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
 * Datum (8b): every FILE has its own vertical datum, taken from the manifest install that lists it, else from the
 * `_wl_<tag>` of its name (router-data rule R1); neither, or the two disagreeing, = refused (never defaulted). A file
 * the datum rule does not accept directly (model-native) is served through a separation grid of
 * `waterlevel/datum/` (`level_to = level_from + separation`) when one with the same grid geometry exists; the
 * converted values are written once, at load. A series never mixes datums: series are keyed by grid geometry AND
 * served datum. Nothing under `waterlevel/datum/` is ever read as water level.
 *
 * NOT wired into plugin start: nothing here is loaded unless a caller asks (`waterLevelStore.ts`, behind the
 * lazy holder of `waterLevelHolder.ts`), so users without S-104 pay nothing. There is no per-file parse cache and no
 * coverage mask yet; add them when the route needs them.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { Grib2Field, Grib2Grid, isUsableWaterLevelField, isWaterLevelField, parseGrib2, sampleGrid } from './grib2.js';
import { GRIB_EXT_RE, bracketIndex, sameGrid } from './gribcurrents.js';
import type { ManifestInstall } from './manifest.js';
import { listDataFilesRecursive } from './utcef.js';
import {
  ConversionCandidate,
  ServedDatum,
  WATERLEVEL_DIR,
  WATER_LEVEL_CONVERSION_PREFERENCE,
  WATER_LEVEL_DATUM_METHODS,
  WATER_LEVEL_FILE_TAGS,
  resolveServedDatum,
  unknownServedDatum,
} from './waterLevelDatum.js';

/** What a level is served as: the file's datum, or the datum reached through the separation grid (its path under `waterlevel/`). */
export type LevelDatum = ServedDatum<string>;

/** One valid time of water level on one grid. */
export interface LevelSlot {
  time: number; // ms epoch (valid time)
  grid: Grib2Grid;
  /** Metres, row-major (j*ni + i), south to north / west to east. NaN = missing. Already converted to the served datum. */
  values: Float32Array;
  /** Harmonic series only (`harmonicLevel.ts`), where `values` is empty: the height at a grid index, predicted when read (NaN = no node). */
  at?: (k: number) => number;
  file: string;
  /** The datum of `values` and whether S-104 may serve it. */
  datum: LevelDatum;
  /** Model cycle (analysis/reference time) the field belongs to, ms epoch. */
  refTime: number;
  /**
   * The model run of the values, ms epoch: `refTime` when the file says it is one (significance of reference time 0
   * analysis or 1 start of forecast), else null (unknown, e.g. 255). Never the file time.
   */
  run: number | null;
  /** Id of the manifest install that lists `file`, when there is one. */
  installId?: string;
  /** Load-time only, on a slot whose values were dropped: 1 where the field had a value. Folded into `valuedMask` (of the slots that survive the per-time dedup) by `buildLevelSeries`. */
  valued?: Uint8Array;
}

/** Shared by the slots of a series whose values were dropped (`compactIneligible`). */
const NO_VALUES = new Float32Array(0);

/** All the slots of ONE grid geometry, deduped per valid time (newest refTime, then later file name). */
export interface LevelSeries {
  grid: Grib2Grid;
  /** The one served datum of every slot of the series. */
  datum: LevelDatum;
  /** Files contributing slots to this grid, sorted. */
  files: string[];
  /** Deduped per valid time, sorted by time. */
  slots: LevelSlot[];
  /** Ids of the manifest installs that list the files of the series, sorted; empty for hand-dropped files. */
  installIds: string[];
  /**
   * Only on a series whose slot values were dropped (`compactIneligible`: a series that is not eligible is only
   * reported, never sampled): one value per node, 0 where ANY slot had a value, NaN elsewhere. Lets `/coverage` count
   * the valued nodes of the box without keeping every slot. A harmonic series has it too (0 at its nodes).
   */
  valuedMask?: Float32Array;
  /**
   * Set on an astronomical series (`harmonicLevel.ts`): valid at any time, a value at the same nodes always. Its `slots` are
   * empty as loaded; `levelDataAt` fills them for one request. The object is the same in every such view of the series.
   */
  harmonic?: { heightsAt(timeMs: number): (k: number) => number };
  /** On such a view, when the window has more steps than an instance may hold: how many (`slots` stops just past the limit). */
  windowSteps?: number;
}

/** The value of a slot at a grid index, metres; NaN = none. */
export const slotValue = (slot: LevelSlot, k: number): number => (slot.at ? slot.at(k) : slot.values[k]);

export interface WaterLevelData {
  dir: string;
  /** Files that contributed at least one slot. */
  files: string[];
  /** One entry per distinct grid geometry, finest resolution first (ties by file name). */
  series: LevelSeries[];
  /** Stable id of each series: the manifest install id(s), else `wl:<first file>`; see `waterLevelSeriesIds`. Independent of any box. */
  seriesIds: Map<LevelSeries, string>;
  /** The eligible series grouped and ranked as `waterLevelGroups` says. */
  groups: WaterLevelGroup[];
  /** Separation grids (paths under `dir`) that were applied. */
  datumGrids: string[];
  /**
   * `size:mtimeMs` of every water-level file and every separation grid that was read, by path under `dir`, as the loader
   * saw it (taken just before the read): what the loaded values are built from, never the live disk. `/coverage` source
   * ETags and the `/s104` ETag hash these.
   */
  fileSigs: Map<string, string>;
  /** Reasons for anything skipped during parsing. */
  warnings: string[];
}

/** The eligible series of one served datum (what one S-104 file holds). */
export interface WaterLevelGroup {
  verticalDatum: number;
  series: LevelSeries[];
}

/** One decoded water-level field, before its datum is settled. */
interface RawLevel {
  time: number;
  grid: Grib2Grid;
  values: Float64Array;
  refTime: number;
  run: number | null;
}

/** The reference time when it is the model run (significance 0 analysis or 1 start of forecast), else null. */
export function runOfField(f: Pick<Grib2Field, 'refTime' | 'refTimeSignificance'>): number | null {
  return (f.refTimeSignificance === 0 || f.refTimeSignificance === 1) && Number.isFinite(f.refTime) ? f.refTime : null;
}

/** Water-level fields of one decoded file (fields of other kinds are ignored; the surface only, see isUsableWaterLevelField). */
function rawLevels(fields: Grib2Field[]): RawLevel[] {
  const byKey: RawLevel[] = [];
  for (const f of fields) {
    if (!isUsableWaterLevelField(f)) continue;
    // Within one file, the same (time, grid, cycle) twice: the later message wins.
    const i = byKey.findIndex((s) => s.time === f.validTime && s.refTime === f.refTime && sameGrid(s.grid, f.grid));
    const slot: RawLevel = { time: f.validTime, grid: f.grid, values: f.values, refTime: f.refTime, run: runOfField(f) };
    if (i >= 0) byKey[i] = slot;
    else byKey.push(slot);
  }
  return byKey.sort((a, b) => a.time - b.time);
}

/** Identity of a served datum: series never mix two of them. */
function datumKey(d: LevelDatum): string {
  return JSON.stringify([
    d.fileDatum,
    d.method,
    d.servedDatum,
    d.eligible,
    d.reason ?? null,
    d.via?.grid ?? null,
    d.datumValidated === true,
  ]);
}

function makeLevelSeries(grid: Grib2Grid, datum: LevelDatum, raw: LevelSlot[]): LevelSeries {
  const ranked = raw.slice().sort((a, b) => a.time - b.time || b.refTime - a.refTime || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  const slots: LevelSlot[] = [];
  for (const s of ranked) if (slots.length === 0 || slots[slots.length - 1].time !== s.time) slots.push(s);
  const installIds = [...new Set(raw.map((s) => s.installId).filter((x): x is string => x !== undefined))].sort();
  return { grid, datum, files: [...new Set(raw.map((s) => s.file))].sort(), slots, installIds };
}

/** Group slots by grid geometry AND served datum into series (one slot per valid time), finest resolution first, then by first file name. */
export function buildLevelSeries(all: LevelSlot[]): LevelSeries[] {
  const groups: Array<{ grid: Grib2Grid; datum: LevelDatum; key: string; raw: LevelSlot[] }> = [];
  for (const s of all) {
    const key = datumKey(s.datum);
    let g = groups.find((x) => x.key === key && sameGrid(x.grid, s.grid));
    if (!g) groups.push((g = { grid: s.grid, datum: s.datum, key, raw: [] }));
    g.raw.push(s);
  }
  return groups
    .map(({ grid, datum, raw }) => {
      const series = makeLevelSeries(grid, datum, raw);
      if (raw.some((x) => x.valued)) {
        // Only the slots that survived the per-time dedup count (newest cycle, later file), as when values are kept.
        const mask = new Float32Array(grid.ni * grid.nj).fill(NaN);
        for (const sl of series.slots) if (sl.valued) for (let k = 0; k < mask.length; k++) if (sl.valued[k]) mask[k] = 0;
        series.valuedMask = mask;
        for (const x of raw) delete x.valued;
      }
      return series;
    })
    .sort((a, b) => {
      const ra = Math.abs(a.grid.di * a.grid.dj);
      const rb = Math.abs(b.grid.di * b.grid.dj);
      return ra !== rb ? ra - rb : a.files[0] < b.files[0] ? -1 : a.files[0] > b.files[0] ? 1 : 0;
    });
}

/**
 * Stable id of every series (`WaterLevelData.seriesIds`), deterministic and independent of any box: the id of the manifest install(s) that list its
 * files (joined with `+`), else `wl:<first file>` (a hand-dropped file; `wl:` is reserved in the catalog's source ids).
 * Series that would share an id (one install, several grids or datums) get `@<served datum>:<grid>` and, if still
 * equal, `#<n>`. `/coverage` source ids and the order inside a group of `waterLevelGroups` use it.
 */
export function waterLevelSeriesIds(series: readonly LevelSeries[]): Map<LevelSeries, string> {
  const base = (s: LevelSeries): string => (s.installIds.length > 0 ? s.installIds.join('+') : `wl:${s.files[0]}`);
  const counts = new Map<string, number>();
  for (const s of series) counts.set(base(s), (counts.get(base(s)) ?? 0) + 1);
  const out = new Map<LevelSeries, string>();
  const taken = new Map<string, number>();
  for (const s of series) {
    let id = base(s);
    if ((counts.get(id) ?? 0) > 1) id += `@${s.datum.servedDatum}:${s.grid.ni}x${s.grid.nj}:${s.grid.lat0},${s.grid.lon0}`;
    const n = (taken.get(id) ?? 0) + 1;
    taken.set(id, n);
    out.set(s, n === 1 ? id : `${id}#${n}`);
  }
  return out;
}

/**
 * The eligible series grouped by served datum, one group per datum: what one S-104 file per datum is built from
 * (8c). The name counts, not only the S-100 code: 24 (localDatum) can stand for different datums. Series that are not
 * eligible are in no group.
 *
 * The groups are ordered by the served datum in `WATER_LEVEL_CONVERSION_PREFERENCE` order (chart datum first: lat, bscd2000, mllw,
 * lwd, msl), datums not in that list after them, ties by S-100 code. Derived, never configured or stored: `/s104` merged picks
 * the first group that has a value, so a fine MSL grid cannot outrank a LAT chart-datum grid.
 *
 * Inside a group: forecasts before astronomical series (which so take over where and when no forecast has a value), then
 * direct (the file's own datum) before converted, then finest grid first, then `waterLevelSeriesIds`.
 * The series of a group may overlap in space and time: 8c takes, per node and time, the first series that has a value.
 */
export function waterLevelGroups(data: WaterLevelData): WaterLevelGroup[] {
  return data.groups;
}

/** The groups of `waterLevelGroups`, computed once at load (`/coverage` lists its sources in the same order). */
export function rankGroups(series: readonly LevelSeries[], ids: ReadonlyMap<LevelSeries, string>): WaterLevelGroup[] {
  const ranked = [...series].sort((a, b) => {
    if (!a.harmonic !== !b.harmonic) return a.harmonic ? 1 : -1;
    const ra = a.datum.via ? 1 : 0;
    const rb = b.datum.via ? 1 : 0;
    if (ra !== rb) return ra - rb;
    const fa = Math.abs(a.grid.di * a.grid.dj);
    const fb = Math.abs(b.grid.di * b.grid.dj);
    if (fa !== fb) return fa - fb;
    return ids.get(a)! < ids.get(b)! ? -1 : ids.get(a)! > ids.get(b)! ? 1 : 0;
  });
  const byDatum = new Map<string, WaterLevelGroup & { datum: string }>();
  for (const s of ranked) {
    const code = s.datum.s100VerticalDatum;
    if (!s.datum.eligible || code === null) continue;
    const datum = s.datum.servedDatum;
    let g = byDatum.get(datum);
    if (!g) byDatum.set(datum, (g = { verticalDatum: code, series: [], datum }));
    g.series.push(s);
  }
  const rank = (datum: string): number => {
    const i = WATER_LEVEL_CONVERSION_PREFERENCE.indexOf(datum);
    return i === -1 ? WATER_LEVEL_CONVERSION_PREFERENCE.length : i;
  };
  return [...byDatum.values()]
    .sort((a, b) => rank(a.datum) - rank(b.datum) || a.verticalDatum - b.verticalDatum)
    .map(({ verticalDatum, series }) => ({ verticalDatum, series }));
}

// ── Datum of a file ──

/** Tag in a file name -> catalog datum (router-data rule R1 / WATER_LEVEL_FILE_TAGS, inverted). */
const TAG_DATUMS: ReadonlyMap<string, string> = new Map(Object.entries(WATER_LEVEL_FILE_TAGS).map(([datum, tag]) => [tag, datum]));

/** The last `_wl_<tag>` of a file name (followed by `_` or `.`); `region` only when the name is exactly `<region>_wl_<tag>.<ext>`. */
function parseWaterLevelName(file: string): { tag: string; region?: string } | null {
  const base = file.slice(file.lastIndexOf('/') + 1);
  // A lookahead, so markers may overlap: `cur_A_forecast_wl_wl_lat_2026…` (variant `wl`) has `_wl_wl` AND `_wl_lat`.
  let last: RegExpMatchArray | null = null;
  for (const m of base.matchAll(/(?=_wl_([A-Za-z0-9]+)(?=[_.]))/g)) last = m;
  if (!last) return null;
  const at = last.index!;
  const rest = base.slice(at + 4 + last[1].length);
  return { tag: last[1], ...(at > 0 && /^\.[^._]+$/.test(rest) ? { region: base.slice(0, at) } : {}) };
}

interface FileDatum {
  datum: string | null;
  method: string | null;
  region: string | null;
  /** The install's `datumValidated`: the catalog marked the file's own datum as validated (signalk-tidal-currents#53). */
  validated: boolean;
  /** Set when the datum is refused: the file is loaded (reported) but never eligible. */
  refused?: string;
}

/** The datum of one water-level file: manifest install first, else the R1 tag. Disagreeing or unknown = refused. */
function fileDatumOf(file: string, install: ManifestInstall | undefined): FileDatum {
  const named = parseWaterLevelName(file);
  const tagDatum = named ? TAG_DATUMS.get(named.tag) : undefined;
  const fromManifest = install?.verticalDatum || undefined;
  const base = {
    method: install?.datumMethod || null,
    region: install?.regionId ?? named?.region ?? null,
    validated: install?.datumValidated === true,
  };
  if (named && tagDatum === undefined)
    return {
      ...base,
      datum: null,
      refused: `unknown datum tag '${named.tag}' in the file name${fromManifest ? ` (the manifest says '${fromManifest}')` : ''}`,
    };
  if (fromManifest && tagDatum && fromManifest !== tagDatum)
    return {
      ...base,
      datum: null,
      refused: `datum tag '${named!.tag}' in the file name disagrees with the manifest datum '${fromManifest}'`,
    };
  const datum = fromManifest ?? tagDatum ?? null;
  if (datum === null)
    return { ...base, datum: null, refused: 'vertical datum unknown (no manifest entry and no _wl_<tag> in the file name)' };
  return { ...base, datum };
}

// ── Separation grids ──

interface SeparationFile {
  /** Path under the water-level directory (`datum/<source dir>/<catalog filename>`). */
  rel: string;
  fromDatum: string;
  toDatum: string;
  regionId: string | null;
  method: string | null;
  installId: string | null;
  sha256: string | null;
  datumValidated: boolean;
}

/** `<region_id>_sep_<fromTag>_<toTag>_<12 hex>.grb2` (catalog rule for separation grids). */
const SEPARATION_NAME_RE = /^(.+)_sep_([A-Za-z0-9]+)_([A-Za-z0-9]+)_[0-9a-f]{12}\.[^.]+$/;

/** Metadata of one grid file under `datum/`: the manifest install first, else its name; null = cannot tell (ignored). */
function separationFileOf(rel: string, install: ManifestInstall | undefined): SeparationFile | null {
  const m = SEPARATION_NAME_RE.exec(rel.slice(rel.lastIndexOf('/') + 1));
  const fromDatum = install?.fromDatum ?? (m ? TAG_DATUMS.get(m[2]) : undefined);
  const toDatum = install?.toDatum ?? (m ? TAG_DATUMS.get(m[3]) : undefined);
  if (!fromDatum || !toDatum) return null;
  return {
    rel,
    fromDatum,
    toDatum,
    regionId: install?.regionId ?? m?.[1] ?? null,
    method: install?.datumMethod ?? null,
    installId: install?.id ?? null,
    sha256: install?.sha256 ?? null,
    datumValidated: install?.datumValidated === true,
  };
}

interface LoadedSeparation {
  grid: Grib2Grid;
  values: Float64Array;
  validated: boolean;
}

export interface LoadWaterLevelOptions {
  /** Manifest installs: the datum of a file, the metadata of a separation grid and the grid a water-level install prefers (`datumDeps`). */
  installs?: readonly ManifestInstall[];
  /** File reader (default `fs.readFileSync`); lets a test count how often a grid is read. */
  readFile?: (absPath: string) => Buffer;
  /**
   * Drop the values of the slots of every series that is not eligible (they are only reported, never sampled) and keep
   * `valuedMask` instead. The store sets it; the default keeps everything (tests, tools).
   */
  compactIneligible?: boolean;
}

/** An install of a hand-editable manifest with only the fields of the right type kept; null when it cannot be used. */
function cleanInstall(i: unknown): ManifestInstall | null {
  if (!i || typeof i !== 'object') return null;
  const x = i as Record<string, unknown>;
  if (typeof x.id !== 'string' || typeof x.type !== 'string') return null;
  if (!Array.isArray(x.files) || !x.files.every((f) => typeof f === 'string' && f.length > 0)) return null;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
  return {
    ...(x as unknown as ManifestInstall),
    verticalDatum: str(x.verticalDatum),
    datumMethod: str(x.datumMethod),
    regionId: str(x.regionId),
    fromDatum: str(x.fromDatum),
    toDatum: str(x.toDatum),
    sha256: str(x.sha256),
    datumValidated: x.datumValidated === true ? true : undefined,
    datumDeps: Array.isArray(x.datumDeps) ? x.datumDeps.filter((d): d is string => typeof d === 'string') : undefined,
  };
}

/** The first dir segment `datum` (any case) marks the separation grids: never water level. */
function isDatumPath(rel: string): boolean {
  return rel.split('/')[0].toLowerCase() === 'datum';
}

/**
 * Parse every GRIB2 file in a directory (recursively) for water-level fields, settle each file's datum and apply the
 * separation grids where a file needs one. Files without any water-level field are skipped silently unless the parser
 * skipped messages in them (they are current files); a file with water-level fields but none usable, and an undecodable
 * file, add a warning. Everything under `datum/` is separation-grid input, never water level. Null when the directory
 * is absent or holds no GRIB file or no water-level field.
 *
 * Each separation grid is parsed at most once per call, however many files and slots use it.
 */
export function loadWaterLevelDir(dir: string, opts: LoadWaterLevelOptions = {}): WaterLevelData | null {
  if (!fs.existsSync(dir)) return null;
  const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p));
  const installsByFile = new Map<string, ManifestInstall>();
  for (const raw of opts.installs ?? []) {
    const i = cleanInstall(raw);
    if (!i || (i.type !== 'grib2-waterlevel' && i.type !== 'grib2-datum-separation')) continue;
    for (const f of i.files) {
      // Manifest paths are relative to the Data Directory; `dir` is its `waterlevel/` folder.
      const key = f.startsWith(`${WATERLEVEL_DIR}/`) ? f.slice(WATERLEVEL_DIR.length + 1) : f;
      if (!installsByFile.has(key)) installsByFile.set(key, i);
    }
  }
  const entries = listDataFilesRecursive(dir, GRIB_EXT_RE);
  const fileSigs = new Map<string, string>();
  /**
   * Reads a file of the folder and records its load signature. The signature must describe the bytes read: stat before AND
   * after the read; a file replaced meanwhile is read once more. If it changes again the last bytes are still returned but
   * the signature is `unstable:<sig>`, which never equals a real one (the ETag changes and the next stamp check reloads).
   */
  const readRecorded = (rel: string): Buffer => {
    const abs = path.join(dir, rel);
    const sigOf = (): string => {
      try {
        const st = fs.statSync(abs);
        return `${st.size}:${st.mtimeMs}`;
      } catch {
        return 'gone';
      }
    };
    let sig = sigOf();
    let buf: Buffer = Buffer.alloc(0);
    let stable = false;
    for (let attempt = 0; attempt < 2 && !stable; attempt++) {
      buf = readFile(abs);
      const after = sigOf();
      if (after === sig) stable = true;
      else sig = after;
    }
    fileSigs.set(rel, stable ? sig : `unstable:${sig}`);
    return buf;
  };
  const warnings: string[] = [];
  const slots: LevelSlot[] = [];
  const files: string[] = [];

  const separations: SeparationFile[] = [];
  for (const rel of entries.filter(isDatumPath)) {
    const sep = separationFileOf(rel, installsByFile.get(rel));
    if (sep) separations.push(sep);
    else warnings.push(`${rel}: separation grid whose datums cannot be told from the manifest or the file name — ignored`);
  }
  const loaded = new Map<string, LoadedSeparation | string>(); // string = why it could not be used
  const loadSeparation = (sep: SeparationFile): LoadedSeparation | string => {
    let r = loaded.get(sep.rel);
    if (r === undefined) {
      try {
        const buf = readRecorded(sep.rel);
        const field = parseGrib2(buf).fields.find(isUsableWaterLevelField);
        const validated =
          sep.datumValidated && sep.sha256 !== null && crypto.createHash('sha256').update(buf).digest('hex') === sep.sha256.toLowerCase();
        r = field ? { grid: field.grid, values: field.values, validated } : `separation grid ${sep.rel} has no usable field`;
      } catch (e) {
        r = `separation grid ${sep.rel} could not be read: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (typeof r === 'string') warnings.push(`${sep.rel}: ${r.replace(`separation grid ${sep.rel} `, '')}`);
      loaded.set(sep.rel, r);
    }
    return r;
  };
  const applied = new Set<string>();

  /** The served datum of one file's level on one grid, and the separation values to add. */
  const servedOn = (fd: FileDatum, install: ManifestInstall | undefined, grid: Grib2Grid): { datum: LevelDatum; sep?: Float64Array } => {
    if (fd.refused !== undefined) return { datum: unknownServedDatum(fd.refused) };
    const direct = resolveServedDatum(fd.datum, fd.method, [], fd.validated);
    if (direct.eligible || fd.datum === null) return { datum: direct };
    const usable: Array<ConversionCandidate<string> & { sep: SeparationFile; values: Float64Array }> = [];
    const unusable: Array<ConversionCandidate<string>> = [];
    for (const sep of separations) {
      if (sep.fromDatum !== fd.datum) continue;
      if (fd.region !== null && sep.regionId !== null && fd.region !== sep.regionId) continue;
      const bad = (unusableReason: string) => unusable.push({ toDatum: sep.toDatum, method: sep.method, grid: sep.rel, unusableReason });
      const l = loadSeparation(sep);
      if (typeof l === 'string') bad(l);
      else if (!sameGrid(l.grid, grid)) bad('separation grid does not match the water-level grid');
      else if (sep.method && (sep.method === 'raw' || !WATER_LEVEL_DATUM_METHODS.includes(sep.method)))
        bad(`separation grid ${sep.rel} has datum_method '${sep.method}', which a separation grid cannot have`);
      else usable.push({ toDatum: sep.toDatum, method: sep.method, grid: sep.rel, datumValidated: l.validated, sep, values: l.values });
    }
    // Several usable grids for one target datum: the one the install lists in `datumDeps`, else the lexically last name.
    const deps = install?.datumDeps ?? [];
    const best = new Map<string, (typeof usable)[number]>();
    for (const c of usable) {
      const cur = best.get(c.toDatum);
      const rank = (x: typeof c) => (x.sep.installId !== null && deps.includes(x.sep.installId) ? 1 : 0);
      if (!cur || rank(c) > rank(cur) || (rank(c) === rank(cur) && c.grid > cur.grid)) best.set(c.toDatum, c);
    }
    const candidates: Array<ConversionCandidate<string>> = [...best.values(), ...unusable.filter((u) => !best.has(u.toDatum))];
    const served = resolveServedDatum(fd.datum, fd.method, candidates);
    const used = served.via ? best.get(served.via.toDatum) : undefined;
    if (used) applied.add(used.grid);
    return { datum: served, sep: used?.values };
  };

  for (const name of entries) {
    if (isDatumPath(name)) continue;
    if (SEPARATION_NAME_RE.test(name.slice(name.lastIndexOf('/') + 1))) {
      warnings.push(`${name}: named like a separation grid but not under datum/ — not read as water level`);
      continue;
    }
    if (installsByFile.get(name)?.type === 'grib2-datum-separation') {
      warnings.push(`${name}: listed by a separation-grid install but not under datum/ — not read as water level`);
      continue;
    }
    try {
      const { fields, skipped } = parseGrib2(readRecorded(name));
      const isLevel = fields.some(isWaterLevelField);
      // A file that yields no water-level field keeps the skipped messages only when it yields nothing at all (an
      // undecodable file) or they are truncation reasons; a current file's other skips are the current loader's to report.
      for (const s of skipped) if (isLevel || fields.length === 0 || /truncated/.test(s)) warnings.push(`${name}: ${s}`);
      if (!isLevel && fields.length === 0 && skipped.length === 0) warnings.push(`${name}: no GRIB messages found (empty file)`);
      if (!isLevel) continue; // a current file: not ours
      const raw = rawLevels(fields);
      if (raw.length === 0) {
        warnings.push(`${name}: no usable water-level fields (surface level, discipline 10, category 3, parameter 1) found`);
        continue;
      }
      const install = installsByFile.get(name);
      const fd = fileDatumOf(name, install);
      if (fd.refused !== undefined) warnings.push(`${name}: ${fd.refused}`);
      const perGrid: Array<{ grid: Grib2Grid; datum: LevelDatum; sep?: Float64Array }> = [];
      for (const r of raw) {
        let g = perGrid.find((x) => sameGrid(x.grid, r.grid));
        if (!g) perGrid.push((g = { grid: r.grid, ...servedOn(fd, install, r.grid) }));
        let values: Float32Array;
        let valued: Uint8Array | undefined;
        if (opts.compactIneligible && !g.datum.eligible) {
          // Only reported, never sampled: keep which nodes ever have a value, not the values.
          valued = new Uint8Array(r.values.length);
          for (let k = 0; k < r.values.length; k++) if (!Number.isNaN(r.values[k])) valued[k] = 1;
          values = NO_VALUES;
        } else if (g.sep) {
          values = new Float32Array(r.values.length);
          for (let k = 0; k < values.length; k++) values[k] = r.values[k] + g.sep[k]; // NaN on either side stays NaN
        } else values = new Float32Array(r.values);
        slots.push({
          time: r.time,
          grid: r.grid,
          values,
          file: name,
          datum: g.datum,
          refTime: r.refTime,
          run: r.run,
          installId: install?.id,
          valued,
        });
      }
      files.push(name);
    } catch (e) {
      warnings.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (slots.length === 0) return null;
  const series = buildLevelSeries(slots);
  const seriesIds = waterLevelSeriesIds(series);
  return { dir, files, series, seriesIds, groups: rankGroups(series, seriesIds), datumGrids: [...applied].sort(), fileSigs, warnings };
}

/** Is `timeMs` inside the series' slots (plus the clamp slack)? Always for a harmonic series. */
export function levelSeriesInRange(series: LevelSeries, timeMs: number): boolean {
  return series.harmonic !== undefined || bracketIndex(series.slots, timeMs) >= 0;
}

/**
 * Water level in metres at a point from one series: bilinear in space (missing
 * corners dropped, weights renormalised), linear in time. Null when the time
 * is out of range, the point is outside the grid, or every contributing
 * corner is missing. Where only one of the two bracketing slots has a value,
 * that value is used (as the current sampler does). Not for a harmonic series,
 * whose slots hold no field.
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

/**
 * Water level at a point: the first series (finest grid first) that has a value. It ignores the datum (series of
 * different datums answer in turn) and the eligibility: an 8a helper for tests and tools. 8c must go through
 * `waterLevelGroups`, never this.
 */
export function waterLevelAt(data: WaterLevelData, lat: number, lon: number, timeMs: number): number | null {
  for (const s of data.series) {
    const v = waterLevelSeriesSample(s, lat, lon, timeMs);
    if (v !== null) return v;
  }
  return null;
}
