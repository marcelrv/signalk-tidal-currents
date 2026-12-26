// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * REST API for tidal current predictions.
 *
 * Mounted twice by the plugin:
 *   /plugins/signalk-tidal-currents/…   (Signal K v1 plugin router — always)
 *   /signalk/v2/api/currents/…          (v2-style domain API, same routes)
 *
 * Two data sources feed the API:
 *   - harmonic STATIONS (HARMONIC/HARMONIC.IDX) — station-centric endpoints
 *   - gridded GRIB2 current fields — positional only, no station concept
 *
 * Endpoints:
 *   GET /                       — dataset summary (both sources)
 *   GET /stations?latitude=&longitude=[&limit=]    — nearest current stations (harmonics only)
 *   GET /stations?bbox=w,s,e,n[&limit=]             — every current station inside a viewport (harmonics only)
 *   GET /stations/:id           — station metadata
 *   GET /stations/:id/timeline?start=&end=[&step=] — signed speed + set/drift
 *   GET /timeline?latitude=&longitude=[&start=&end=&step=] — position timeline (GRIB and/or station)
 *   GET /vector?latitude=&longitude=[&time=]       — vector at a position (GRIB preferred, station fallback)
 *   GET /grid?bbox=w,s,e,n[&time=&maxPoints=]      — vector field over a viewport: GRIB lattice + UTCEF stations, per-point source priority
 */

import { GribSource, GridSeries, gribLatticeWindows, gribSeriesDefinedAt, gribSummary } from './gribcurrents.js';
import type { ChangeHub } from './changeEvents.js';
import { CURRENTS_API_PROVIDER_ID, CurrentsApiError } from './currentsApi.js';
import type {
  S104InProcessOptions,
  S104InProcessResult,
  S104LevelsOptions,
  S104LevelsResult,
  S111InProcessOptions,
  S111InProcessResult,
} from './currentsS100Api.js';
import type { WaterLevelHolder } from './waterLevelHolder.js';
import { HarmonicsData, IdxStation } from './harmonics.js';
import { DatasetRankEntry, SourceType } from './priority.js';
import type { SseAdmission } from './sseAdmission.js';
import { CurrentSample, isVectorCapable, nearestCurrentStations, stationsInBbox, timeline } from './predict.js';
import {
  OWN_LOSES,
  OWN_TIME_DEPENDENT,
  ResolveCtx,
  ResolvedVector,
  claimAt,
  createResolveCtx,
  ownWinFor,
  resolveAt,
  sampleClaimAt,
  stationReachKm,
} from './resolve.js';
import { UtcefCurrentStation, UtcefSource, nearestUtcefStations, utcefSampleAt, utcefStationsInBbox, utcefSummary } from './utcef.js';

// Minimal express-compatible typings (the router instance is supplied by the
// Signal K server; this plugin has no runtime dependency on express).
export interface Req {
  params: Record<string, string>;
  query: Record<string, unknown>;
  /** Lower-case header names, as Node gives them. Absent on the in-process capture. */
  headers?: Record<string, string | string[] | undefined>;
  /** HTTP method, upper case (Express routes HEAD to the GET handlers). */
  method?: string;
  /** Set by signalk-server's security layer; absent when security is off. Read by the SSE admission only. */
  skPrincipal?: { permissions?: string };
}
export interface Res {
  json(body: unknown): void;
  status(code: number): Res;
  /**
   * The streaming routes (`/s111`, `/s104`) also need these; a real http response has them all, the in-process capture none.
   * The response is a Node `Writable` for the body.
   */
  setHeader?(name: string, value: string | number | readonly string[]): unknown;
  setTimeout?(ms: number, cb?: () => void): unknown;
  on?(event: 'close', cb: () => void): unknown;
  off?(event: 'close', cb: () => void): unknown;
  end?(): unknown;
  destroy?(): unknown;
  removeHeader?(name: string): unknown;
  /** The SSE route (`/s100/events`) writes through these. */
  writeHead?(status: number, headers: Record<string, string>): unknown;
  write?(chunk: string): boolean;
  readonly writableLength?: number;
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  readonly writableFinished?: boolean;
  readonly headersSent?: boolean;
}
export interface RouterLike {
  get(path: string, handler: (req: Req, res: Res) => void): void;
}

export interface ApiState {
  data: HarmonicsData | null;
  error: string | null;
  /** Gridded GRIB2 current source; null/undefined when not configured. */
  grib?: GribSource | null;
  /** UTCEF current source; null/undefined when not configured. */
  utcef?: UtcefSource | null;
  /** When several sources cover a position/time, use GRIB first (default true). Superseded by sourcePriority when set. */
  preferGrib?: boolean;
  /** Explicit source-type rank (PRD §5.3 Phase 1); falls back to the preferGrib boolean when unset. */
  sourcePriority?: SourceType[];
  /**
   * Per-dataset priority stack (PRD §5.3 Phase 3), top-first. A getter (not
   * a snapshot) because the stack changes with every download/delete/reorder;
   * the provider is expected to memoize — the resolver runs per timeline
   * sample. Datasets probe only their own files; anything not covered by the
   * stack (orphan files, the legacy harmonic pair) is still found by the
   * type-rank fallback pass.
   */
  datasetRank?: () => DatasetRankEntry[];
  /**
   * Nearest-station reach (km) of the REST/grid resolvers and the published
   * deltas — the plugin's `maxStationDistanceKm`, capped at
   * REST_FALLBACK_MAX_KM (see stationReachKm). Unset = REST_FALLBACK_MAX_KM.
   */
  maxStationKm?: number;
  /**
   * Version info of the manifest installs, by install id (cycle, download time, sha256). Read per request
   * by `/coverage` for its ETags; a getter (no snapshot, no cache) because installs change with every
   * download or delete. Unset in tests and for orphans (no entry): the ETag then uses file stats only.
   */
  datasetVersions?: () => ReadonlyMap<string, DatasetVersion>;
  /** Lazy water-level data for S-100 (8b): nothing is loaded until an S-100 caller asks and `waterlevel/` or a height grid exists. Set by `start()`; unset in most tests. */
  waterLevel?: WaterLevelHolder | null;
  /**
   * Brings the loaders up to date with the disk NOW (legacy harmonic pair, GRIB, UTCEF; reloads only what changed). Set by
   * the plugin; read by the S-100 change events before each snapshot, whose current ETags come from live file stats, so the data
   * they describe must be the data being served. (Water level is refreshed by the snapshot itself: `holder.refresh()`; its
   * ETags hash the load signatures.)
   */
  refreshSources?: () => void;
}

