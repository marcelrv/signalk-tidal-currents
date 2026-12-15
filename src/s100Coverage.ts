// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /coverage` (subproject 3 of docs/s100-design.md): which S-100 data the
 * plugin can serve for a box, in the user's priority order. Metadata only:
 * nothing is sampled, no prediction is made.
 *
 * Loaded on the first request by the stub in `api.ts` (`await import`), never
 * statically; keeps no module-level state or cache. Everything lives for one
 * request: the resolve context (`createResolveCtxForBox`, cached per stack
 * snapshot by `resolve.ts` as for any request), a few `fs.statSync` calls
 * for the ETags, and the DTOs.
 *
 * One source per dataset (stack entry id) that reaches the box, in the order of the resolver's layers.
 * A type-rank fallback layer (files no stack entry owns, or no stack at all) is
 * split back into datasets by file, as `datasetIdOfClaim` does; a dataset is
 * never listed twice. The legacy harmonic stations are one source, listed
 * when vector-capable stations reach the box.
 *
 * GRIB depth: a dataset's series are deduped per valid time (shallowest depth
 * wins), so one time never mixes depths, but different times of one dataset can
 * still differ. The entry carries the SHALLOWEST depth of its slots (null =
 * surface). The sampler refuses a window that mixes depths, so a client that
 * needs one depth uses `files[]`, which groups by depth.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ApiState, DatasetVersion, Req, Res } from './api.js';
import { BboxWrap, createResolveCtxForBox, normalizeLon, parseBboxWrap } from './bbox.js';
import type { CoverageBboxDto, CoverageDepthDto, CoverageDto, CoverageFileDto, CoverageSourceDto } from './currentsApi.js';
import type { GridSeries } from './gribcurrents.js';
import { findHarmonicFiles } from './harmonics.js';
import { isVectorCapable } from './predict.js';
import { ResolveCtx, stationReachKm } from './resolve.js';
import { S100_DEFAULT_BUDGET, S100_MAX_STEPS, gridNodesInBox } from './s100Sample.js';
import { S100_DEFAULT_STEP_MS, ranksIn } from './s100SampleStations.js';

export type CoverageQuantity = 'current' | 'waterLevel';

// ── Water level: datum vocabulary and the S-104 eligibility rule ──

/**
 * `datum` strings of the catalog (router-data#45) and the S-100 vertical datum code each maps to.
 * `null` = no code chosen yet (the string is known, the mapping is not).
 * PROVISIONAL: the mapping is agreed with router-data#29; only the obvious codes are filled in.
 */
export const WATER_LEVEL_DATUMS: Readonly<Record<string, number | null>> = {
  // TODO(router-data#29): model-native has no S-100 code until reference-level grids exist (router-data#28).
  model_native: null,
  msl: 3,
  lat: 23,
  mllw: 12,
  // TODO(router-data#29): chart datum of the Canadian Hydrographic Service, no S-100 code chosen.
  chs_cd: null,
  // TODO(router-data#29): International Great Lakes Datum 1985, no S-100 code chosen.
  igld85: null,
  // TODO(router-data#29): low water datum, no S-100 code chosen.
  lwd: null,
};

/** `datum_method` values of the catalog (router-data#45): how the level was tied to its datum. */
export const WATER_LEVEL_DATUM_METHODS: readonly string[] = [
  'raw',
  'model_mdt',
  'model_mean',
  'provider_field',
  'official_grid',
  'tide_model_grid',
];

export interface WaterLevelEligibility {
  /** S-100 vertical datum code; null when the datum is missing, unknown or has no code yet. */
  s100VerticalDatum: number | null;
  s104Eligible: boolean;
  notEligibleReason?: string;
}

/**
 * Can a water-level source be served as S-104? Pure. A missing datum is never
 * defaulted. Eligible only when the datum maps to an S-100 code, is not
 * `model_native` and the method is not `raw` (model level is refused until the
 * reference-level grids of router-data#28 convert it). A method that is not in
 * the vocabulary is refused; a missing method is not (the datum alone says what
 * the level refers to).
 */
