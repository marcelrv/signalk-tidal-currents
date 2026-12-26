// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /coverage` and `coverage()` on the in-process `tidalCurrentsS100` handle (src/currentsS100Api.ts; subproject 3
 * of docs/s100-design.md): which S-100 data the
 * plugin can serve for a box, in the user's priority order. Metadata only:
 * nothing is sampled, no prediction is made.
 *
 * Loaded on the first request by the stub in `api.ts` (`await import`), never
 * statically; keeps no module-level state or cache. Everything lives for one
 * request: the resolve context (`createResolveCtxForBox`, cached per stack
 * snapshot by `resolve.ts` as for any request), a few `fs.statSync` calls
 * for the ETags, and the DTOs.
 *
 * One source per dataset (stack entry id) that has data inside the box, in the order of the resolver's layers.
 * A dataset with nothing inside the box (the resolver's pre-filter is coarse: 10 degree buckets, station reach) is
 * not listed and in no file. A source describes its whole dataset (full extent, all valid times, finest
 * resolution), not the part near the box; only `nodesInBox` depends on the box.
 * A type-rank fallback layer (files no stack entry owns, or no stack at all) is split back into datasets by file,
 * as `datasetIdOfClaim` does; a dataset is never listed twice (but see depth). Ids are the vocabulary of the
 * samplers' `source=`, each sampler accepting its own kind: `sampleS111Grid` the stack ids of GRIB datasets and
 * `grib:<file>`; `sampleS111Stations` the stack ids of UTCEF / harmonic datasets, `utcef:<file>` and
 * `legacy:harmonic` (`LEGACY_HARMONIC_ID`, the legacy stations when the stack has no harmonic entry or its first harmonic entry has a reserved id). File =
 * dataset-relative path. The legacy stations are one source, listed when vector-capable stations are inside the box.
 *
 * GRIB depth: a dataset's series are deduped per valid time (shallowest depth wins), so one time never mixes
 * depths, but different times of one dataset can differ. A dataset with several depths is listed once PER DEPTH:
 * the same `id`, each entry with its own `depth`, its own `time` range / steps / count (only that depth's slots)
 * and its own `nodesInBox`, filed in the `files[]` group of its depth; `rank` is the position in `sources[]`.
 * A caller selects a depth with the sampler's `depth` parameter (that entry's `depth.depth`, 0 = surface): the
 * sampler then uses only the slots of that depth (windowing and bracketing included). Without `depth` it refuses a
 * window that mixes depths; the time window alone never selects a depth.
 * Known limitation: the GRIB loader keeps one slot per valid time and grid, the shallowest complete one, so a deeper
 * level at a time where a shallower complete level exists is dropped at load. `depth=<deeper>` cannot return it, and
 * the deeper entry here consistently lacks that time. Serving it needs a loader keyed by (time, depth).
 *
 * ETags: per source = id + manifest version + file stats + the data-dependent fields of the entry (extent,
 * resolution, depth, time), so the loaded data and the files on disk both move it; box-independent. The top-level
 * one hashes the whole body inputs (all sources with their `nodesInBox`, source-type order, reach, box, quantity,
 * budget, step cap and `COVERAGE_SCHEMA`).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ApiState, DatasetVersion, Req, Res } from './api.js';
import { BboxWrap, createResolveCtxForBox, normalizeLon, parseBboxWrap } from './bbox.js';
import { CURRENTS_API_PROVIDER_ID } from './currentsApi.js';
import type { CoverageBboxDto, CoverageDepthDto, CoverageDto, CoverageFileDto, CoverageSourceDto } from './currentsS100Api.js';
import { GridSeries, gribSubsetSeries } from './gribcurrents.js';
import { isVectorCapable } from './predict.js';
import { CtxLayer, ResolveCtx, stationReachKm } from './resolve.js';
import { S100_DEFAULT_BUDGET, S100_MAX_STEPS, gridHasValueInBox, gridNodesInBox, gridValuedNodesInBox } from './s100Sample.js';
import { S100_DEFAULT_STEP_MS, ranksIn } from './s100SampleStations.js';
import { isUnselectableSourceId, legacyHarmonicLabel } from './s100Types.js';
import type { LevelSeries, LevelSlot, WaterLevelData } from './gribwaterlevel.js';
import { ServedDatum, resolveServedDatum } from './waterLevelDatum.js';

/** Version of the `/coverage` body shape; part of the top-level ETag so an upgrade that changes the body changes it. */
export const COVERAGE_SCHEMA = 2;

export type CoverageQuantity = 'current' | 'waterLevel';

// ── Water level: datum vocabulary and the S-104 eligibility rule ──

// One rule for the catalog, the download planner and /coverage: defined in waterLevelDatum.ts, re-exported here.
export { WATER_LEVEL_DATUMS, WATER_LEVEL_DATUM_METHODS, waterLevelEligibility } from './waterLevelDatum.js';
export type { WaterLevelEligibility } from './waterLevelDatum.js';

/**
 * The `datumValidated` default of a water-level source without a catalog flag: eligible for S-104 but not validated.
 * A source is validated per its catalog `datum_validated` (separation grid, router-data#56; or the file on its own chart
 * datum, router-data#55).
 */
export const WATER_LEVEL_DATUM_VALIDATED = false as const;

/**
 * A water-level source for the builder: `waterLevelSourcesOf` makes them from the loaded water-level data (the lazy
 * store of `waterLevelStore.ts`); tests pass them directly. The caller has already restricted them to the box.
 * `datum` / `datumMethod` are the file's own. `served` (the result of `resolveServedDatum`, the loader's rule) decides
 * eligibility and the served datum; without it the file's own datum is judged directly.
 */