/** Version fields of a manifest install, as far as the manifest knows them. */
export interface DatasetVersion {
  /** Forecast cycle (ISO 8601), expiry-type GRIB installs. */
  cycle?: string;
  /** ISO 8601 time of the download. */
  downloadedAt?: string;
  sha256?: string;
}

export { REST_FALLBACK_MAX_KM, UTCEF_DATASET_FALLBACK_MAX_KM, resolvedStationName, stationReachKm } from './resolve.js';
export type { ResolvedVector } from './resolve.js';

/**
 * Vector at a position/time from the best available source: a one-point
 * resolver context + resolveAt (src/resolve.ts — the single place that
 * decides who answers). `maxStationKm` bounds the station searches
 * (default stationReachKm(state): the configured limit capped at
 * REST_FALLBACK_MAX_KM, for REST and delta publishing alike — never truly
 * unbounded, so a query far from any coverage
 * returns "no data" instead of a station on the other side of the planet).
 */
export function resolveVector(
  state: ApiState,
  lat: number,
  lon: number,
  timeMs: number,
  maxStationKm = stationReachKm(state),
): ResolvedVector | null {
  return resolveAt(createResolveCtx(state, maxStationKm), lat, lon, timeMs);
}

function stationInfo(s: IdxStation, extra: Record<string, unknown> = {}) {
  return {
    id: s.id,
    name: s.name,
    latitude: s.latitude,
    longitude: s.longitude,
    type: s.isSubordinate ? 'subordinate' : 'reference',
    referenceName: s.offsets?.referenceName,
    floodDir: s.offsets?.floodDir ?? null,
    ebbDir: s.offsets?.ebbDir ?? null,
    ...extra,
  };
}

/** stationInfo-compatible view of a UTCEF current station (always vector-capable). */
function utcefStationInfo(s: UtcefCurrentStation, extra: Record<string, unknown> = {}) {
  return {
    id: s.id,
    name: s.name,
    latitude: s.latitude,
    longitude: s.longitude,
    type: 'harmonic',
    source: 'utcef' as const,
    constituents: s.constituents.length,
    vectorCapable: true,
    ...extra,
  };
}

function parsePosition(req: Req, res: Res): { lat: number; lon: number } | null {
  const lat = parseFloat(String(req.query.latitude));
  const lon = parseFloat(String(req.query.longitude));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    res.status(400).json({ error: 'latitude and longitude query parameters are required' });
    return null;
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    res.status(400).json({ error: 'latitude must be between -90 and 90, longitude between -180 and 180' });
    return null;
  }
  return { lat, lon };
}

/**
 * `west,south,east,north`. A box across 180° comes in two spellings with the
 * same answer: `175,…,185,…` and `175,…,-175,…` (west > east, both within
 * -180..180), which is read as the first by adding 360 to `east`. ±180 are the
 * same meridian, so `180,…,-180,…` is west == east.
 */
function parseBbox(req: Req, res: Res): { west: number; south: number; east: number; north: number } | null {
  const tokens = String(req.query.bbox ?? '').split(',');
  const parts = tokens.map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    res.status(400).json({ error: 'bbox query parameter must be "west,south,east,north"' });
    return null;
  }
  const [west, south, rawEast, north] = parts;
  // An empty value reads as 0: never take a box with one for a crossing.
  const crosses = west > rawEast && west <= 180 && rawEast >= -180 && tokens.every((t) => t.trim() !== '');
  const east = crosses ? rawEast + 360 : rawEast;
  if (south >= north || west >= east) {
    res.status(400).json({
      error: 'bbox must have south < north and west < east (west > east only for a box across 180°, with both between -180 and 180)',
    });
    return null;
  }
  return { west, south, east, north };
}

function parseWindow(req: Req, res: Res): { start: number; end: number; stepMs: number } | null {
  const start = req.query.start ? Date.parse(String(req.query.start)) : Date.now();
  const end = req.query.end ? Date.parse(String(req.query.end)) : start + 24 * 3600_000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    res.status(400).json({ error: 'invalid start/end — expected ISO 8601, end after start' });
    return null;
  }
  const stepMin = Math.max(5, Math.min(120, parseInt(String(req.query.step), 10) || 10));
  if ((end - start) / (stepMin * 60_000) > 2000) {
    res.status(400).json({ error: 'window too large for the requested step' });
    return null;
  }
  return { start, end, stepMs: stepMin * 60_000 };
}

/**
 * A count parameter (`limit` / `maxPoints`): missing or unparseable → `def`,
 * `0` → `max` ("as many as the endpoint allows" — never truly unlimited, the
 * cap bounds the scan and the payload), `1..` → capped at `max`, negative →
 * 400 (a caller bug, not something to guess around). Returns null when it
 * answered with the 400.
 */
function parseLimit(name: string, raw: unknown, def: number, max: number, res: Res): number | null {
  const n = parseInt(String(raw), 10);
  if (Number.isNaN(n)) return def;
  // Sign from the full number: parseInt('-0.5') is -0, which would pass a
  // `< 0` test and then read as 0 = the maximum.
  if (n < 0 || parseFloat(String(raw)) < 0) {
    res.status(400).json({ error: `${name} must be >= 0 (0 = the maximum, ${max})` });
    return null;
  }
  return n === 0 ? max : Math.min(max, n);
}

/**
 * Cell sizes (degrees) for stable spatial thinning, fine → coarse. Cell
 * boundaries are aligned to the global origin (multiples of the size from
 * lon/lat 0), NOT to the query bbox — so which stations survive thinning
 * depends only on where they are, never on the viewport. Panning at a fixed
 * density reveals/hides points from one stable set; zooming across a level
 * re-grids like a tile pyramid, as the /grid lattice does with its power-of-two
 * strides. Same philosophy, applied to irregularly-placed stations.
 */
const CELL_LADDER_DEG = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 40];

/** Upper bound on LEGACY harmonic stations gathered from a viewport before thinning — a guard against a pathological all-of-earth query, well above any real single-viewport station count. UTCEF stations are not capped (utcefStationsInBbox): stopping early in array order would make the thinned set depend on file load order. */
export const STATION_GATHER_CAP = 50_000;

interface GeoItem {
  lat: number;
  lon: number;
}

/**
 * One occupied cell's chosen representative: the item nearest its cell
 * center (even spatial coverage). Ties in distance are broken by (lat, lon)
 * so the result is deterministic regardless of input order — a regular
 * station grid puts two points exactly equidistant from a cell center, and
 * a "first seen wins" tiebreak would otherwise make the thinned set depend
 * on iteration order (and so shuffle as sources reload).
 *
 * Works on position arrays (item k sits at lat[k], lon[k]) and returns the
 * chosen indices in first-seen cell order: this runs over every in-view
 * station (hundreds of thousands zoomed out, once per ladder level), so no
 * per-item objects and no Map — cells live in a small open-addressing table
 * sized for the budget. Cell indices stay far below 2^31 at the finest level.
 * Null when there are more occupied cells than `limit` (this level is too fine).
 */