export function waterLevelEligibility(datum: string | null | undefined, datumMethod: string | null | undefined): WaterLevelEligibility {
  const no = (s100VerticalDatum: number | null, notEligibleReason: string): WaterLevelEligibility => ({
    s100VerticalDatum,
    s104Eligible: false,
    notEligibleReason,
  });
  if (datum === null || datum === undefined || datum === '') return no(null, 'vertical datum unknown');
  if (!Object.prototype.hasOwnProperty.call(WATER_LEVEL_DATUMS, datum)) return no(null, `unknown vertical datum '${datum}'`);
  const code = WATER_LEVEL_DATUMS[datum];
  if (datum === 'model_native') return no(null, 'model-native water level is refused until reference-level grids exist (router-data#28)');
  if (code === null) return no(null, `no S-100 vertical datum code for '${datum}' yet (router-data#29)`);
  if (datumMethod === 'raw') return no(code, 'raw model level is refused until reference-level grids exist (router-data#28)');
  if (datumMethod !== null && datumMethod !== undefined && !WATER_LEVEL_DATUM_METHODS.includes(datumMethod))
    return no(code, `unknown datum method '${datumMethod}'`);
  return { s100VerticalDatum: code, s104Eligible: true };
}

/**
 * A water-level source for the builder. Nothing in the plugin supplies one yet (the loader in
 * `gribwaterlevel.ts` is not wired into the plugin state); tests and later subprojects pass these.
 * The caller has already restricted them to the box.
 */
export interface WaterLevelSourceInput {
  id: string;
  extent: CoverageSourceDto['extent'];
  resolution: CoverageSourceDto['resolution'];
  time: CoverageSourceDto['time'];
  nodesInBox: number;
  version?: CoverageSourceDto['version'];
  lastUpdated: string | null;
  datum: string | null;
  datumMethod: string | null;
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
 * largest uncovered gap; fully covered = -180..180.
 */
export function unionArcs(arcs: ReadonlyArray<{ start: number; width: number }>): { west: number; east: number } {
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
    return { west: round6(x === -180 ? 180 : x), east: round6(x === -180 ? 180 : x) };
  }
  const west = normalizeLon(startAt);
  let east = normalizeLon(startAt + width);
  if (east === -180) east = 180;
  return { west: round6(west), east: round6(east) };
}

/** Distinct intervals (ms) between consecutive times of each list, ascending. */
function stepsOf(timeLists: ReadonlyArray<readonly number[]>): number[] {
  const out = new Set<number>();
  for (const list of timeLists) for (let i = 1; i < list.length; i++) out.add(list[i] - list[i - 1]);
  return [...out].filter((d) => d > 0).sort((a, b) => a - b);
}

function statSig(dir: string, rel: string): string {
  try {
    const st = fs.statSync(path.isAbsolute(rel) ? rel : path.join(dir, rel));
    return `${rel}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${rel}:gone`;
  }
}

function mtimeMax(dir: string, files: readonly string[]): number | null {
  let max: number | null = null;
  for (const f of files) {
    try {
      const m = fs.statSync(path.isAbsolute(f) ? f : path.join(dir, f)).mtimeMs;
      if (max === null || m > max) max = m;
    } catch {
      /* a file gone since the load: no time from it */
    }
  }
  return max;
}

/** What a source needs besides its metadata: where its files are and which version info the manifest has. */
interface Ident {
  id: string;
  dir: string;
  files: readonly string[];
  version: DatasetVersion | undefined;
}