export interface WaterLevelSourceInput {
  id: string;
  extent: CoverageSourceDto['extent'];
  resolution: CoverageSourceDto['resolution'];
  time: CoverageSourceDto['time'];
  nodesInBox: number;
  version?: CoverageSourceDto['version'];
  lastUpdated: string | null;
  /** The model run of the source's data (`waterLevelRunOf`), ISO 8601 UTC; absent when unknown. */
  issued?: string;
  datum: string | null;
  datumMethod: string | null;
  served?: ServedDatum<string>;
  /** An astronomical source (a height grid), not a forecast. */
  harmonic?: boolean;
  /** Default: a hash of the other fields. */
  etag?: string;
}

export interface CoverageOptions {
  /** Absent = both. */
  quantity?: CoverageQuantity;
  /** Water-level sources, listed after the current sources in the order given. */
  waterLevelSources?: readonly WaterLevelSourceInput[];
}

// ── Small helpers ──

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;
/**
 * Outward rounding at 1e-6 degrees (west down, east up): a positive-width arc never shrinks or collapses when it is
 * rounded (stations at 179.9999996 and -179.9999996 are 8e-7 degrees apart, not the same meridian). Only float noise
 * is forgiven: a value within 1e-6 scaled units (1e-12 degrees) of a 1e-6 step counts as on it, so 4.35 and 0.1 + 0.2
 * stay 4.35 and 0.3 whatever their binary form, while a real offset such as 4.00000000005 still rounds outward. The
 * tolerance is absolute, so it is identical for latitude and longitude, either sign, and near zero.
 */
const NOISE6 = 1e-6;
const floor6 = (x: number): number => Math.floor(x * 1e6 + NOISE6) / 1e6 + 0; // + 0: no -0
const ceil6 = (x: number): number => Math.ceil(x * 1e6 - NOISE6) / 1e6 + 0;
const mod360 = (x: number): number => ((x % 360) + 360) % 360;

const sha = (s: string): string => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

/** ISO 8601 duration of a whole number of ms: PT1H, PT30M, PT1H30M, PT0.5S. */
export function isoDuration(ms: number): string {
  let s = ms / 1000;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  let out = 'PT';
  if (h) out += `${h}H`;
  if (m) out += `${m}M`;
  if (s || !(h || m)) out += `${round6(s)}S`;
  return out;
}

/**
 * Smallest arc of longitudes that covers all the given arcs (`start` in degrees, any frame; `width` >= 0),
 * as `west` in [-180, 180) and `east` in (-180, 180]; `west > east` when it crosses +-180. The circle minus its
 * largest uncovered gap; fully covered = -180..180; no arcs = null (nothing to span).
 */
export function unionArcs(arcs: ReadonlyArray<{ start: number; width: number }>): { west: number; east: number } | null {
  if (arcs.length === 0) return null;
  if (arcs.some((a) => a.width >= 360)) return { west: -180, east: 180 };
  const iv: Array<[number, number]> = [];
  for (const a of arcs) {
    const s = mod360(a.start);
    const e = s + a.width;
    if (e <= 360) iv.push([s, e]);
    else iv.push([s, 360], [0, e - 360]);
  }
  iv.sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of iv) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  if (merged.length === 0) return { west: -180, east: 180 };
  let gap = -1;
  let at = 0;
  for (let i = 0; i < merged.length; i++) {
    const next = i + 1 < merged.length ? merged[i + 1][0] : merged[0][0] + 360;
    const g = next - merged[i][1];
    if (g > gap) {
      gap = g;
      at = i;
    }
  }
  if (gap <= 0) return { west: -180, east: 180 };
  const startAt = merged[(at + 1) % merged.length][0];
  const width = mod360(merged[at][1] - startAt) || (merged.length === 1 ? merged[0][1] - merged[0][0] : 0);
  if (width === 0) {
    // A single longitude: one value, 180 rather than -180 on the antimeridian.
    const x = normalizeLon(startAt);
    if (x === -180) return { west: 180, east: 180 };
    // Outward per side (not nearest): the point itself stays inside its own extent.
    return { west: floor6(x), east: ceil6(x) };
  }
  // Round outward in the unwrapped frame first: normalising before rounding could push the ends past each other.
  const uw = floor6(startAt);
  let ue = ceil6(startAt + width);
  // The tolerance is for decimal noise; a real (positive-width) arc narrower than it must not collapse to a point.
  if (ue <= uw) ue = (Math.round(uw * 1e6) + 1) / 1e6;
  if (ue - uw >= 360 - 1e-9) return { west: -180, east: 180 };
  // The unwrapped ends are on the 1e-6 grid; normalising adds float noise, so snap back (exact on grid values).
  const west = round6(normalizeLon(uw));
  let east = round6(normalizeLon(ue));
  if (east <= -180) east = 180;
  return { west, east };
}

/** Distinct intervals (ms) between consecutive times of each list, ascending. */
function stepsOf(timeLists: ReadonlyArray<readonly number[]>): number[] {
  const out = new Set<number>();
  for (const list of timeLists) for (let i = 1; i < list.length; i++) out.add(list[i] - list[i - 1]);
  return [...out].filter((d) => d > 0).sort((a, b) => a - b);
}

/** True when the install's files (relative to the data dir of its type) include both files of the loaded harmonic pair. */
function ownsPair(dir: string, files: ReadonlySet<string> | undefined, loaded: { harmonic: string; idx: string }): boolean {
  if (!files) return false;
  const norm = (p: string): string => path.normalize(p).split(path.sep).join('/');
  const owned = new Set([...files].map(norm));
  const rel = (f: string): string => norm(path.isAbsolute(f) ? path.relative(path.resolve(dir), f) : f);
  return owned.has(rel(loaded.harmonic)) && owned.has(rel(loaded.idx));
}

/** One stat per file per request: the ETag and `lastUpdated` of every source read the same observation. */
type StatMemo = Map<string, { size: number; mtimeMs: number } | null>;

function statOf(memo: StatMemo, dir: string, rel: string): { size: number; mtimeMs: number } | null {
  const abs = path.isAbsolute(rel) ? rel : path.join(dir, rel);
  let st = memo.get(abs);
  if (st === undefined) {
    try {
      const x = fs.statSync(abs);
      st = { size: x.size, mtimeMs: x.mtimeMs };
    } catch {
      st = null;
    }
    memo.set(abs, st);
  }
  return st;
}