function pickCellReps(lat: ArrayLike<number>, lon: ArrayLike<number>, n: number, sizeDeg: number, limit: number): Int32Array | null {
  const cells = Math.min(limit, n);
  let cap = 16;
  while (cap < cells * 2 + 2) cap *= 2;
  const mask = cap - 1;
  const tj = new Int32Array(cap);
  const ti = new Int32Array(cap);
  const tRep = new Int32Array(cap).fill(-1); // item index representing the cell, -1 = empty
  const tD2 = new Float64Array(cap);
  const order = new Int32Array(cells); // table slots in first-seen order
  let used = 0;
  for (let k = 0; k < n; k++) {
    const la = lat[k];
    const lo = lon[k];
    const ci = Math.floor(lo / sizeDeg);
    const cj = Math.floor(la / sizeDeg);
    const centerLon = (ci + 0.5) * sizeDeg;
    const centerLat = (cj + 0.5) * sizeDeg;
    const d2 = (lo - centerLon) ** 2 + (la - centerLat) ** 2;
    let h = (Math.imul(cj, 73856093) ^ Math.imul(ci, 19349663)) & mask;
    while (tRep[h] !== -1 && (tj[h] !== cj || ti[h] !== ci)) h = (h + 1) & mask;
    if (tRep[h] === -1) {
      if (used >= limit) return null; // more occupied cells than the budget: this level is too fine
      tj[h] = cj;
      ti[h] = ci;
      tRep[h] = k;
      tD2[h] = d2;
      order[used++] = h;
    } else {
      const cur = tRep[h];
      if (d2 < tD2[h] || (d2 === tD2[h] && (la < lat[cur] || (la === lat[cur] && lo < lon[cur])))) {
        tRep[h] = k;
        tD2[h] = d2;
      }
    }
  }
  const reps = new Int32Array(used);
  for (let u = 0; u < used; u++) reps[u] = tRep[order[u]];
  return reps;
}

/**
 * The indices of the items kept when thinning to at most `maxPoints`: one
 * representative per grid cell at the finest ladder level whose occupancy fits
 * the budget (see CELL_LADDER_DEG for why this is stable across pan/zoom).
 * Null when everything already fits. Coarse → fine so we stop the moment a
 * level overflows (occupancy only grows as cells shrink).
 */
export function thinIndicesByCellLadder(lat: ArrayLike<number>, lon: ArrayLike<number>, n: number, maxPoints: number): Int32Array | null {
  if (n <= maxPoints) return null;
  let chosen: Int32Array | null = null;
  for (let i = CELL_LADDER_DEG.length - 1; i >= 0; i--) {
    const reps = pickCellReps(lat, lon, n, CELL_LADDER_DEG[i], maxPoints);
    if (reps) chosen = reps;
    else break;
  }
  // Even the coarsest level overflows (maxPoints smaller than the number of
  // occupied 40° cells): fall back to that coarsest set, truncated.
  return chosen ?? pickCellReps(lat, lon, n, CELL_LADDER_DEG[CELL_LADDER_DEG.length - 1], Infinity)!.subarray(0, maxPoints);
}

/**
 * Thin `items` down to at most `maxPoints` (thinIndicesByCellLadder). Returns
 * the input untouched when it already fits — the "zoomed in, show everything"
 * case.
 */
export function thinByCellLadder<T extends GeoItem>(items: T[], maxPoints: number): T[] {
  if (items.length <= maxPoints) return items;
  const lat = new Float64Array(items.length);
  const lon = new Float64Array(items.length);
  for (let k = 0; k < items.length; k++) {
    lat[k] = items[k].lat;
    lon[k] = items[k].lon;
  }
  const keep = thinIndicesByCellLadder(lat, lon, items.length, maxPoints)!;
  return Array.from(keep, (k) => items[k]);
}

/**
 * GET /stations — shared by the HTTP routes and the in-process `currentsApi`
 * handle (src/currentsApi.ts), so both answer with the very same JSON.
 */
/**
 * Station endpoints need a station-type source, harmonics or UTCEF. Without
 * one, every station route answers 503 ("no data") — never 404, which would
 * claim the requested station id is wrong. Returns true when it answered.
 */
function rejectWithoutStationData(state: ApiState, res: Res): boolean {
  const u = state.utcef?.get() ?? null;
  if (state.data || (u && u.currentStations.length > 0)) return false;
  res.status(503).json({ error: state.error ?? 'no station data loaded (harmonics or UTCEF)' });
  return true;
}

export function handleStations(state: ApiState, req: Req, res: Res): void {
  if (rejectWithoutStationData(state, res)) return;
  const u = state.utcef?.get() ?? null;

  // bbox mode: stations in a map viewport, not just the nearest few to a
  // single reference point. `maxPoints` (aliased by the legacy `limit`)
  // caps how many are returned — a zoomed-out client asks for a low value
  // and gets a spatially-even THINNED subset (stable across pan/zoom, see
  // thinByCellLadder), a zoomed-in client asks for more (or covers a small
  // enough area that everything fits) and gets full detail. This replaces
  // the old behaviour of truncating to the first 500 in array order, which
  // returned an arbitrary spatially-clustered subset and reshuffled as the
  // viewport moved.
  if (req.query.bbox !== undefined) {
    const bbox = parseBbox(req, res);
    if (!bbox) return;
    const maxPoints = parseLimit(
      req.query.maxPoints !== undefined ? 'maxPoints' : 'limit',
      req.query.maxPoints ?? req.query.limit,
      500,
      5000,
      res,
    );
    if (maxPoints === null) return;

    // Gather everything in the viewport first (capped), then thin the
    // MERGED set so harmonic + UTCEF together honour one budget.
    // `info` is built lazily — only for the stations that survive thinning.
    const gathered: Array<{ lat: number; lon: number; info: () => unknown }> = [];
    if (state.data) {
      for (const n of stationsInBbox(state.data, bbox.west, bbox.south, bbox.east, bbox.north, STATION_GATHER_CAP)) {
        gathered.push({
          lat: n.station.latitude,
          lon: n.station.longitude,
          info: () => stationInfo(n.station, { vectorCapable: n.vectorCapable }),
        });
      }
    }
    if (u) {
      for (const s of utcefStationsInBbox(u, bbox)) {
        gathered.push({ lat: s.latitude, lon: s.longitude, info: () => utcefStationInfo(s) });
      }
    }
    res.json(thinByCellLadder(gathered, maxPoints).map((g) => g.info()));
    return;
  }

  const pos = parsePosition(req, res);
  if (!pos) return;
  const limit = parseLimit('limit', req.query.limit, 10, 50, res);
  if (limit === null) return;
  const legacy = state.data
    ? nearestCurrentStations(state.data, pos.lat, pos.lon, limit).map((n) => ({
        distanceKm: n.distanceKm,
        info: stationInfo(n.station, { distanceKm: n.distanceKm, vectorCapable: n.vectorCapable }),
      }))
    : [];
  const utcefNear = u
    ? nearestUtcefStations(u, pos.lat, pos.lon, limit).map((n) => ({
        distanceKm: n.distanceKm,
        info: utcefStationInfo(n.station, { distanceKm: n.distanceKm }),
      }))
    : [];
  const result = [...legacy, ...utcefNear]
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, limit)
    .map((n) => n.info);
  res.json(result);
}

