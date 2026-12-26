// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * In-process S-100 handle, published to other plugins (the charts provider)
 * through Signal K's PropertyValues mechanism as the well-known property
 * `tidalCurrentsS100`, SEPARATE from `currentsApi` (see README "In-process
 * API for other plugins"). Feature-detect by `apiVersion`.
 *
 * `coverage(bbox, opts?)` runs the same handler as
 * `GET /plugins/signalk-tidal-currents/coverage` (`handleCoverage` in
 * src/api.ts: the lazy import of src/s100Coverage.ts, the `running` re-check
 * after that import) so the JSON is identical; an HTTP error status
 * (400/500/503) becomes a rejection with a `CurrentsApiError` carrying the
 * same status and body.
 *
 * `s111(bbox, opts?)` runs the same core as `GET .../s111` (`s111InProcess` in
 * src/api.ts: the lazy import of src/s100S111Route.ts) and resolves with the
 * file as a once-consumable body; errors reject with the same status and body.
 *
 * `onChange(listener)` registers on the change hub (src/changeEvents.ts, core: a Set and `notify`; the diff code,
 * src/s100Events.ts, loads on the first debounced run, i.e. only once somebody listens).
 * `s104(bbox, opts?)` is the same for the S-104 water-level file (`s104InProcess`, lazy import of src/s100S104Route.ts).
 * `s104Levels(points, start, end, opts?)` answers water levels at points as JSON, no file (`s104LevelsInProcess`, lazy import of
 * src/s100S104Levels.ts: no writer, no queue). `capabilities` announces additive options and fields.
 *
 * Zero cost: this module imports NO S-100 runtime code (only the api.ts stubs,
 * whose dynamic imports run on the first `coverage()` / `s111()` / `s104()` call). Creating the
 * handle is one tiny frozen object. It is deliberately not named `s100*` so
 * the zero-cost test's "S-100 module" pattern does not match it: this file is
 * part of the always-loaded core, the S-100 code behind it is not.
 *
 * The handle is one stable object per plugin instance: it reads the live
 * `ApiState` at call time, stays valid across a config save (stop/start) and
 * rejects with 503 while the plugin is stopped.
 */

import type { Writable } from 'node:stream';

import { ApiState, handleCoverage, s104InProcess, s104LevelsInProcess, s111InProcess } from './api.js';
import { ChangeHub, S100ChangeEvent, createChangeHub } from './changeEvents.js';
import { CURRENTS_API_PROVIDER_ID, CurrentsApiError, definedOnly, invoke } from './currentsApi.js';

/** PropertyValues name the handle is emitted under. */
export const S100_API_PROPERTY = 'tidalCurrentsS100';
/**
 * Contract version; bump only on a change that would break a consumer. An additive option or field does NOT bump it:
 * it is announced in `capabilities` (feature-detect there).
 */
export const S100_API_VERSION = 1;

/** What the handle supports beyond the base contract (deep-frozen, one shared object). */
export interface S100Capabilities {
  /** `'step'`: `s104` (and `GET /s104`) takes a `step`. Absent on older versions. */
  readonly s104?: { readonly opts: readonly 'step'[] };
  /** `fields`: optional fields of the answer; `'issued'` = `sources[].issued` (the top-level `issued` is always there). */
  readonly s104Levels: {
    readonly opts: readonly ('verticalDatum' | 'signal' | 'step')[];
    readonly fields: readonly ('node' | 'via' | 'etag' | 'issued')[];
  };
}
const CAPABILITIES: S100Capabilities = Object.freeze({
  s104: Object.freeze({ opts: Object.freeze(['step'] as const) }),
  s104Levels: Object.freeze({
    opts: Object.freeze(['verticalDatum', 'signal', 'step'] as const),
    fields: Object.freeze(['node', 'via', 'etag', 'issued'] as const),
  }),
});

export type { S100Change, S100ChangeBbox, S100ChangeEvent, S100ChangeReason } from './changeEvents.js';

/** S-100 vertical depth of a current source / file: metres below datum 3 (MSL); `null` = surface values. */
export interface CoverageDepthDto {
  kind: 'heightOrDepth';
  depth: number;
  verticalDatum: 3;
}

/** Bounds of the requested box. `west > east` (`crosses`) = a box running east across +-180. */
export interface CoverageBboxDto {
  west: number;
  south: number;
  east: number;
  north: number;
  crosses: boolean;
}

/** One data source (dataset) that reaches the box. See the OpenAPI `CoverageSource` schema. */
export interface CoverageSourceDto {
  /** Stack entry id: a manifest install id, `orphan:grib:<file>`, `orphan:utcef:<file>`, `grib:<file>`, `utcef:<file>` (a file by its dataset-relative path) or `legacy:harmonic`. */
  id: string;
  /** 0-based position in `sources[]` (the user's priority order). */
  rank: number;
  kind: 'gribForecast' | 'harmonicPrediction';
  quantity: 'current' | 'waterLevel';
  /** S-100 dataDynamicity: 5 = forecast, 2 = astronomical prediction. */
  dataDynamicity: 5 | 2;
  layout: 'grid' | 'stations';
  /** S-100 dataCodingFormat: 2 = regular grid, 1 = fixed stations. */
  dataCodingFormat: 2 | 1;
  /** The dataset's full extent, longitudes in -180..180; a dataset crossing +-180 has `west > east`. */
  extent: { west: number; south: number; east: number; north: number };
  /** Cell size in degrees (finest series); null for stations. */
  resolution: { dLon: number; dLat: number } | null;
  /** Current grids and stations only (absent for water level): null = surface. */
  depth?: CoverageDepthDto | null;
  time: {
    start: string | null;
    end: string | null;
    /** ISO 8601 durations of the distinct intervals between consecutive valid times of the entry (one axis with start / end / count), e.g. ["PT1H","PT3H"]. */
    steps: string[];
    count?: number;
    defaultStep?: string;
  };
  /** Grids: nodes inside the box at stride 1 (as the sampler plans them). Stations: stations inside the box. */
  nodesInBox: number;
  version?: { cycle?: string; downloadedAt?: string; sha256?: string };
  /**
   * When the data was updated: current sources take the manifest download time, else the newest file modification time;
   * water-level sources the newest file modification time. Not the model run (see `issued`).
   */
  lastUpdated: string | null;
  /**
   * Water level only: the model run of the data (ISO 8601 UTC), from the GRIB2 section 1 reference time when its
   * significance is 0 (analysis) or 1 (start of forecast); the oldest run when the steps come from several. Absent when
   * unknown. Read it with `dataDynamicity`: 2 = astronomical prediction; 5 without `issued` = a forecast whose run time
   * is unknown.
   */
  issued?: string;
  etag: string;
  /** Water level only. `datum` / `datumMethod` are the file's own; `servedDatum` is what S-104 would carry (the same unless `via`). */
  datum?: string | null;
  datumMethod?: string | null;
  /** The datum of the served values (the converted one when `via` is set); null when the file's own datum is unknown. */
  servedDatum?: string | null;
  /** Set when the level is served through a separation grid (`level_to = level_from + separation`): the datum it lands on and the grid file (path under `waterlevel/`). */
  via?: { toDatum: string; grid: string };
  /** Water level only: true when the served datum passed tide-gauge validation (router-data#56), else false. */
  datumValidated?: boolean;
  /** S-100 vertical datum code of the SERVED level. */
  s100VerticalDatum?: number | null;
  s104Eligible?: boolean;
  notEligibleReason?: string;
}

/** One file `/s111` or `/s104` would answer with. */
export type CoverageFileDto =
  | {
      product: 'S-111';
      layout: 'grid' | 'stations';
      dataCodingFormat: 2 | 1;
      /** null = surface. */
      depth: CoverageDepthDto | null;
      /** Source ids, priority order. */
      sources: string[];
    }
  | {
      product: 'S-104';
      layout: 'grid';
      dataCodingFormat: 2;
      verticalDatum: number;
      sources: string[];
    };

/** Body of `GET /coverage` (and result of `tidalCurrentsS100.coverage`). */
export interface CoverageDto {
  bbox: CoverageBboxDto;
  /** Strong ETag of this answer: changes with the data, the priority order, the station reach, the box and the quantity. */
  etag: string;
  /** Limits of one `/s111` / `/s104` answer: values = nodes x steps, maxSteps per instance. */
  budget: { values: number; maxSteps: number };
  files: CoverageFileDto[];
  /** In the user's priority order. */
  sources: CoverageSourceDto[];
}

/** A box in degrees, longitudes -180..180. `west > east` = a box running east across +-180. */
export interface S100Bbox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Options of `tidalCurrentsS100.s111`: the query parameters of `GET /s111`, plus the request's `If-None-Match` and an abort signal. */
export interface S111InProcessOptions {
  start?: string;
  end?: string;
  step?: string;
  source?: string;
  layout?: 'grid' | 'stations';
  depth?: number;
  res?: number;
  /** An `If-None-Match` header value: a match resolves `{ notModified: true }` without generating a file. */
  ifNoneMatch?: string;
  signal?: AbortSignal;
}

/** The answer of `tidalCurrentsS100.s111`. */
export type S111InProcessResult =
  | { notModified: true; etag: string; fileName: string }
  | {
      notModified: false;
      /** Weak: `W/"s111-..."`. Equal data is not byte-identical (HDF5 stamps one-second times). */
      etag: string;
      fileName: string;
      /** Bytes of the file. */
      size: number;
      /** The requested selector ('merged' or a dataset id). */
      source: string;
      layout: 'grid' | 'stations';
      /** S-100 dataCodingFormat: 2 = regular grid, 1 = fixed stations. */
      dataCodingFormat: 2 | 1;
      /** null = surface values. */
      depth: CoverageDepthDto | null;
      /** Writes the body to `w` (and ends it). Consumes the body. */
      pipeTo(w: Writable): Promise<void>;
      /** The body in <= 64 KB chunks: every chunk is a view on ONE reused buffer, valid only until the next one is requested. Consumes the body. */
      chunks(): AsyncIterable<Uint8Array>;
      /** The whole file in one exact-size array. Consumes the body. */
      bytes(): Promise<Uint8Array>;
      /** Releases the file unread (idempotent; a consumed body needs no call). */
      destroy(): void;
    };

/** Options of `tidalCurrentsS100.onChange`. */
export interface S100OnChangeOptions {
  /**
   * Called once the plugin holds its baseline (at once when it already does), with the `instance` and the `seq` of the last
   * event emitted so far: an event with a higher `seq` (same `instance`) is newer than anything you read after this call.
   * The same moment as the `ready` frame of `GET /s100/events`. Called asynchronously, also across a plugin stop/start (it
   * fires at the next held baseline, with the new `instance`); an exception it throws, or a rejection of the promise it returns, is logged.
   */
  onReady?(info: { instance: string; seq: number }): unknown;
}

/** Options of `tidalCurrentsS100.s104`: the query parameters of `GET /s104` (grid only, no `depth`), plus the request's `If-None-Match` and an abort signal. */
export interface S104InProcessOptions {
  start?: string;
  end?: string;
  /** ISO 8601 duration, default `'PT30M'`: the time step of the astronomical sources (`dataDynamicity` 2). Forecasts keep their own times; with a forecast as explicit `source` it is a 400. Announced as `capabilities.s104.opts` `'step'`. */
  step?: string;
  /** `'merged'` (default) or a water-level source id from `coverage()`. */
  source?: string;
  /** S-100 vertical datum code (`coverage().files[].verticalDatum`): picks the datum group of a merged request. */
  verticalDatum?: number;
  res?: number;
  /** An `If-None-Match` header value: a match resolves `{ notModified: true }` without generating a file. */
  ifNoneMatch?: string;
  signal?: AbortSignal;
}

/** The answer of `tidalCurrentsS100.s104`. */
export type S104InProcessResult =
  | { notModified: true; etag: string; fileName: string }
  | {
      notModified: false;
      /** Weak: `W/"s104-..."`. Equal data is not byte-identical (HDF5 stamps one-second times). */
      etag: string;
      fileName: string;
      /** Bytes of the file. */
      size: number;
      /** The requested selector ('merged' or a water-level source id). */
      source: string;
      layout: 'grid';
      /** S-100 dataCodingFormat: 2 = regular grid. */
      dataCodingFormat: 2;
      /** S-100 vertical datum code of the file's values (23 = LAT, 44 = BSCD2000, 12 = MLLW, 24 = LWD, 3 = MSL). */
      verticalDatum: number;
      /** Catalog name of that datum (`lat`, `bscd2000`, `mllw`, `lwd`, `msl`). */
      servedDatum: string;
      /** True when every contributing source's served datum passed tide-gauge validation (router-data#56), else false. */
      datumValidated: boolean;
      /** Writes the body to `w` (and ends it). Consumes the body. */
      pipeTo(w: Writable): Promise<void>;
      /** The body in <= 64 KB chunks: every chunk is a view on ONE reused buffer, valid only until the next one is requested. Consumes the body. */
      chunks(): AsyncIterable<Uint8Array>;
      /** The whole file in one exact-size array. Consumes the body. */
      bytes(): Promise<Uint8Array>;
      /** Releases the file unread (idempotent; a consumed body needs no call). */
      destroy(): void;
    };

/** Options of `tidalCurrentsS100.s104Levels`. */
export interface S104LevelsOptions {
  /** S-100 vertical datum code (`coverage().files[]`: 23 LAT, 44 BSCD2000, 12 MLLW, 24 LWD, 3 MSL): answer from that datum group only. Absent = the first group (lat, bscd2000, mllw, lwd, msl) that serves a point. Never mapped or defaulted. */
  verticalDatum?: number;
  /** ISO 8601 duration, default `'PT30M'`: the time step of the astronomical sources, as in `s104`. Announced as `'step'` in `capabilities.s104Levels.opts`. */
  step?: string;
  signal?: AbortSignal;
}

/** One water-level source used by an `s104Levels` answer: the `/coverage` description of it, with the same `etag`. */
export interface S104LevelsSource {
  /** Source id as `coverage()` lists it. */
  id: string;
  /** 5 = forecast, 2 = astronomical prediction (tide only, no weather). */
  dataDynamicity: 5 | 2;
  /** S-100 vertical datum code of the SERVED heights. */
  s100VerticalDatum: number;
  /** Catalog name of that datum (`lat`, `bscd2000`, `mllw`, `lwd`, `msl`). */
  servedDatum: string;
  /** Set when the level is served through a separation grid, as in `CoverageSourceDto.via`. */
  via?: { toDatum: string; grid: string };
  /** True when the served datum passed tide-gauge validation (router-data#56), else false. */
  datumValidated: boolean;
  /** The `/coverage` ETag of this source (changes when its data changes). */
  etag: string;
  /**
   * The model run of the heights this answer takes from the source (ISO 8601 UTC): the GRIB2 section 1 reference time
   * when its significance is 0 (analysis) or 1 (start of forecast); the oldest run when those steps come from several.
   * Read from the data, so a copied file keeps it. Absent when unknown. Read it with `dataDynamicity`:
   * 2 = astronomical prediction; 5 without `issued` = a forecast whose run time is unknown.
   * Announced as `'issued'` in `capabilities.s104Levels.fields`.
   */
  issued?: string;
}

/** One answered point of `s104Levels`, in the order asked. */
export interface S104LevelsPoint {
  /** The asked `[lon, lat]`, as given. */
  at: [number, number];
  /** The grid node the heights are read at (`[lon, lat]`, lon in -180..180): the nearest corner of the point's cell that has a value. Absent when `source` is null. */
  node?: [number, number];
  /**
   * Id of the ONE source that answers the point; null = no data (`times` and `heights` are empty). A forecast answers up to its last
   * time; for the astronomical tide after it, ask again with a `start` later than that time.
   */
  source: string | null;
  /** ISO 8601 UTC, strictly increasing: the source's own times (an astronomical source: whole steps since 1970-01-01T00:00Z) in the window plus the bracketing one on each side. */
  times: string[];
  /** Metres above the datum of the source, one per time, rounded as the S-104 file stores them (0.01 m); null = no value there (land, or a higher-priority source owns that time). */
  heights: (number | null)[];
}

/** The answer of `tidalCurrentsS100.s104Levels`. `uncertainty` is reserved: not set yet. */
export interface S104LevelsResult {
  /** Strong ETag `s104l-<hex>` of the answer's inputs: same request and data, same ETag. */
  etag: string;
  /** ISO time: the newest loaded file mtime among the sources used; null when no source. A file time, not the model run: see `sources[].issued`. */
  issued: string | null;
  /** The sources used by at least one point, once each. */
  sources: S104LevelsSource[];
  points: S104LevelsPoint[];
}

export interface TidalCurrentsS100ApiV1 {
  readonly apiVersion: 1;
  readonly providerId: string;
  /**
   * Optional features beyond the base contract. Additive options / fields are announced here and do not bump `apiVersion`.
   * Optional in the type: a handle of an older plugin version (still apiVersion 1) has none, so feature-detect it.
   */
  readonly capabilities?: S100Capabilities;
  /**
   * What S-100 data (S-111 currents, S-104 water level) the plugin can serve for a box: the same JSON as
   * `GET /plugins/signalk-tidal-currents/coverage?bbox=west,south,east,north[&quantity=]`. Metadata only, nothing is
   * sampled. Rejects with `CurrentsApiError` 400 (bad box or quantity), 500 (could not be computed) or 503 (plugin
   * stopped, or no data loaded).
   */
  coverage(bbox: S100Bbox, opts?: { quantity?: 'current' | 'waterLevel' }): Promise<CoverageDto>;
  /**
   * The S-111 file for a box: the same answer as `GET /plugins/signalk-tidal-currents/s111` (one core behind both, so
   * the checks, ETags, errors and bytes are the HTTP ones). The options are the query parameters of the route
   * (docs/s100-openapi.json): `start` / `end` ISO 8601 date-time strings, `step` an ISO 8601 duration (e.g. 'PT30M',
   * layout 'stations' only; copy one from `coverage()` `time.steps`), `depth` metres below the surface (a finite
   * number, sent as a plain decimal; 0 = surface), `res` an integer node stride (every res-th node from the grid index 0), `source`
   * and `layout` as in HTTP. `ifNoneMatch` is an `If-None-Match` header value (the ETag is weak, `W/"s111-..."`).
   * `signal` abandons the request: it rejects with an `AbortError`, and when no other request shares the generation it
   * is aborted.
   *
   * Resolves with `{ notModified: true, etag, fileName }` when `ifNoneMatch` matches (nothing is generated), else with
   * the file: `etag`, a `fileName` that is distinct per request (the charts provider keys datasets by it), `size`,
   * `source` (the requested selector), `layout`, `dataCodingFormat` (2 grid, 1 stations) and `depth` (null = surface),
   * plus the body, which can be consumed ONCE: `bytes()` (one exact-size copy), `pipeTo(writable)` (waits for each write)
   * or `chunks()` (<= 64 KB views on ONE reused buffer, valid only until the next chunk is requested: copy or write it
   * first). Call `destroy()` when you will not read it; an unread body is dropped by the plugin after 60 s. Consuming after that drop rejects with a plain `Error` (the stall message), not a `CurrentsApiError`. An aborted `signal` ends an unfinished body with an `AbortError` (a half file never looks whole).
   *
   * Rejects with `CurrentsApiError`: 400 (bad request), 404 (nothing in the box / window / source), 413 (over the
   * budget: the body has `suggestion` and possibly `bound`, as the HTTP body), 501 (S-100 output not available), 503
   * (plugin stopped, no data loaded, or the generation queue is full: `retryAfterSec`), 500.
   */
  s111(bbox: S100Bbox, opts?: S111InProcessOptions): Promise<S111InProcessResult>;
  /**
   * Change events: `listener` is called (asynchronously, never inside the trigger's call stack, each listener in its own
   * try/catch) with one {@link S100ChangeEvent} after a download, delete, priority/stack change or hand-dropped file
   * changed what `/coverage` lists. Events are DIFFS of the box-independent listing (added / updated / removed / reranked
   * per entry with the affected `bbox`), coalesced (500 ms after the last trigger, at most 2 s), never empty (except the 'restart' event, which may list no entry). Returns an idempotent `unsubscribe`.
   * Subscribing is the only cost: with no listener the plugin computes nothing. Listeners survive stop/start of the
   * plugin; nothing fires while it is stopped; on each start (when a listener exists) `instance` changes, `seq` restarts
   * at 1 and one event with reasons ['restart'] lists everything current as `added`: resync from that.
   * Consumer flow: subscribe, wait for `onReady` (in process) or `ready` (SSE), THEN read `/coverage`; on each event, (a) re-read
   * `/coverage` for every query box you hold that intersects a change `bbox` (this catches `added` datasets that intersect no
   * cached file, and changes that landed during the first read), and (b) revalidate (If-None-Match) your cached files whose
   * box intersects a change `bbox` (keep one request per box or file in flight, repeat it if another event for that box
   * arrives meanwhile).
   * `opts.onReady` says when the baseline is held, with the `instance` and the last `seq`, as the SSE `ready` frame does.
   * The same events are served as SSE at `GET /plugins/signalk-tidal-currents/s100/events`.
   */
  onChange(listener: (event: S100ChangeEvent) => void, opts?: S100OnChangeOptions): () => void;
  /**
   * The S-104 water-level file for a box: the same answer as `GET /plugins/signalk-tidal-currents/s104` (one core behind
   * both). Options as the route's query parameters (docs/s100-openapi.json): `start` / `end` ISO 8601 date-time strings,
   * `step` an ISO 8601 duration (the time step of astronomical sources),
   * `source` ('merged' or a water-level source id of `coverage()`), `verticalDatum` (an S-100 code of
   * `coverage().files[]`: picks the datum group), `res` an integer node stride, `ifNoneMatch` an `If-None-Match` value
   * (the ETag is weak, `W/"s104-..."`), `signal` to abandon the request: it rejects with an `AbortError`, and when no other request shares the generation it
   * is aborted. A file holds ONE vertical datum (never mixed);
   * merged picks the highest-priority datum group (lat, bscd2000, mllw, lwd, msl) that has a value in the box and window.
   *
   * Resolves with `{ notModified: true, etag, fileName }` or the file: `etag`, `fileName`, `size`, `source`, `layout` ('grid'),
   * `dataCodingFormat` (2), `verticalDatum` (S-100 code), `servedDatum` (name), `datumValidated` (false until the datums are
   * checked against tide-gauge data) and a body consumed ONCE (`bytes()`, `pipeTo()`, `chunks()`, as `s111`; an aborted `signal`
   * ends an unfinished body with an `AbortError`).
   *
   * Rejects with `CurrentsApiError`: 400 (bad request, unknown / current / not eligible source), 404 (no water level in the
   * box / window), 413 (over the budget: `suggestion` / `bound` for `res` and `end`), 501, 503 (plugin stopped, no water
   * level loaded, or the generation queue is full: `retryAfterSec`), 500. An aborted `signal` rejects with an `AbortError`, not a
   * `CurrentsApiError`.
   */
  s104(bbox: S100Bbox, opts?: S104InProcessOptions): Promise<S104InProcessResult>;
  /**
   * Water levels at points as JSON (no file): `points` are `[lon, lat]` (1..400), `start` / `end` ISO 8601 date-time strings.
   * Each point is answered by ONE source (the first of the datum group that has a value at the nearest valued corner of
   * its cell; no stitching), with that source's own times in the window plus the bracketing ones, and heights equal to
   * what `s104()` would write there (same datum groups, same ownership; equal for a `/s104` box that covers the group's contributing series, as its shadow set and group choice depend on its box), rounded to 0.01 m. ONE datum group answers the
   * whole call, never mixed: `opts.verticalDatum` picks it, else the first group (lat, bscd2000, mllw, lwd, msl) in which a point gets a
   * source. A point nothing covers has `source: null` and empty `times` / `heights`.
   *
   * No water level loaded, or none on the asked datum: resolves with `sources: []` and every point null (not a 503).
   * Rejects with `CurrentsApiError`: 400 (bad points, times or `verticalDatum`; the body has `limit` for the point count),
   * 413 (more than 1000 distinct times over all points: the body has `limit` and, when one fits, a verified
   * `suggestion.end`; never a cut answer), 503 (plugin stopped, also when it restarted during the call), 500. An aborted
   * `signal` rejects with an `AbortError`. Needs no writer; the work is split into time slices, so the event loop keeps running.
   */
  s104Levels?(points: [lon: number, lat: number][], start: string, end: string, opts?: S104LevelsOptions): Promise<S104LevelsResult>;
}

/** The handle this plugin version publishes: the V1 contract with every optional member present. */
export type TidalCurrentsS100Api = TidalCurrentsS100ApiV1 & Required<Pick<TidalCurrentsS100ApiV1, 'capabilities' | 's104Levels'>>;

/**
 * Builds the handle. `isRunning` gates every call: while it returns false
 * (before start(), after stop()) `coverage` rejects with status 503.
 */
export function createS100Api(
  state: ApiState,
  isRunning: () => boolean,
  hub: ChangeHub = createChangeHub(state, isRunning),
): TidalCurrentsS100Api {
  return Object.freeze({
    apiVersion: S100_API_VERSION,
    providerId: CURRENTS_API_PROVIDER_ID,
    capabilities: CAPABILITIES,
    coverage(bbox: S100Bbox, opts?: { quantity?: 'current' | 'waterLevel' }) {
      if (!isRunning()) return Promise.reject(new CurrentsApiError(503, { error: `${CURRENTS_API_PROVIDER_ID} is not running` }));
      const b = bbox ?? ({} as Partial<S100Bbox>);
      return invoke(
        (st, req, res) => handleCoverage(st, req, res, isRunning),
        state,
        {},
        definedOnly({ bbox: `${b.west},${b.south},${b.east},${b.north}`, quantity: opts?.quantity }),
      ) as Promise<CoverageDto>;
    },
    onChange(listener: (event: S100ChangeEvent) => void, opts?: S100OnChangeOptions) {
      if (typeof listener !== 'function') throw new TypeError('onChange: listener must be a function');
      const unsubscribe = hub.subscribe(listener);
      const onReady = opts?.onReady;
      let off = false;
      const warn = (e: unknown) =>
        console.warn(`[${CURRENTS_API_PROVIDER_ID}] an onChange onReady callback failed: ${e instanceof Error ? e.message : String(e)}`);
      // Never inside this call (a throwing callback must not leak the listener), and kept across a stop/start. Delivery is bound
      // to the baseline it reports: if the plugin stopped or restarted before the microtask ran, wait for the next baseline.
      let unReady: (() => void) | null = null;
      const waitReady = (): void => {
        if (typeof onReady !== 'function') return;
        unReady = hub.onBaseline(
          () => {
            const info = { instance: hub.instance, seq: hub.seq };
            queueMicrotask(() => {
              if (off) return;
              if (!isRunning() || hub.instance !== info.instance) {
                waitReady();
                return;
              }
              try {
                const r: unknown = onReady(info);
                if (r && typeof (r as PromiseLike<unknown>).then === 'function') Promise.resolve(r).catch(warn);
              } catch (e) {
                warn(e);
              }
            });
          },
          { keep: true },
        );
      };
      waitReady();
      return () => {
        off = true;
        unReady?.();
        unsubscribe();
      };
    },
    s111(bbox: S100Bbox, opts?: S111InProcessOptions) {
      if (!isRunning()) return Promise.reject(new CurrentsApiError(503, { error: `${CURRENTS_API_PROVIDER_ID} is not running` }));
      return s111InProcess(state, bbox, opts ?? {}, isRunning).catch((e: unknown) => {
        // The lazy import failing (not a CurrentsApiError or an abort) is a server fault, like the route's 500.
        if (e instanceof CurrentsApiError || (e instanceof Error && e.name === 'AbortError')) throw e;
        console.warn(`[signalk-tidal-currents] s111() failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        throw new CurrentsApiError(500, { error: 's111 unavailable' });
      });
    },
    s104(bbox: S100Bbox, opts?: S104InProcessOptions) {
      if (!isRunning()) return Promise.reject(new CurrentsApiError(503, { error: `${CURRENTS_API_PROVIDER_ID} is not running` }));
      return s104InProcess(state, bbox, opts ?? {}, isRunning).catch((e: unknown) => {
        if (e instanceof CurrentsApiError || (e instanceof Error && e.name === 'AbortError')) throw e;
        console.warn(`[signalk-tidal-currents] s104() failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        throw new CurrentsApiError(500, { error: 's104 unavailable' });
      });
    },
    s104Levels(points: [number, number][], start: string, end: string, opts?: S104LevelsOptions) {
      if (!isRunning()) return Promise.reject(new CurrentsApiError(503, { error: `${CURRENTS_API_PROVIDER_ID} is not running` }));
      return s104LevelsInProcess(state, points, start, end, opts ?? {}, isRunning).catch((e: unknown) => {
        if (e instanceof CurrentsApiError || (e instanceof Error && e.name === 'AbortError')) throw e;
        console.warn(`[signalk-tidal-currents] s104Levels() failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        throw new CurrentsApiError(500, { error: 's104Levels unavailable' });
      });
    },
  });
}