function statSig(i: Ident, rel: string): string {
  const st = statOf(i.stats, i.dir, rel);
  return st ? `${rel}:${st.size}:${st.mtimeMs}` : `${rel}:gone`;
}

function mtimeMax(i: Ident): number | null {
  let max: number | null = null;
  for (const f of i.files) {
    const m = statOf(i.stats, i.dir, f)?.mtimeMs; // a file gone since the load: no time from it
    if (m !== undefined && (max === null || m > max)) max = m;
  }
  return max;
}

/** What a source needs besides its metadata: where its files are and which version info the manifest has. */
interface Ident {
  id: string;
  dir: string;
  files: readonly string[];
  version: DatasetVersion | undefined;
  /** The request's stat memo (shared by every source of one answer). */
  stats: StatMemo;
}

/** Expected shapes of the manifest fields: a timestamp that parses, a hex sha256. Anything else is not passed through. */
const isTimestamp = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && Number.isFinite(Date.parse(v));
const isSha256 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);

function versionDto(v: DatasetVersion | undefined): CoverageSourceDto['version'] {
  if (!v) return undefined;
  const out: NonNullable<CoverageSourceDto['version']> = {};
  if (isTimestamp(v.cycle)) out.cycle = v.cycle;
  if (isTimestamp(v.downloadedAt)) out.downloadedAt = v.downloadedAt;
  if (isSha256(v.sha256)) out.sha256 = v.sha256;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Dataset id + manifest version fields (when known) + size and mtime of each file + what the answer says about the
 * data (extent, resolution, depth, time: the loaded data can lag the files on disk until the next re-stat, so the
 * file stats alone do not tell when the body changes). Box-independent: `nodesInBox` is not part of it.
 */
function sourceEtag(i: Ident, dto: Omit<CoverageSourceDto, 'rank' | 'etag'>): string {
  const v = versionDto(i.version);
  const parts = [
    i.id,
    v?.cycle ?? '',
    v?.downloadedAt ?? '',
    v?.sha256 ?? '',
    ...[...i.files].sort().map((f) => statSig(i, f)),
    JSON.stringify([dto.kind, dto.layout, dto.extent, dto.resolution, dto.depth ?? null, dto.time]),
  ];
  return `"s-${sha(parts.join('\n'))}"`;
}

function lastUpdated(i: Ident): string | null {
  const t = isTimestamp(i.version?.downloadedAt) ? Date.parse(i.version.downloadedAt) : NaN;
  if (Number.isFinite(t)) return new Date(t).toISOString();
  const m = mtimeMax(i);
  return m === null ? null : new Date(m).toISOString();
}

const currentDepth = (d: number | null): CoverageDepthDto | null =>
  d !== null && d > 0 ? { kind: 'heightOrDepth', depth: d, verticalDatum: 3 } : null;

// ── Current sources ──

type Slots = GridSeries['slots'];

/** The source being assembled for one dataset id: its pieces, in the order they were found. */
interface Draft {
  id: string;
  kind: 'grib' | 'utcef' | 'legacy';
  /** Files to stat for the ETag. */
  files: Set<string>;
  parts: Array<{ series: GridSeries; slots: Slots }>;
}

interface StationStats {
  arcs: Array<{ start: number; width: number }>;
  south: number;
  north: number;
  /** Stations of the dataset inside the box. */
  inBox: number;
  files: Set<string>;
}

type SourceOut = { dto: Omit<CoverageSourceDto, 'rank'>; ident: Ident };

/** One series of a grid dataset with the slots of one depth. */
interface GridPiece {
  series: GridSeries;
  slots: Slots;
}

/**
 * A stack dataset whose id is `merged` or a `grib:` / `utcef:` / `legacy:` label (a manifest from an older plugin;
 * the catalog now drops such ids) cannot be selected: the samplers read it as their own vocabulary. Not listed.
 * `orphan:` ids are the plugin's own (index.ts) and stay.
 */
const unselectable = isUnselectableSourceId;

/**
 * `skipCounts`: the box-independent listing of {@link coverageSnapshot}. Nothing is counted or scanned per node or per
 * station for the box (no `nodesInBox`, no `gridNodesInBox` / `gridHasValueInBox` / `ranksIn`): every dataset counts as
 * reaching the box, and `nodesInBox` is meaningless. Off for `/coverage`, whose output is unchanged.
 */
function currentSources(state: ApiState, ctx: ResolveCtx, box: BboxWrap, skipCounts = false): SourceOut[] {
  const statMemo: StatMemo = new Map();
  const versions = state.datasetVersions?.();
  const out: SourceOut[] = [];
  const seen = new Set<string>();
  const stackIndex = new Map<string, number>();
  ctx.snapshot.forEach((l, i) => l.datasetId !== undefined && !stackIndex.has(l.datasetId) && stackIndex.set(l.datasetId, i));

  /** Dataset of a file of `type`: the first stack entry (priority order) that owns it, else `grib:<file>` / `utcef:<file>` (the samplers' label, and their `source=`). */
  const datasetOfFile = (type: 'grib2' | 'utcef', file: string | undefined): string => {
    const owner = ctx.snapshot.find(
      (l) =>
        l.stack && l.type === type && l.datasetId !== undefined && !unselectable(l.datasetId) && file !== undefined && l.files?.has(file),
    );
    if (owner) return owner.datasetId!;
    return type === 'grib2' ? `grib:${file ?? 'unknown'}` : `utcef:${file ?? 'unknown'}`;
  };

  // GRIB: a stack layer is its dataset; a fallback layer's series are split by the file of each slot.
  // The pruned `ctx.layers` only decide membership and order; what a dataset says about itself (extent, times,
  // resolution, depths) comes from the same layer of `ctx.fullLayers`, so it does not depend on the box.
  const gribDrafts = new Map<string, Draft>();
  const gribOrder: string[] = [];
  const draftOf = (id: string): Draft => {
    let d = gribDrafts.get(id);
    if (!d) {
      gribDrafts.set(id, (d = { id, kind: 'grib', files: new Set(), parts: [] }));
      gribOrder.push(id);
    }
    return d;
  };
  const fullOf = (layer: CtxLayer): CtxLayer =>
    ctx.fullLayers.find((f) => f.type === 'grib2' && f.stack === layer.stack && f.datasetId === layer.datasetId) ?? layer;

  // UTCEF: one pass over the stations (request-scoped), grouped by FILE; a dataset is then the merge of its files.
  let utcefByFile: Map<string, StationStats> | null = null;
  const utcefFileStats = (): Map<string, StationStats> => {
    if (utcefByFile) return utcefByFile;
    utcefByFile = new Map();
    const items = ctx.utcef!.currentStations;
    const inBox = skipCounts ? null : new Set(ranksIn(ctx.utcefIndex!.points, box));
    for (let r = 0; r < items.length; r++) {
      const st = items[r];
      const key = st.file ?? '';
      let s = utcefByFile.get(key);
      if (!s) utcefByFile.set(key, (s = { arcs: [], south: 90, north: -90, inBox: 0, files: new Set() }));
      s.arcs.push({ start: st.longitude, width: 0 });
      if (st.latitude < s.south) s.south = st.latitude;
      if (st.latitude > s.north) s.north = st.latitude;
      if (!inBox || inBox.has(r)) s.inBox++;
      if (st.file !== undefined) s.files.add(st.file);
    }
    return utcefByFile;
  };
  const mergeStats = (parts: StationStats[]): StationStats => {
    const m: StationStats = { arcs: [], south: 90, north: -90, inBox: 0, files: new Set() };
    for (const p of parts) {
      for (const a of p.arcs) m.arcs.push(a);
      m.south = Math.min(m.south, p.south);
      m.north = Math.max(m.north, p.north);
      m.inBox += p.inBox;
      for (const f of p.files) m.files.add(f);
    }
    return m;
  };
  /**
   * A named (stack) dataset is built from its OWN files, as `sampleS111Stations({ source: id })` answers it, so a file
   * two datasets share counts for both. The stack's own fallback labels (`utcef:<file>`, files no stack entry owns) are
   * first-owner attribution, as the sampler's merged answer labels them.
   */
  const utcefStatsOfDataset = (files: ReadonlySet<string>): StationStats => {
    const byFile = utcefFileStats();
    return mergeStats([...files].map((f) => byFile.get(f)).filter((x): x is StationStats => !!x));
  };
  let unownedStats: Map<string, StationStats> | null = null;
  const utcefUnownedStats = (): Map<string, StationStats> => {
    if (unownedStats) return unownedStats;
    const groups = new Map<string, StationStats[]>();
    for (const [file, st] of utcefFileStats()) {
      const id = datasetOfFile('utcef', file === '' ? undefined : file);
      if (stackIndex.has(id)) continue; // owned by a stack dataset: that one describes it
      let list = groups.get(id);
      if (!list) groups.set(id, (list = []));
      list.push(st);
    }
    unownedStats = new Map([...groups].map(([id, list]) => [id, mergeStats(list)]));
    return unownedStats;
  };

  const stationsDto = (
    id: string,
    stats: Pick<StationStats, 'arcs' | 'south' | 'north' | 'inBox'>,
    ident: Ident,
  ): SourceOut['dto'] | null => {
    const span = unionArcs(stats.arcs);
    if (!span || stats.inBox === 0) return null; // no stations, or none in the box: not listed
    const dto: Omit<CoverageSourceDto, 'rank' | 'etag'> = {
      id,
      kind: 'harmonicPrediction',
      quantity: 'current',
      dataDynamicity: 2,
      layout: 'stations',
      dataCodingFormat: 1,
      extent: { west: span.west, south: floor6(stats.south), east: span.east, north: ceil6(stats.north) },
      resolution: null, // TODO(router-data#29): UTCEF metadata.grid gives a resolution
      depth: null,
      time: anyTime(),
      nodesInBox: stats.inBox,
      ...(versionDto(ident.version) ? { version: versionDto(ident.version) } : {}),
      lastUpdated: lastUpdated(ident),
    };
    return { ...dto, etag: sourceEtag(ident, dto) };
  };

  const order: Array<() => void> = [];
  const subsetOf = new Map<string, GridSeries[]>();
  // Per unowned file: does any of its grids have nodes in the box? Each unowned file is its own dataset, and a dataset with
  // no node in the box is never listed, so such a file's subset (a dedup + cell mask) is not built at all.
  const gridInBox = new Map<GridSeries['grid'], boolean>();
  const fileInBox = new Map<string, boolean>();
  const fileTouchesBox = (file: string): boolean => {
    if (skipCounts) return true;
    let r = fileInBox.get(file);
    if (r !== undefined) return r;
    r = false;
    for (const s of ctx.grib?.series ?? []) {
      if (!s.files.includes(file)) continue;
      let b = gridInBox.get(s.grid);
      if (b === undefined) gridInBox.set(s.grid, (b = gridNodesInBox(s.grid, box) > 0));
      if (b) r = true;
    }
    fileInBox.set(file, r);
    return r;
  };
  for (const layer of ctx.layers) {
    // A reserved-id harmonic layer is still the one legacy source (the resolver keeps only the first harmonic layer): it is
    // listed under the label the sampler uses (legacyHarmonicLabel), not under the reserved id.
    if (layer.type !== 'harmonic' && unselectable(layer.datasetId)) continue;
    if (layer.type === 'grib2') {
      const full = fullOf(layer);
      for (const series of full.series ?? []) {
        if (layer.datasetId !== undefined) {
          const d = draftOf(layer.datasetId);
          d.parts.push({ series, slots: series.slots });
          for (const f of layer.files ?? series.files) d.files.add(f);
          continue;
        }
        // Unstacked files: each is its own dataset, described from its own subset exactly as `source=grib:<file>`
        // samples it (a file whose valid times another unstacked file shadows in the merged series still counts).
        // A file a stack dataset owns is described by that stack layer instead (it would be counted twice).
        for (const file of series.files) {
          const id = datasetOfFile('grib2', file);
          if (stackIndex.has(id)) continue;
          if (!fileTouchesBox(file)) continue;
          // Cost note: gribSubsetSeries rebuilds the cell mask of this file, once per unowned file per request. This branch is
          // only reached without a dataset stack, or in the (at most 5 s) rank-refresh window, so it is not cached.
          let subset = subsetOf.get(file);
          if (!subset) subsetOf.set(file, (subset = gribSubsetSeries(ctx.grib!, new Set([file]))));
          const own = subset.find((s) => s.grid === series.grid);
          if (!own) continue;
          const d = draftOf(id);
          d.parts.push({ series: own, slots: own.slots });
          d.files.add(file);
        }
      }
      // Position: where the first piece of each new GRIB dataset was found, in layer order.
      for (const id of gribOrder) {
        if (seen.has(id)) continue;
        seen.add(id);
        order.push(() => out.push(...gribSources(gribDrafts.get(id)!)));
      }
    } else if (layer.type === 'utcef') {
      if (!ctx.utcef || !ctx.utcefIndex) continue;
      // A stack layer is its dataset, from its own files. A fallback layer: the files no stack entry owns, grouped
      // as `utcef:<file>`, those with stations in the box.
      const stats = layer.datasetId === undefined ? utcefUnownedStats() : undefined;
      const ids = layer.datasetId !== undefined ? [layer.datasetId] : [...stats!.keys()].filter((id) => (stats!.get(id)?.inBox ?? 0) > 0);
      for (const id of ids) {
        if (seen.has(id)) continue;
        const s = stats
          ? stats.get(id)
          : utcefStatsOfDataset(
              layer.files ?? new Set([...utcefFileStats().keys()].filter((f) => datasetOfFile('utcef', f === '' ? undefined : f) === id)),
            );
        if (!s) continue;
        seen.add(id);
        order.push(() => {
          const files = layer.datasetId !== undefined && layer.files ? new Set<string>(layer.files) : s.files;
          const ident: Ident = { id, dir: ctx.utcef!.dir, files: [...files], version: versions?.get(id), stats: statMemo };
          const dto = stationsDto(id, s, ident);
          if (dto) out.push({ dto, ident });
        });
      }
    } else if (ctx.harmonics && ctx.legacyIndex) {
      // Legacy harmonic stations (one source: the legacy data has no per-file provenance).
      // One legacy source, under the label of the first stack harmonic entry (a later harmonic entry is not a second source).
      const id = legacyHarmonicLabel(ctx.snapshot);
      const owner = layer.datasetId === id ? layer : ctx.snapshot.find((l) => l.datasetId === id && l.stack && l.type === 'harmonic');
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(() => {
        const index = ctx.legacyIndex!.index;
        const capable = ctx.legacyIndex!.capable;
        const arcs = capable.map((s) => ({ start: s.longitude, width: 0 }));
        const south = capable.reduce((a, s) => Math.min(a, s.latitude), 90);
        const north = capable.reduce((a, s) => Math.max(a, s.latitude), -90);
        const inBox = skipCounts ? capable.length : ranksIn(index, box).filter((r) => isVectorCapable(index.items[r])).length;
        // The pair the data was loaded from (recorded at load time): two stats, no directory walk.
        const loaded = ctx.harmonics!.loadedFiles;
        const ident: Ident = {
          id,
          dir: ctx.harmonics!.sourceDir,
          files: loaded ? [loaded.harmonic, loaded.idx] : [],
          // The manifest's version describes the install's files: only when they are the loaded pair (a hand-dropped
          // pair that outranked the install is not that version).
          version: loaded && ownsPair(ctx.harmonics!.sourceDir, owner?.files, loaded) ? versions?.get(id) : undefined,
          stats: statMemo,
        };
        const dto = stationsDto(id, { arcs, south, north, inBox }, ident);
        if (dto) out.push({ dto, ident });
      });
    }
  }

  /**
   * One entry per depth of a grid dataset (the shallowest first; a dataset at one depth is one entry). Each entry
   * describes only the slots of its depth: its times, extent and resolution come from the series that have such a slot.
   * A caller selects a depth with the sampler's `depth` parameter.
   */
  const gribSources = (d: Draft): SourceOut[] => {
    const ident: Ident = { id: d.id, dir: ctx.grib!.dir, files: [...d.files], version: versions?.get(d.id), stats: statMemo };
    const byDepth = new Map<number, GridPiece[]>();
    for (const { series, slots } of d.parts) {
      const here = new Map<number, Slots>();
      for (const s of slots) {
        const dep = Math.max(0, Math.round(s.depth * 1e6) / 1e6);
        let list = here.get(dep);
        if (!list) here.set(dep, (list = []));
        list.push(s);
      }
      for (const [dep, list] of here) {
        let pieces = byDepth.get(dep);
        if (!pieces) byDepth.set(dep, (pieces = []));
        pieces.push({ series, slots: list });
      }
    }
    const result: SourceOut[] = [];
    for (const dep of [...byDepth.keys()].sort((a, b) => a - b)) {
      const parts = byDepth.get(dep)!;
      const arcs: Array<{ start: number; width: number }> = [];
      let south = 90;
      let north = -90;
      let nodes = 0;
      let defined = false;
      let finest: GridSeries['grid'] | undefined;
      const times = new Set<number>();
      for (const { series, slots } of parts) {
        const g = series.grid;
        const lonSpan = (g.ni - 1) * g.di;
        arcs.push({ start: g.lon0, width: g.globalLon || lonSpan >= 360 - g.di / 2 ? 360 : lonSpan });
        south = Math.min(south, g.lat0);
        north = Math.max(north, g.lat0 + (g.nj - 1) * g.dj);
        const here = skipCounts ? 1 : gridNodesInBox(g, box);
        nodes += here;
        // Listed only if the sampler would write a value in the box (a node's own stored u and v at this depth), not just a node.
        if (here > 0 && !defined) defined = skipCounts || gridHasValueInBox(slots === series.slots ? series : { ...series, slots }, box);
        if (!finest || g.di * g.dj < finest.di * finest.dj) finest = g;
        for (const s of slots) times.add(s.time);
      }
      const span = unionArcs(arcs);
      if (!span || nodes === 0 || !defined) continue; // nothing (or only land) in the box: not listed
      const sorted = [...times].sort((a, b) => a - b);
      const dto: Omit<CoverageSourceDto, 'rank' | 'etag'> = {
        id: d.id,
        kind: 'gribForecast',
        quantity: 'current',
        dataDynamicity: 5,
        layout: 'grid',
        dataCodingFormat: 2,
        extent: { west: span.west, south: floor6(south), east: span.east, north: ceil6(north) },
        resolution: finest ? { dLon: round6(finest.di), dLat: round6(finest.dj) } : null,
        depth: currentDepth(dep),
        time: {
          start: new Date(sorted[0]).toISOString(),
          end: new Date(sorted[sorted.length - 1]).toISOString(),
          steps: stepsOf([sorted]).map(isoDuration), // one axis: the same sorted distinct times as start / end / count
          count: sorted.length,
        },
        nodesInBox: nodes,
        ...(versionDto(ident.version) ? { version: versionDto(ident.version) } : {}),
        lastUpdated: lastUpdated(ident),
      };
      result.push({ dto: { ...dto, etag: sourceEtag(ident, dto) }, ident });
    }
    return result;
  };
  for (const make of order) make();
  return out;
}

// ── Change snapshot ──

/** One current entry of the box-independent listing, as the change events key and compare them. */
export interface CoverageSnapshotEntry {
  quantity: 'current' | 'waterLevel';
  id: string;
  depth: CoverageDepthDto | null;
  /** = `/coverage` `sources[].etag` of this entry. */
  etag: string;
  /** Position in the listing (the user's priority order). */
  rank: number;
  extent: { west: number; south: number; east: number; north: number };
}

/** The time of a source that predicts any time. */
const anyTime = (): CoverageSourceDto['time'] => {
  const step = isoDuration(S100_DEFAULT_STEP_MS);
  return { start: null, end: null, steps: [step], defaultStep: step };
};

const WORLD_BOX: BboxWrap = {
  west: -180,
  south: -90,
  east: 180,
  north: 90,
  crosses: false,
  parts: [{ west: -180, south: -90, east: 180, north: 90 }],
};

/**
 * The entries of every dataset in priority order, for change events: the same enumeration and the same per-entry ETag as
 * `/coverage` (so an event's `etag` equals what `/coverage` reports), over the whole world and WITHOUT counting nodes
 * or stations for a box: O(datasets) (plus one pass over a UTCEF dataset's stations for its extent). `level` is the
 * loaded water-level data (the caller awaits the holder; null = none). Empty when nothing is loaded.
 */
export function coverageSnapshot(state: ApiState, level: WaterLevelData | null = null): CoverageSnapshotEntry[] {
  const out: CoverageSnapshotEntry[] = [];
  if (!noCurrentData(state)) {
    const ctx = createResolveCtxForBox(state, stationReachKm(state), WORLD_BOX);
    for (const s of currentSources(state, ctx, WORLD_BOX, true))
      out.push({ quantity: 'current', id: s.dto.id, depth: s.dto.depth ?? null, etag: s.dto.etag, rank: out.length, extent: s.dto.extent });
  }
  // Water level follows the currents, as in /coverage: same ids, same ETags (the source's own), rank = position after them.
  if (level)
    for (const w of waterLevelSourcesOf(level, WORLD_BOX, true))
      out.push({ quantity: 'waterLevel', id: w.id, depth: null, etag: w.etag!, rank: out.length, extent: w.extent });
  return out;
}

/** The source-type order of the resolver (the dataset stack orders within a type); shared with the `/s111` ETag. */
export const sourceTypeOrder = (state: ApiState): string[] =>
  state.sourcePriority ?? (state.preferGrib === false ? ['utcef', 'harmonic', 'grib2'] : ['grib2', 'utcef', 'harmonic']);

// ── Files ──

function filesOf(sources: readonly CoverageSourceDto[]): CoverageFileDto[] {
  const groups = new Map<string, CoverageFileDto>();
  for (const s of sources) {
    if (s.quantity === 'current') {
      const depthKey = s.depth ? `d${s.depth.depth}` : 'surface';
      const key = `S-111|${s.layout}|${depthKey}`;
      const g = groups.get(key);
      if (g) g.sources.push(s.id);
      else
        groups.set(key, {
          product: 'S-111',
          layout: s.layout,
          dataCodingFormat: s.dataCodingFormat,
          depth: s.depth ?? null,
          sources: [s.id],
        });
    } else if (s.s104Eligible && typeof s.s100VerticalDatum === 'number') {
      // By name too: code 24 (localDatum) can stand for different datums.
      const key = `S-104|${s.s100VerticalDatum}|${s.servedDatum}`;
      const g = groups.get(key);
      if (g) g.sources.push(s.id);
      else groups.set(key, { product: 'S-104', layout: 'grid', dataCodingFormat: 2, verticalDatum: s.s100VerticalDatum, sources: [s.id] });
    }
  }
  // Map keeps insertion order = the rank of each group's first source.
  return [...groups.values()];
}

// ── The answer ──

/** Normalised box for the ETag and the answer: the numbers as parsed, west > east kept. */
const bboxDto = (box: BboxWrap): CoverageBboxDto => ({
  west: box.west,
  south: box.south,
  east: box.east,
  north: box.north,
  crosses: box.crosses,
});

/**
 * The coverage answer for a box. Sync: stats a few files, samples nothing.
 * `sources` follow the resolver's layer order (the user's priority); water-level sources come after.
 */
export function buildCoverage(state: ApiState, box: BboxWrap, opts: CoverageOptions = {}): CoverageDto {
  const quantity = opts.quantity;
  const reach = stationReachKm(state);
  const sources: Array<Omit<CoverageSourceDto, 'rank'>> = [];
  // Dataset ids in priority order from the snapshot this answer is built from: a swap of two datasets that leaves the
  // listed entries and ranks alone (one has no data in the box) still changes the order a client may rely on.
  let datasetOrder: Array<string | null> = [];
  if (quantity !== 'waterLevel') {
    const ctx = createResolveCtxForBox(state, reach, box);
    datasetOrder = ctx.snapshot.map((l) => l.datasetId ?? null);
    for (const s of currentSources(state, ctx, box)) sources.push(s.dto);
  }
  if (quantity !== 'current') {
    for (const w of opts.waterLevelSources ?? []) {
      const { datum, datumMethod, served: given, etag, harmonic, ...rest } = w;
      const served = given ?? resolveServedDatum(datum, datumMethod);
      sources.push({
        ...rest,
        kind: harmonic ? 'harmonicPrediction' : 'gribForecast',
        quantity: 'waterLevel',
        dataDynamicity: harmonic ? 2 : 5,
        layout: 'grid',
        dataCodingFormat: 2,
        // Box-independent like the current sources: `nodesInBox` is left out (the top-level ETag covers the entries).
        etag: etag ?? `"s-${sha(JSON.stringify({ ...w, nodesInBox: undefined }))}"`,
        datum,
        datumMethod,
        servedDatum: served.fileDatum === null ? null : served.servedDatum,
        ...(served.via ? { via: { toDatum: served.via.toDatum, grid: served.via.grid } } : {}),
        datumValidated: served.datumValidated === true,
        s100VerticalDatum: served.s100VerticalDatum,
        s104Eligible: served.eligible,
        ...(served.reason !== undefined ? { notEligibleReason: served.reason } : {}),
      });
    }
  }
  const ranked: CoverageSourceDto[] = sources.map((s, rank) => ({ ...s, rank }));
  const typeOrder = sourceTypeOrder(state);
  const bbox = bboxDto(box);
  // Hashes the whole source list (each entry carries its own ETag, rank and nodesInBox), so the body cannot change
  // with the same ETag; the schema version, budget and step cap cover a plugin upgrade.
  const etag = `"c-${sha(
    JSON.stringify([
      COVERAGE_SCHEMA,
      S100_DEFAULT_BUDGET,
      S100_MAX_STEPS,
      ranked,
      datasetOrder,
      typeOrder,
      reach,
      [bbox.west, bbox.south, bbox.east, bbox.north],
      quantity ?? 'both',
    ]),
  )}"`;
  return {
    bbox,
    etag,
    budget: { values: S100_DEFAULT_BUDGET, maxSteps: S100_MAX_STEPS },
    files: filesOf(ranked),
    sources: ranked,
  };
}

/** No current data at all (harmonics, GRIB, UTCEF stations): `/coverage` and `/s111` answer 503 with {@link NO_CURRENT_DATA}. */
export function noCurrentData(state: ApiState): boolean {
  const utcef = state.utcef?.get() ?? null;
  return !state.data && !state.grib?.get() && !(utcef && utcef.currentStations.length > 0);
}

/** A fixed public message: `state.error` can carry file paths. The plugin status already reports it server-side. */
export const NO_CURRENT_DATA = 'no current data loaded';

/**
 * Valued nodes of a series in the box: for a series whose values were dropped (`valuedMask`, not eligible) the nodes
 * valued in ANY slot; otherwise the count at the first slot that has a valued node in the box (so a series is not
 * omitted because one slot is NaN there). 0 = nothing in the box.
 */
export function seriesNodesInBox(series: LevelSeries, box: BboxWrap): number {
  if (series.valuedMask) return gridValuedNodesInBox(series.grid, box, series.valuedMask);
  for (const slot of series.slots) {
    const n = gridValuedNodesInBox(series.grid, box, slot.values);
    if (n > 0) return n;
  }
  return 0;
}

/** What `/coverage` reports of a series besides its datum: extent, resolution and times (not those of a request's view of a harmonic series); null for a series with no slots or no longitude span. */
function levelSeriesInfo(series: LevelSeries): Pick<WaterLevelSourceInput, 'extent' | 'resolution' | 'time'> | null {
  const g = series.grid;
  if (series.slots.length === 0 && !series.harmonic) return null;
  const lonSpan = (g.ni - 1) * g.di;
  const span = unionArcs([{ start: g.lon0, width: g.globalLon || lonSpan >= 360 - g.di / 2 ? 360 : lonSpan }]);
  if (!span) return null;
  const times = series.slots.map((s) => s.time);
  return {
    extent: { west: span.west, south: floor6(g.lat0), east: span.east, north: ceil6(g.lat0 + (g.nj - 1) * g.dj) },
    resolution: { dLon: round6(g.di), dLat: round6(g.dj) },
    time: series.harmonic
      ? anyTime()
      : {
          start: new Date(times[0]).toISOString(),
          end: new Date(times[times.length - 1]).toISOString(),
          steps: stepsOf([times]).map(isoDuration),
          count: times.length,
        },
  };
}

/** The files a series' values come from: its water-level files (or the UTCEF file of a height grid) and the separation grid applied to it. */
const levelFilesOf = (series: LevelSeries): string[] => (series.datum.via ? [...series.files, series.datum.via.grid] : series.files);

/**
 * The `/coverage` ETag of one water-level source, from the LOAD signatures of its files (`WaterLevelData.fileSigs`, never
 * the live disk: the loaded values lag it until the next re-check), the separation grid applied to it, its extent,
 * resolution, time and datum. ONE function for `/coverage` and `/s104`, so the ETag a client sees in the source list and
 * the one inside the file's ETag cannot drift. Null for a series `/coverage` does not list (no slots, no span).
 */
export function waterLevelSourceEtag(data: WaterLevelData, series: LevelSeries): string | null {
  const info = levelSeriesInfo(series);
  const id = data.seriesIds.get(series);
  if (!info || id === undefined) return null;
  const files = levelFilesOf(series);
  return `"s-${sha([id, ...files.map((f) => `${f}:${data.fileSigs.get(f) ?? 'gone'}`), JSON.stringify([info.extent, info.resolution, info.time, series.datum])].join('\n'))}"`;
}

/** Newest mtime among the load signatures of a series' files (epoch ms), or null when none is known. */
export function waterLevelSeriesMtime(data: WaterLevelData, series: LevelSeries): number | null {
  let max: number | null = null;
  for (const f of levelFilesOf(series)) {
    const sig = data.fileSigs.get(f);
    if (sig === undefined || sig.startsWith('unstable:')) continue; // changed while read: no known file version
    const m = Number(sig.split(':')[1]);
    if (Number.isFinite(m) && (max === null || m > max)) max = m;
  }
  return max;
}

/**
 * The model run of a water-level source, ms epoch: the oldest `run` of the given slots (e.g. all of a series),
 * so a mix of runs never looks newer than its oldest part. Null when there is no slot or any slot's run is unknown
 * (significance of reference time other than 0 or 1). Read from the data, never from the file time.
 */
export function waterLevelRunOf(slots: Iterable<Pick<LevelSlot, 'run'>>): number | null {
  let min: number | null = null;
  for (const s of slots) {
    if (s.run === null || !Number.isFinite(s.run)) return null;
    if (min === null || s.run < min) min = s.run;
  }
  return min;
}

/** ISO 8601 UTC, without milliseconds when they are zero. */
export const isoUtc = (ms: number): string => new Date(Math.floor(ms)).toISOString().replace(/\.000Z$/, 'Z');

/**
 * The water-level sources of the loaded data that reach the box: one per series (grid geometry x served datum), eligible
 * ones first in the order of `waterLevelGroups` (datum group by group, ranked inside), the others after in loader order.
 * Ids come from `WaterLevelData.seriesIds` (the manifest install id, `wl:<file>` for a
 * hand-dropped file) and are assigned before the box filter, so a box never changes them. A series with no valued node
 * in the box is not listed. The datum fields come from the series' `ServedDatum`, i.e. from the loader's own rule, so
 * `/coverage` and `/s104` cannot disagree. ETag ({@link waterLevelSourceEtag}) and `lastUpdated` cover the series' files and the
 * separation grid applied to it (their load signatures), extent, resolution, time and datum.
 */
export function waterLevelSourcesOf(data: WaterLevelData, box: BboxWrap, skipCounts = false): WaterLevelSourceInput[] {
  const ids = data.seriesIds;
  const out: WaterLevelSourceInput[] = [];
  const grouped = data.groups.flatMap((g) => g.series);
  const inGroup = new Set(grouped);
  for (const series of [...grouped, ...data.series.filter((x) => !inGroup.has(x))]) {
    const info = levelSeriesInfo(series);
    if (!info) continue;
    const nodes = skipCounts ? 1 : seriesNodesInBox(series, box); // skipCounts: the change snapshot counts no nodes
    if (nodes === 0) continue;
    const d = series.datum;
    const mtime = waterLevelSeriesMtime(data, series);
    const run = waterLevelRunOf(series.slots);
    out.push({
      id: ids.get(series)!,
      ...info,
      nodesInBox: nodes,
      lastUpdated: mtime === null ? null : new Date(mtime).toISOString(),
      ...(run !== null ? { issued: isoUtc(run) } : {}),
      datum: d.fileDatum,
      datumMethod: d.method,
      served: d,
      ...(series.harmonic ? { harmonic: true } : {}),
      etag: waterLevelSourceEtag(data, series)!,
    });
  }
  return out;
}

/** Holders whose failure was already logged (one line per holder, not per request). */
const loggedLevelFailures = new WeakSet<object>();

/**
 * The route handler behind the `api.ts` stub: parameter checks, the 503 rule, and the JSON answer. `stillRunning` is
 * checked again after the water-level load (it is async, the plugin may have stopped meanwhile). A water-level load
 * that fails is logged once and treated as no water level: it never breaks the answer for currents.
 */
export async function handleCoverageRequest(state: ApiState, req: Req, res: Res, stillRunning?: () => boolean): Promise<void> {
  const q = req.query.quantity;
  // Water-level data is loaded on the first request that asks for it (and only when a `waterlevel/` folder or a height grid exists).
  const level = async (): Promise<WaterLevelData | null> => {
    const holder = state.waterLevel;
    if (!holder) return null;
    try {
      return await holder.get();
    } catch (e) {
      if (!loggedLevelFailures.has(holder)) {
        loggedLevelFailures.add(holder);
        console.warn(
          `[${CURRENTS_API_PROVIDER_ID}] water level could not be loaded, left out of /coverage: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
        );
      }
      return null;
    }
  };
  const stopped = (): boolean => {
    if (!stillRunning || stillRunning()) return false;
    res.status(503).json({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });
    return true;
  };
  if (noCurrentData(state)) {
    const first = q === undefined || q === 'waterLevel' ? await level() : null;
    if (stopped()) return;
    if (!first) {
      res.status(503).json({ error: NO_CURRENT_DATA });
      return;
    }
  }
  const box = parseBboxWrap(req.query.bbox);
  if ('error' in box) {
    res.status(400).json({ error: box.error });
    return;
  }
  if (q !== undefined && q !== 'current' && q !== 'waterLevel') {
    res.status(400).json({ error: 'quantity must be "current" or "waterLevel" (omit it for both)' });
    return;
  }
  const data = q === 'current' ? null : await level();
  if (stopped()) return;
  res.json(buildCoverage(state, box, { quantity: q, waterLevelSources: data ? waterLevelSourcesOf(data, box) : [] }));
}