/** GET /stations/:id/timeline — shared like handleStations. */
export function handleStationTimeline(state: ApiState, req: Req, res: Res): void {
  if (rejectWithoutStationData(state, res)) return;
  const win = parseWindow(req, res);
  if (!win) return;

  const s = state.data?.stations.find((st) => st.id === req.params.id);
  if (s) {
    const samples = timeline(state.data!, s, win.start, win.end, win.stepMs);
    res.json({
      station: stationInfo(s),
      units: { speedKn: 'knots (signed, + = flood)', u: 'm/s east', v: 'm/s north' },
      estimated: s.isSubordinate,
      timeline: samples,
    });
    return;
  }

  const us = state.utcef?.get()?.currentStations.find((st) => st.id === req.params.id);
  if (us) {
    const samples: CurrentSample[] = [];
    for (let t = win.start; t <= win.end; t += win.stepMs) samples.push(utcefSampleAt(us, t));
    res.json({
      station: utcefStationInfo(us),
      units: { speedKn: 'knots (magnitude)', u: 'm/s east', v: 'm/s north' },
      estimated: false,
      timeline: samples,
    });
    return;
  }

  res.status(404).json({ error: `unknown station: ${req.params.id}` });
}

/**
 * `GET /coverage` (S-100): a stub that loads `s100Coverage.js` on its first
 * request, so nothing S-100 is imported, parsed or kept in memory for a user
 * who never calls it. The in-process `tidalCurrentsS100.coverage` (src/currentsS100Api.ts) runs this same function.
 * The handler itself answers every 4xx/5xx, so a rejection here is a bug (500
 * with a fixed message; the cause is logged). `stillRunning` (the handle's
 * `running` flag) is checked again after the lazy import, right before the
 * handler reads live state: the import is async, the plugin may have stopped.
 */
export async function handleCoverage(state: ApiState, req: Req, res: Res, stillRunning?: () => boolean): Promise<void> {
  try {
    const { handleCoverageRequest } = await import('./s100Coverage.js');
    if (stillRunning && !stillRunning()) {
      res.status(503).json({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });
      return;
    }
    await handleCoverageRequest(state, req, res, stillRunning);
  } catch (e) {
    // A failed dynamic import is cached by Node until the process restarts (e.g. after an in-place plugin update).
    console.warn(
      `[signalk-tidal-currents] /coverage failed, coverage unavailable (could not import s100Coverage.js or it threw; a failed import stays cached until the server is restarted): ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
    );
    res.status(500).json({ error: 'coverage unavailable' });
  }
}

/**
 * `GET /s111` (S-100): a stub like {@link handleCoverage}: `s100S111Route.js` (the writer, queue, pool and samplers
 * behind it) is imported on the first request. The route answers every 4xx/5xx itself; a rejection here is a bug (500
 * with a fixed message, the cause logged).
 */
export async function handleS111(state: ApiState, req: Req, res: Res, stillRunning?: () => boolean): Promise<void> {
  // A client may hang up while the module is still being imported: the handler registers its own 'close' listener only
  // afterwards and would never see that event, so watch for it here and do not start a generation nobody waits for.
  let closed = false;
  const onClose = (): void => {
    closed = true;
  };
  try {
    res.on?.('close', onClose);
    let handle: typeof import('./s100S111Route.js').handleS111Request;
    try {
      ({ handleS111Request: handle } = await import('./s100S111Route.js'));
    } finally {
      res.off?.('close', onClose);
    }
    if (closed) return;
    await handle(state, req, res, stillRunning);
  } catch (e) {
    console.warn(
      `[signalk-tidal-currents] /s111 failed (could not import s100S111Route.js or it threw; a failed import stays cached until the server is restarted): ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
    );
    res.status(500).json({ error: 's111 unavailable' });
  }
}

/** The in-process `tidalCurrentsS100.s111`: the same core as {@link handleS111}, through the same lazy import. */
export async function s111InProcess(
  state: ApiState,
  bbox: { west: number; south: number; east: number; north: number },
  opts: S111InProcessOptions,
  stillRunning?: () => boolean,
): Promise<S111InProcessResult> {
  const { runS111InProcess } = await import('./s100S111Route.js');
  return runS111InProcess(state, bbox, opts, stillRunning);
}

/**
 * `GET /s104` (S-100 water level): a stub like {@link handleS111}: `s100S104Route.js` (the sampler behind it; the writer,
 * queue and pool are shared with `/s111`) is imported on the first request. The route answers every 4xx/5xx itself; a
 * rejection here is a bug (500 with a fixed message, the cause logged).
 */