function versionDto(v: DatasetVersion | undefined): CoverageSourceDto['version'] {
  if (!v) return undefined;
  const out: NonNullable<CoverageSourceDto['version']> = {};
  if (v.cycle !== undefined) out.cycle = v.cycle;
  if (v.downloadedAt !== undefined) out.downloadedAt = v.downloadedAt;
  if (v.sha256 !== undefined) out.sha256 = v.sha256;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Dataset id + manifest version fields (when known) + size and mtime of each file. Orphans use the file stats only. */
function sourceEtag(i: Ident): string {
  const v = i.version;
  const parts = [i.id, v?.cycle ?? '', v?.downloadedAt ?? '', v?.sha256 ?? '', ...[...i.files].sort().map((f) => statSig(i.dir, f))];
  return `"s-${sha(parts.join('\n'))}"`;
}

function lastUpdated(i: Ident): string | null {
  const t = i.version?.downloadedAt !== undefined ? Date.parse(i.version.downloadedAt) : NaN;
  if (Number.isFinite(t)) return new Date(t).toISOString();
  const m = mtimeMax(i.dir, i.files);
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

function currentSources(state: ApiState, ctx: ResolveCtx, box: BboxWrap): Array<{ dto: Omit<CoverageSourceDto, 'rank'>; ident: Ident }> {
  const versions = state.datasetVersions?.();
  const out: Array<{ dto: Omit<CoverageSourceDto, 'rank'>; ident: Ident }> = [];
  const seen = new Set<string>();
  const stackIndex = new Map<string, number>();
  ctx.snapshot.forEach((l, i) => l.datasetId !== undefined && !stackIndex.has(l.datasetId) && stackIndex.set(l.datasetId, i));

  /** Dataset of a file of `type`: the first stack entry (priority order) that owns it, else a label from the file name (as the samplers do). */
  const datasetOfFile = (type: 'grib2' | 'utcef', file: string | undefined): string => {
    const owner = ctx.snapshot.find(
      (l) => l.stack && l.type === type && l.datasetId !== undefined && file !== undefined && l.files?.has(file),
    );
    if (owner) return owner.datasetId!;
    return type === 'grib2' ? `grib:${path.basename(file ?? 'unknown')}` : `utcef:${file ?? 'unknown'}`;
  };

  // GRIB: a stack layer is its dataset; a fallback layer's series are split by the file of each slot.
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

  // UTCEF: one pass over the stations (request-scoped), grouped by dataset.
  let utcefStats: Map<string, StationStats> | null = null;
  const utcefStatsOf = (): Map<string, StationStats> => {
    if (utcefStats) return utcefStats;
    utcefStats = new Map();
    const items = ctx.utcef!.currentStations;
    const inBox = new Set(ranksIn(ctx.utcefIndex!.points, box));
    const labelOfFile = new Map<string, string>();
    for (let r = 0; r < items.length; r++) {
      const st = items[r];
      const key = st.file ?? '';
      let id = labelOfFile.get(key);
      if (id === undefined) labelOfFile.set(key, (id = datasetOfFile('utcef', st.file)));
      let s = utcefStats.get(id);
      if (!s) utcefStats.set(id, (s = { arcs: [], south: 90, north: -90, inBox: 0, files: new Set() }));
      s.arcs.push({ start: st.longitude, width: 0 });
      if (st.latitude < s.south) s.south = st.latitude;
      if (st.latitude > s.north) s.north = st.latitude;
      if (inBox.has(r)) s.inBox++;
      if (st.file !== undefined) s.files.add(st.file);
    }
    return utcefStats;
  };

  const stationsDto = (
    id: string,
    stats: Pick<StationStats, 'arcs' | 'south' | 'north' | 'inBox'>,
    ident: Ident,
  ): Omit<CoverageSourceDto, 'rank'> => {
    const { west, east } = unionArcs(stats.arcs);
    return {
      id,
      kind: 'harmonicPrediction',
      quantity: 'current',
      dataDynamicity: 2,
      layout: 'stations',
      dataCodingFormat: 1,
      extent: { west, south: round6(stats.south), east, north: round6(stats.north) },
      resolution: null, // TODO(router-data#29): UTCEF metadata.grid gives a resolution
      depth: null,
      time: { start: null, end: null, steps: [isoDuration(S100_DEFAULT_STEP_MS)], defaultStep: isoDuration(S100_DEFAULT_STEP_MS) },
      nodesInBox: stats.inBox,
      ...(versionDto(ident.version) ? { version: versionDto(ident.version) } : {}),
      lastUpdated: lastUpdated(ident),
      etag: sourceEtag(ident),
    };
  };

  const order: Array<() => void> = [];
  for (const layer of ctx.layers) {
    if (layer.type === 'grib2') {
      for (const series of layer.series ?? []) {
        if (layer.datasetId !== undefined) {
          const d = draftOf(layer.datasetId);
          d.parts.push({ series, slots: series.slots });
          for (const f of layer.files ?? series.files) d.files.add(f);
          continue;
        }
        const byId = new Map<string, Slots>();
        for (const slot of series.slots) {
          const id = datasetOfFile('grib2', slot.file);
          let list = byId.get(id);
          if (!list) byId.set(id, (list = []));
          list.push(slot);
        }
        for (const [id, slots] of byId) {
          // A stack dataset is described by its own stack layer (its series have the same geometry as this one);
          // adding the fallback copy would count its nodes and times twice.
          if (stackIndex.has(id)) continue;
          const d = draftOf(id);
          d.parts.push({ series, slots });
          for (const slot of slots) d.files.add(slot.file);
        }
      }
      // Position: where the first piece of each new GRIB dataset was found, in layer order.
      for (const id of gribOrder) {
        if (seen.has(id)) continue;
        seen.add(id);
        order.push(() => out.push(gribSource(gribDrafts.get(id)!)));
      }
    } else if (layer.type === 'utcef') {
      if (!ctx.utcef || !ctx.utcefIndex) continue;
      const stats = utcefStatsOf();
      const ids =
        layer.datasetId !== undefined
          ? [layer.datasetId]
          : // A fallback layer: the datasets no stack layer listed, those with stations in the box, in stack order.
            [...stats.keys()]
              .filter((id) => (stats.get(id)?.inBox ?? 0) > 0)
              .sort((a, b) => (stackIndex.get(a) ?? 1e9) - (stackIndex.get(b) ?? 1e9));
      for (const id of ids) {
        if (seen.has(id)) continue;
        const s = stats.get(id);
        if (!s) continue;
        seen.add(id);
        order.push(() => {
          const files = layer.datasetId !== undefined && layer.files ? new Set<string>(layer.files) : s.files;
          const ident: Ident = { id, dir: ctx.utcef!.dir, files: [...files], version: versions?.get(id) };
          out.push({ dto: stationsDto(id, s, ident), ident });
        });
      }
    } else if (ctx.harmonics && ctx.legacyIndex) {
      // Legacy harmonic stations (one source: the legacy data has no per-file provenance).
      const id = layer.datasetId ?? ctx.snapshot.find((l) => l.stack && l.type === 'harmonic')?.datasetId ?? 'legacy:harmonic';
      if (seen.has(id)) continue;
      seen.add(id);
      order.push(() => {
        const index = ctx.legacyIndex!.index;
        const capable = ctx.legacyIndex!.capable;
        const arcs = capable.map((s) => ({ start: s.longitude, width: 0 }));
        const south = capable.reduce((a, s) => Math.min(a, s.latitude), 90);
        const north = capable.reduce((a, s) => Math.max(a, s.latitude), -90);
        const inBox = ranksIn(index, box).filter((r) => isVectorCapable(index.items[r])).length;
        const pair = findHarmonicFiles(ctx.harmonics!.sourceDir);
        const ident: Ident = {
          id,
          dir: ctx.harmonics!.sourceDir,
          files: pair ? [pair.harmonic, pair.idx] : [],
          version: versions?.get(id),
        };
        out.push({ dto: stationsDto(id, { arcs, south, north, inBox }, ident), ident });
      });
    }
  }
  const gribSource = (d: Draft): { dto: Omit<CoverageSourceDto, 'rank'>; ident: Ident } => {
    const ident: Ident = { id: d.id, dir: ctx.grib!.dir, files: [...d.files], version: versions?.get(d.id) };
    const parts = d.parts.filter((p) => p.slots.length > 0);
    const arcs: Array<{ start: number; width: number }> = [];
    let south = 90;
    let north = -90;
    let nodes = 0;
    let finest: GridSeries['grid'] | undefined;
    let depth: number | null = null;
    const times = new Set<number>();
    for (const { series, slots } of parts) {
      const g = series.grid;
      const lonSpan = (g.ni - 1) * g.di;
      arcs.push({ start: g.lon0, width: g.globalLon || lonSpan >= 360 - g.di / 2 ? 360 : lonSpan });
      south = Math.min(south, g.lat0);
      north = Math.max(north, g.lat0 + (g.nj - 1) * g.dj);
      nodes += gridNodesInBox(g, box);
      if (!finest || g.di * g.dj < finest.di * finest.dj) finest = g;
      for (const s of slots) {
        times.add(s.time);
        const dep = Math.round(s.depth * 1e6) / 1e6;
        if (depth === null || dep < depth) depth = dep;
      }
    }
    const sorted = [...times].sort((a, b) => a - b);
    const { west, east } = unionArcs(arcs);
    return {
      dto: {
        id: d.id,
        kind: 'gribForecast',
        quantity: 'current',
        dataDynamicity: 5,
        layout: 'grid',
        dataCodingFormat: 2,
        extent: { west, south: round6(south), east, north: round6(north) },
        resolution: finest ? { dLon: round6(finest.di), dLat: round6(finest.dj) } : null,
        depth: currentDepth(depth),
        time: {
          start: sorted.length ? new Date(sorted[0]).toISOString() : null,
          end: sorted.length ? new Date(sorted[sorted.length - 1]).toISOString() : null,
          steps: stepsOf(parts.map((p) => p.slots.map((s) => s.time))).map(isoDuration),
          count: sorted.length,
        },
        nodesInBox: nodes,
        ...(versionDto(ident.version) ? { version: versionDto(ident.version) } : {}),
        lastUpdated: lastUpdated(ident),
        etag: sourceEtag(ident),
      },
      ident,
    };
  };
  for (const make of order) make();
  return out;
}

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
      const key = `S-104|${s.s100VerticalDatum}`;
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
  if (quantity !== 'waterLevel') {
    const ctx = createResolveCtxForBox(state, reach, box);
    for (const s of currentSources(state, ctx, box)) sources.push(s.dto);
  }
  if (quantity !== 'current') {
    for (const w of opts.waterLevelSources ?? []) {
      const { datum, datumMethod, etag, ...rest } = w;
      const eligibility = waterLevelEligibility(datum, datumMethod);
      sources.push({
        ...rest,
        kind: 'gribForecast',
        quantity: 'waterLevel',
        dataDynamicity: 5,
        layout: 'grid',
        dataCodingFormat: 2,
        etag: etag ?? `"s-${sha(JSON.stringify(w))}"`,
        datum,
        datumMethod,
        s100VerticalDatum: eligibility.s100VerticalDatum,
        s104Eligible: eligibility.s104Eligible,
        ...(eligibility.notEligibleReason !== undefined ? { notEligibleReason: eligibility.notEligibleReason } : {}),
      });
    }
  }
  const ranked: CoverageSourceDto[] = sources.map((s, rank) => ({ ...s, rank }));
  const typeOrder = state.sourcePriority ?? (state.preferGrib === false ? ['utcef', 'harmonic', 'grib2'] : ['grib2', 'utcef', 'harmonic']);
  const bbox = bboxDto(box);
  const etag = `"c-${sha(
    JSON.stringify([
      ranked.map((s) => [s.id, s.etag]),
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

/** The route handler behind the `api.ts` stub: parameter checks, the 503 rule, and the JSON answer. */
export function handleCoverageRequest(state: ApiState, req: Req, res: Res): void {
  const utcef = state.utcef?.get() ?? null;
  if (!state.data && !state.grib?.get() && !(utcef && utcef.currentStations.length > 0)) {
    res.status(503).json({ error: state.error ?? 'no current data loaded (harmonics, UTCEF or GRIB2)' });
    return;
  }
  const box = parseBboxWrap(req.query.bbox);
  if ('error' in box) {
    res.status(400).json({ error: box.error });
    return;
  }
  const q = req.query.quantity;
  if (q !== undefined && q !== 'current' && q !== 'waterLevel') {
    res.status(400).json({ error: 'quantity must be "current" or "waterLevel" (omit it for both)' });
    return;
  }
  res.json(buildCoverage(state, box, { quantity: q }));
}