export async function handleS104(state: ApiState, req: Req, res: Res, stillRunning?: () => boolean): Promise<void> {
  // A client may hang up while the module is still being imported: see handleS111.
  let closed = false;
  const onClose = (): void => {
    closed = true;
  };
  try {
    res.on?.('close', onClose);
    let handle: typeof import('./s100S104Route.js').handleS104Request;
    try {
      ({ handleS104Request: handle } = await import('./s100S104Route.js'));
    } finally {
      res.off?.('close', onClose);
    }
    if (closed) return;
    await handle(state, req, res, stillRunning);
  } catch (e) {
    console.warn(
      `[signalk-tidal-currents] /s104 failed (could not import s100S104Route.js or it threw; a failed import stays cached until the server is restarted): ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
    );
    res.status(500).json({ error: 's104 unavailable' });
  }
}

/** The in-process `tidalCurrentsS100.s104`: the same core as {@link handleS104}, through the same lazy import. */
export async function s104InProcess(
  state: ApiState,
  bbox: { west: number; south: number; east: number; north: number },
  opts: S104InProcessOptions,
  stillRunning?: () => boolean,
): Promise<S104InProcessResult> {
  const { runS104InProcess } = await import('./s100S104Route.js');
  return runS104InProcess(state, bbox, opts, stillRunning);
}

/** `S104_LEVELS_MAX_POINTS` of s100S104Levels.ts (not imported: that module loads lazily); a list longer than this is only counted. */
const S104_LEVELS_SNAPSHOT_MAX = 400;

/** The in-process `tidalCurrentsS100.s104Levels`: water levels at points as JSON, through the same lazy import (no writer, no queue). */
export async function s104LevelsInProcess(
  state: ApiState,
  points: unknown,
  start: unknown,
  end: unknown,
  opts: S104LevelsOptions,
  stillRunning?: () => boolean,
): Promise<S104LevelsResult> {
  // The lifecycle is the one the call arrived in: a stop/restart while the import is pending answers 503, not new-lifecycle data.
  const holder = state.waterLevel;
  const running = (): boolean => state.waterLevel === holder && (stillRunning === undefined || stillRunning());
  // The request as it was when the call was made: a caller reusing its arrays or options meanwhile changes nothing here. Holes
  // become undefined (still a 400); an over-long list is only counted, so an empty array of its length stands for it.
  const pts = !Array.isArray(points)
    ? points
    : points.length <= S104_LEVELS_SNAPSHOT_MAX
      ? Array.from(points as unknown[], (p) => (Array.isArray(p) ? p.slice() : p))
      : new Array<unknown>(points.length);
  const o: S104LevelsOptions = {};
  if (opts?.verticalDatum !== undefined) o.verticalDatum = opts.verticalDatum;
  if (opts?.step !== undefined) o.step = opts.step;
  if (opts?.signal !== undefined) o.signal = opts.signal;
  let mod: typeof import('./s100S104Levels.js');
  try {
    mod = await import('./s100S104Levels.js');
  } catch (e) {
    // Gone meanwhile: the caller gets the abort or the 503, as after any other await.
    if (o.signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    if (!running()) throw new CurrentsApiError(503, { error: `${CURRENTS_API_PROVIDER_ID} is not running` });
    throw e;
  }
  return mod.runS104Levels(state, pts, start, end, o, running);
}

/**
 * The S-100 routes. Registered only on the `/plugins/signalk-tidal-currents`
 * router (behind `router.access('readonly')`), never on the
 * `/signalk/v2/api/currents` mount, which has no access gate.
 */
export function registerS100Routes(
  router: RouterLike,
  state: ApiState,
  isRunning?: () => boolean,
  /** The change-event hub and the shared SSE admission: `GET /s100/events` is registered only when both are given. */
  events?: { hub: ChangeHub; admission: SseAdmission },
): void {
  router.get('/coverage', (req, res) => {
    // Same 503 body as the in-process handle while the plugin is stopped.
    if (isRunning && !isRunning()) {
      res.status(503).json({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });
      return;
    }
    // The stub answers every request itself. If even its 500 cannot be sent (response already sent or the socket
    // gone: `res.status().json()` throws), log it: never an unhandled rejection.
    handleCoverage(state, req, res, isRunning).catch((e) => {
      console.warn(`[signalk-tidal-currents] /coverage: could not answer: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    });
  });
  router.get('/s111', (req, res) => {
    if (isRunning && !isRunning()) {
      res.status(503).json({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });
      return;
    }
    handleS111(state, req, res, isRunning).catch((e) => {
      console.warn(`[signalk-tidal-currents] /s111: could not answer: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    });
  });
  router.get('/s104', (req, res) => {
    if (isRunning && !isRunning()) {
      res.status(503).json({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });
      return;
    }
    handleS104(state, req, res, isRunning).catch((e) => {
      console.warn(`[signalk-tidal-currents] /s104: could not answer: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    });
  });
  if (events) registerS100EventsRoute(router, events.hub, events.admission, isRunning);
}

/** An `/s100/events` connection whose unsent output exceeds this is closed. */
const S100_EVENTS_MAX_BUFFERED = 1024 * 1024;

/** Heartbeat of an open `/s100/events` connection. */
const S100_EVENTS_HEARTBEAT_MS = 15_000;

/**
 * `GET /s100/events` (S-100 change feed, SSE): the same events `tidalCurrentsS100.onChange` delivers. Framing:
 * `:connected`, `event: ready` ({instance, seq}), then per change `event: change` / `id: <seq>` / `data: <json>`;
 * `:hb` every 15 s; `event: stopped` when the plugin stops. No replay: a client that reconnects resyncs from /coverage.
 * Core code only: the S-100 modules load when the hub's first listener (this connection) triggers its first run.
 */
function registerS100EventsRoute(router: RouterLike, hub: ChangeHub, admission: SseAdmission, isRunning?: () => boolean): void {
  router.get('/s100/events', (req, res) => {
    if (isRunning && !isRunning()) {
      res.status(503).json({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });
      return;
    }
    const headers = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    };
    if (req.method === 'HEAD') {
      // Headers only: no subscription, slot or heartbeat.
      res.writeHead!(200, headers);
      res.end?.();
      return;
    }
    const release = admission.admit(req, res);
    if (!release) return;
    res.writeHead!(200, headers);
    let closed = false;
    const write = (chunk: string): void => {
      if (closed) return;
      res.write!(chunk);
      // A client that does not read must not make the server buffer without bound: drop it (releases everything).
      if ((res.writableLength ?? 0) > S100_EVENTS_MAX_BUFFERED) {
        cleanup();
        res.destroy?.(); // frees what is buffered, which end() would still try to flush
      }
    };
    write(':connected\n\n');
    const heartbeat = setInterval(() => write(':hb\n\n'), S100_EVENTS_HEARTBEAT_MS);
    const unsubscribe = hub.subscribe((ev) => write(`event: change\nid: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`));
    // `ready` once the hub holds its baseline: whatever changes after it arrives as an event.
    const unReady = hub.onBaseline(() => write(`event: ready\ndata: ${JSON.stringify({ instance: hub.instance, seq: hub.seq })}\n\n`));
    const unStopped = hub.onStopped(() => {
      write('event: stopped\ndata: {}\n\n');
      cleanup();
    });
    function cleanup(): void {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      unReady();
      unStopped();
      release!();
      res.end?.();
    }
    // The socket may already be gone (it closed while the admission ran): 'close' would never come.
    if (res.destroyed || res.writableEnded) cleanup();
    else res.on?.('close', cleanup);
  });
}

export function registerRoutes(router: RouterLike, state: ApiState): void {
  const gribData = () => state.grib?.get() ?? null;
  const utcefData = () => state.utcef?.get() ?? null;

  /** 503 unless at least one source (harmonics, UTCEF or GRIB) is loaded. */
  const notReady = (res: Res): boolean => {
    const u = utcefData();
    if (!state.data && !gribData() && !(u && u.currentStations.length > 0)) {
      res.status(503).json({
        error: state.error ?? 'no current data loaded (harmonics, UTCEF or GRIB2)',
      });
      return true;
    }
    return false;
  };

  router.get('/', (_req, res) => {
    if (notReady(res)) return;
    const d = state.data;
    const currents = d ? d.stations.filter((s) => s.isCurrent) : [];
    const g = gribData();
    res.json({
      harmonics: d
        ? {
            source: d.sourceDir,
            constituents: d.constituents.names.length,
            years: `${d.constituents.firstYear}–${d.constituents.firstYear + d.constituents.numYears - 1}`,
            stations: d.stations.length,
            currentStations: currents.length,
            vectorCapable: currents.filter(isVectorCapable).length,
          }
        : null,
      grib: g ? gribSummary(g) : null,
      utcef: (() => {
        const u = utcefData();
        return u ? utcefSummary(u) : null;
      })(),
      preferredSource: state.preferGrib === false ? 'station' : 'grib',
      disclaimer:
        'Predictions from community harmonic data, UTCEF datasets and/or forecast model GRIBs — not official, do not use as sole source for navigation.',
    });
  });

  router.get('/stations', (req, res) => handleStations(state, req, res));

  router.get('/stations/:id', (req, res) => {
    if (rejectWithoutStationData(state, res)) return;
    const s = state.data?.stations.find((st) => st.id === req.params.id);
    if (s) {
      res.json(stationInfo(s, { offsets: s.offsets }));
      return;
    }
    const us = utcefData()?.currentStations.find((st) => st.id === req.params.id);
    if (us) {
      res.json(utcefStationInfo(us));
      return;
    }
    res.status(404).json({ error: `unknown station: ${req.params.id}` });
  });

  router.get('/stations/:id/timeline', (req, res) => handleStationTimeline(state, req, res));

  // Position-based timeline — the natural access pattern for gridded GRIB
  // data (no station in the request). Every sample goes through the same
  // resolver as /vector (resolveAt), so a window extending past the GRIB
  // forecast horizon degrades to the next source per sample rather than
  // failing, and /timeline can never disagree with /vector.
  router.get('/timeline', (req, res) => {
    if (notReady(res)) return;
    const pos = parsePosition(req, res);
    if (!pos) return;
    const win = parseWindow(req, res);
    if (!win) return;

    const ctx = createResolveCtx(state, stationReachKm(state));
    const samples: Array<CurrentSample & { source: 'grib' | 'utcef' | 'station' }> = [];
    let station: ResolvedVector | null = null; // first sample answered by a legacy station
    let utcefStation: ResolvedVector | null = null; // first sample answered by a UTCEF station
    for (let t = win.start; t <= win.end; t += win.stepMs) {
      const r = resolveAt(ctx, pos.lat, pos.lon, t);
      if (!r) continue;
      samples.push({ ...r.sample, source: r.source });
      if (r.source === 'station') station ??= r;
      else if (r.source === 'utcef') utcefStation ??= r;
    }
    if (samples.length === 0) {
      res.status(404).json({ error: 'no current data source covers this position/window' });
      return;
    }
    res.json({
      position: { latitude: pos.lat, longitude: pos.lon },
      station: station?.station ? stationInfo(station.station, { distanceKm: station.distanceKm }) : null,
      utcefStation: utcefStation?.utcefStation
        ? utcefStationInfo(utcefStation.utcefStation, { distanceKm: utcefStation.distanceKm })
        : null,
      units: {
        speedKn: 'knots (legacy-station samples: signed along flood/ebb axis; UTCEF/GRIB samples: magnitude)',
        u: 'm/s east',
        v: 'm/s north',
      },
      timeline: samples,
    });
  });

  router.get('/vector', (req, res) => {
    if (notReady(res)) return;
    const pos = parsePosition(req, res);
    if (!pos) return;
    const time = req.query.time ? Date.parse(String(req.query.time)) : Date.now();
    if (!Number.isFinite(time)) {
      res.status(400).json({ error: 'invalid time — expected ISO 8601' });
      return;
    }
    const resolved = resolveVector(state, pos.lat, pos.lon, time);
    if (!resolved) {
      res.status(404).json({ error: 'no GRIB coverage and no vector-capable current station nearby' });
      return;
    }
    res.json({
      source: resolved.source,
      station: resolved.station
        ? stationInfo(resolved.station, { distanceKm: resolved.distanceKm })
        : resolved.utcefStation
          ? utcefStationInfo(resolved.utcefStation, { distanceKm: resolved.distanceKm })
          : null,
      sample: resolved.sample,
    });
  });

  // Current vector field over a viewport for map overlays — the gridded
  // equivalent of /stations?bbox=…. Candidate positions (GRIB lattice nodes
  // and in-view stations) are chosen here; WHO answers at each one is decided
  // by the resolver (resolveAt / claimAt in resolve.ts), exactly as /vector
  // does, so the map can never disagree with /vector or the published
  // deltas. See gridPoints for the density rule.
  router.get('/grid', (req, res) => {
    const g = gribData();
    const u = utcefData();
    const haveUtcef = !!(u && u.currentStations.length > 0);
    const stationsQ = String(req.query.stations ?? '').toLowerCase();
    const includeStations = stationsQ === '1' || stationsQ === 'true';
    if (!g && !haveUtcef && !(includeStations && state.data)) {
      res
        .status(503)
        .json({ error: includeStations ? 'no GRIB, UTCEF or harmonic current data loaded' : 'no GRIB or UTCEF current data loaded' });
      return;
    }
    const bbox = parseBbox(req, res);
    if (!bbox) return;
    const time = req.query.time ? Date.parse(String(req.query.time)) : Date.now();
    if (!Number.isFinite(time)) {
      res.status(400).json({ error: 'invalid time — expected ISO 8601' });
      return;
    }
    const maxPoints = parseLimit('maxPoints', req.query.maxPoints, 400, 5000, res);
    if (maxPoints === null) return;
    const ctx = createResolveCtx(state, stationReachKm(state), { bbox, legacy: includeStations });
    res.json({
      time: new Date(time).toISOString(),
      units: { speedKn: 'knots (magnitude)', u: 'm/s east', v: 'm/s north' },
      points: gridPoints(ctx, bbox, time, maxPoints),
    });
  });
}

/** One /grid point: a GRIB lattice sample or a station, tagged with its source. */
export interface GridPoint {
  latitude: number;
  longitude: number;
  speedKn: number;
  direction: number;
  u: number;
  v: number;
  source: 'grib' | 'utcef' | 'station';
  stationId?: string;
}

type Bbox = { west: number; south: number; east: number; north: number };

const round4 = (x: number): number => Math.round(x * 1e4) / 1e4;
/** Numeric position key at the lattice's 1e-4° output rounding (lon folded into [0, 360)). */
const posKey = (lat: number, lon: number): number => Math.round(lat * 1e4) * 4_000_000 + Math.round((((lon % 360) + 360) % 360) * 1e4);

/**
 * Geometry-only base stride of a lattice: the smallest power of two for which a
 * window of the bbox's size (`cellsX` × `cellsY` grid cells, plus the one-index
 * overhang of gribLatticeWindows on each side) holds at most `maxPoints`
 * nodes. Because the bound covers the worst window position, panning a
 * same-size view can never push the candidate count over the budget (and so
 * never triggers the candidate-thinning fallback in gridPoints). Exception: a
 * view over the seam of an all-longitude grid (two windows) can hold one lattice
 * column more, when the stride does not divide the column count.
 */
function baseStride(cellsX: number, cellsY: number, maxPoints: number): number {
  let s = 1;
  while (Math.ceil((cellsX + 2) / s) * Math.ceil((cellsY + 2) / s) > maxPoints && s < 2 ** 30) s *= 2;
  return s;
}

/** The point a resolved vector becomes at (lat, lon); null when it has no usable set/drift. */
function gridPointOf(r: ResolvedVector, lat: number, lon: number): GridPoint | null {
  const s = r.sample;
  if (s.u === null || s.v === null || s.direction === null) return null;
  const base = { latitude: lat, longitude: lon, direction: s.direction, u: s.u, v: s.v };
  if (r.source === 'grib') return { ...base, speedKn: s.speedKn, source: 'grib' };
  if (r.source === 'utcef') return { ...base, speedKn: s.speedKn, source: 'utcef', stationId: r.utcefStation!.id };
  return { ...base, speedKn: Math.abs(s.speedKn), source: 'station', stationId: r.station!.id };
}

/**
 * Is the position sea for `grid` — does any GRIB layer of this request have a
 * value on that grid there in ANY of its slots (ignoring source priority)?
 * Checks every layer's series on that grid — a dataset-stack file subset is its
 * own series and can have a value where the all-files series has none (another
 * file wins that valid time there). Deliberately time-independent: past the
 * GRIB time range a sea node keeps the station answer the resolver falls
 * through to; only land nodes are dropped.
 */
function gridIsSea(ctx: ResolveCtx, grid: GridSeries['grid'], lat: number, lon: number): boolean {
  // Lattice positions are a pure function of the grid node, so posKey is a
  // bounded memo key for the coastline scan (no rescans across requests).
  const key = posKey(lat, lon);
  for (const l of ctx.layers) {
    if (!l.series) continue;
    for (const s of l.series) if (s.grid === grid && gribSeriesDefinedAt(s, lat, lon, key)) return true;
  }
  return false;
}

/** One index window of a grid geometry's lattice for a request (two when the box crosses the seam of an all-longitude grid), with its geometry-only base stride. */
interface LatticePlan {
  grid: GridSeries['grid'];
  win: { iMin: number; iMax: number; jMin: number; jMax: number };
  /** Power of two; depends only on the bbox size and this grid's cell size. */
  base: number;
}

/** Number of multiples of `stride` (from index 0) within [min, max]. */
const multiplesIn = (min: number, max: number, stride: number): number => {
  const n = Math.floor(max / stride) - Math.ceil(min / stride) + 1;
  return n > 0 ? n : 0;
};

/**
 * /grid points = candidate positions + the resolver.
 *
 * Density has ONE rule, and it looks only at geometry and counts — never at
 * what the data says:
 *   1. Each GRIB grid (distinct geometry) has a base stride, a power of two
 *      from the bbox size and the grid's cell size alone (baseStride). Lattice nodes are
 *      the grid's own (i, j) indices that are multiples of the stride, from
 *      index 0, so lattices at different strides NEST: a density change only
 *      adds or removes nodes, it never moves one.
 *   2. Station winners (in-view stations that win their own position) are
 *      found first; W = their number. Winning one's own position is almost
 *      static, so it is read from a one-byte-per-station array filled once by
 *      the resolver (ownWinFor); only the stations flagged time-dependent
 *      (coastline cells) go through claimAt per request.
 *   3. Fill level k: every grid uses stride max(1, base / 2^k). The densest k
 *      with C(k) + W <= maxPoints is chosen, C(k) being the number of lattice
 *      CANDIDATES at that level (index arithmetic, no probing); k = 0 if none
 *      fits. That level's candidates are resolved once. Land and uncovered
 *      candidates count against the budget — deterministic, no trial passes.
 *   4. Each candidate p of grid G goes through resolveAt: a GRIB answer from
 *      G itself is emitted, a GRIB answer from another grid is dropped (that
 *      grid's own lattice shows it), a station answer is emitted as that
 *      station's vector (stationId), no answer is dropped.
 *   5. Winners whose position a lattice point already shows are skipped; the
 *      rest are thinned (thinByCellLadder) into what the lattice left, and
 *      only the survivors (<= maxPoints) re-derive their claim for sampling.
 * The lattice never exceeds maxPoints (candidates are thinned first if k = 0
 * still overflows), so the total is <= maxPoints by construction.
 */
export function gridPoints(ctx: ResolveCtx, bbox: Bbox, time: number, maxPoints: number): GridPoint[] {
  // 1. Station winners. Whether a station wins its OWN position is almost
  // static (resolve.ts ownWinFor: one byte per station, filled once by the very
  // same claim loop), so the in-view stations are gathered as array positions
  // and only the time-dependent ones (coastline cells) are re-decided with
  // claimAt. Winners live in parallel typed arrays (no per-station objects, even
  // when every station in a zoomed-out view wins): a Winner object exists only
  // for the survivors of the thinning below.
  const hasLayer = (type: 'utcef' | 'harmonic') => ctx.layers.some((l) => l.type === type);
  type Source = {
    kind: 'utcef' | 'station';
    ranks: Uint32Array;
    items: readonly (UtcefCurrentStation | IdxStation)[];
    own: Uint8Array;
    lat(r: number): number;
    lon(r: number): number;
  };
  const sources: Source[] = [];
  if (ctx.utcef && ctx.utcefIndex && hasLayer('utcef')) {
    const index = ctx.utcefIndex.points;
    sources.push({
      kind: 'utcef',
      ranks: index.inBboxRanks(bbox.west, bbox.south, bbox.east, bbox.north, false),
      items: ctx.utcef.currentStations,
      own: ownWinFor(ctx, 'utcef', time),
      lat: index.latAt,
      lon: index.lonAt,
    });
  }
  if (ctx.harmonics && ctx.legacyIndex && hasLayer('harmonic')) {
    const index = ctx.legacyIndex.index;
    sources.push({
      kind: 'station',
      ranks: index.inBboxRanks(bbox.west, bbox.south, bbox.east, bbox.north, false),
      items: index.items,
      own: ownWinFor(ctx, 'station', time),
      lat: index.latAt,
      lon: index.lonAt,
    });
  }
  let capacity = 0;
  for (const src of sources) for (const r of src.ranks) if (src.own[r] !== OWN_LOSES) capacity++;
  const wRank = new Uint32Array(capacity);
  const wSrc = new Uint8Array(capacity);
  const wLat = new Float64Array(capacity);
  const wLon = new Float64Array(capacity);
  let wCount = 0;
  sources.forEach((src, si) => {
    for (let n = 0; n < src.ranks.length; n++) {
      const rank = src.ranks[n];
      const o = src.own[rank];
      if (o === OWN_LOSES) continue;
      if (o === OWN_TIME_DEPENDENT) {
        const s = src.items[rank];
        const claim = claimAt(ctx, s.latitude, s.longitude, time);
        if (!claim || claim.source !== src.kind || (claim as { station?: unknown }).station !== s) continue;
      }
      wRank[wCount] = rank;
      wSrc[wCount] = si;
      wLat[wCount] = src.lat(rank);
      wLon[wCount] = src.lon(rank);
      wCount++;
    }
  });

  // 2. Lattice plans: one per index window of each distinct grid geometry the GRIB layers answer from.
  const plans: LatticePlan[] = [];
  if (ctx.grib) {
    const geometries = new Set<GridSeries['grid']>();
    for (const l of ctx.layers) if (l.type === 'grib2') for (const s of l.series!) geometries.add(s.grid);
    const lonSpan = bbox.east - bbox.west;
    const latSpan = bbox.north - bbox.south;
    for (const series of ctx.grib.series) {
      const grid = series.grid;
      if (!geometries.has(grid)) continue;
      const base = baseStride(lonSpan / Math.abs(grid.di), latSpan / Math.abs(grid.dj), maxPoints);
      for (const win of gribLatticeWindows(grid, bbox)) plans.push({ grid, win, base });
    }
  }
  const strideAt = (p: LatticePlan, k: number): number => Math.max(1, p.base / 2 ** k);
  const candidateCount = (k: number): number => {
    let n = 0;
    for (const p of plans) n += multiplesIn(p.win.iMin, p.win.iMax, strideAt(p, k)) * multiplesIn(p.win.jMin, p.win.jMax, strideAt(p, k));
    return n;
  };
  let level = 0;
  const maxLevel = plans.reduce((m, p) => Math.max(m, Math.log2(p.base)), 0);
  for (let k = maxLevel; k >= 1; k--) {
    if (candidateCount(k) + wCount <= maxPoints) {
      level = k;
      break;
    }
  }

  // 3. The chosen level's candidates, resolved once.
  interface Cand {
    lat: number;
    lon: number;
    grid: GridSeries['grid'];
  }
  let cands: Cand[] = [];
  for (const p of plans) {
    const s = strideAt(p, level);
    const { grid, win } = p;
    for (let j = Math.ceil(win.jMin / s) * s; j <= win.jMax; j += s) {
      const lat = round4(grid.lat0 + j * grid.dj);
      for (let i = Math.ceil(win.iMin / s) * s; i <= win.iMax; i += s) {
        const lon = round4(((((grid.lon0 + i * grid.di + 180) % 360) + 360) % 360) - 180);
        cands.push({ lat, lon, grid });
      }
    }
  }
  // Level 0 can still overflow (several overlapping grids, rounding at their
  // edges): thin the candidate POSITIONS (stable spatial ladder) so the
  // resolver is never asked about more than maxPoints positions.
  if (cands.length > maxPoints) cands = thinByCellLadder(cands, maxPoints);

  const points: GridPoint[] = [];
  const taken = new Set<number>();
  for (const c of cands) {
    const r = resolveAt(ctx, c.lat, c.lon, time, (claim) => claim.source !== 'grib' || claim.series.grid === c.grid);
    if (!r) continue;
    // A station answer at a lattice node is only legitimate at sea: where this
    // grid has data at some time and the station outranks it (source priority)
    // or the time is past the GRIB range. On land (never defined on this grid)
    // the resolver falls through to the nearest station, and drawing that
    // vector at the node would paint arrows over land; the station is shown at
    // its own position instead (step 4).
    if (r.source !== 'grib' && !gridIsSea(ctx, c.grid, c.lat, c.lon)) continue;
    const key = posKey(c.lat, c.lon);
    if (taken.has(key)) continue; // a station answer already shown here by an overlapping lattice
    const pt = gridPointOf(r, c.lat, c.lon);
    if (!pt) continue;
    taken.add(key);
    points.push(pt);
  }

  // 4. Station winners the lattice does not already show, thinned into the rest
  // of the budget. Only the survivors (<= maxPoints) re-derive their claim.
  if (taken.size > 0) {
    let kept = 0;
    for (let k = 0; k < wCount; k++) {
      if (taken.has(posKey(wLat[k], wLon[k]))) continue;
      wRank[kept] = wRank[k];
      wSrc[kept] = wSrc[k];
      wLat[kept] = wLat[k];
      wLon[kept] = wLon[k];
      kept++;
    }
    wCount = kept;
  }
  const keep = thinIndicesByCellLadder(wLat, wLon, wCount, Math.max(0, maxPoints - points.length));
  const emit = (k: number) => {
    const src = sources[wSrc[k]];
    const s = src.items[wRank[k]];
    const claim = claimAt(ctx, s.latitude, s.longitude, time);
    if (!claim || claim.source !== src.kind || (claim as { station?: unknown }).station !== s) return; // cannot happen: ownWin said this station wins here
    const r = sampleClaimAt(ctx, claim, s.latitude, s.longitude, time);
    const pt = r ? gridPointOf(r, s.latitude, s.longitude) : null;
    if (pt) points.push(pt);
  };
  if (keep) for (const k of keep) emit(k);
  else for (let k = 0; k < wCount; k++) emit(k);
  return points;
}
