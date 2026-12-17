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
 * Zero cost: this module imports NO S-100 runtime code (only the api.ts stub,
 * whose dynamic import runs on the first `coverage()` call). Creating the
 * handle is one tiny frozen object. It is deliberately not named `s100*` so
 * the zero-cost test's "S-100 module" pattern does not match it: this file is
 * part of the always-loaded core, the S-100 code behind it is not.
 *
 * The handle is one stable object per plugin instance: it reads the live
 * `ApiState` at call time, stays valid across a config save (stop/start) and
 * rejects with 503 while the plugin is stopped.
 */

import { ApiState, handleCoverage } from './api.js';
import { CURRENTS_API_PROVIDER_ID, CurrentsApiError, definedOnly, invoke } from './currentsApi.js';

/** PropertyValues name the handle is emitted under. */
export const S100_API_PROPERTY = 'tidalCurrentsS100';
/** Contract version; bump only on a change that would break a consumer. */
export const S100_API_VERSION = 1;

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
  /** GRIB cell size in degrees (finest series); null for stations. */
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
  lastUpdated: string | null;
  etag: string;
  /** Water level only. */
  datum?: string | null;
  datumMethod?: string | null;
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

export interface TidalCurrentsS100ApiV1 {
  readonly apiVersion: 1;
  readonly providerId: string;
  /**
   * What S-100 data (S-111 currents, S-104 water level) the plugin can serve for a box: the same JSON as
   * `GET /plugins/signalk-tidal-currents/coverage?bbox=west,south,east,north[&quantity=]`. Metadata only, nothing is
   * sampled. Rejects with `CurrentsApiError` 400 (bad box or quantity), 500 (could not be computed) or 503 (plugin
   * stopped, or no data loaded).
   */
  coverage(bbox: S100Bbox, opts?: { quantity?: 'current' | 'waterLevel' }): Promise<CoverageDto>;
  /**
   * Declared for the contract, NOT on the object yet (types only): `s111` / `s104` (the file bytes plus `etag`,
   * `source`, `dataCodingFormat` and a distinct `fileName`) land with subproject 6 (`/s111`) and 8c (`/s104`),
   * `onChange` (listener for data, priority and stack changes, returns an unsubscribe function) with subproject 7.
   * Consumers must feature-detect them.
   *
   * The options are the same contract as the query parameters of the HTTP routes (docs/s100-openapi.json):
   * `start` / `end` ISO 8601 date-time strings (UTC), `step` an ISO 8601 duration (e.g. 'PT30M', layout 'stations'
   * only; copy one from `coverage()` `time.steps`), `depth` metres below the surface (0 = surface, no null),
   * `res` an integer node stride (every res-th node from the grid index 0), `source` and `layout` as in HTTP.
   */
  s111?(
    bbox: S100Bbox,
    opts: { start?: string; end?: string; step?: string; source?: string; layout?: 'grid' | 'stations'; depth?: number; res?: number },
  ): Promise<unknown>;
  /** Same contract as `GET /s104` (no `step`, grid only): `start`, `end`, `source`, `layout: 'grid'`, `res`. */
  s104?(bbox: S100Bbox, opts: { start?: string; end?: string; source?: string; layout?: 'grid'; res?: number }): Promise<unknown>;
  onChange?(listener: (event: unknown) => void): () => void;
}

/**
 * Builds the handle. `isRunning` gates every call: while it returns false
 * (before start(), after stop()) `coverage` rejects with status 503.
 */
export function createS100Api(state: ApiState, isRunning: () => boolean): TidalCurrentsS100ApiV1 {
  return Object.freeze({
    apiVersion: S100_API_VERSION,
    providerId: CURRENTS_API_PROVIDER_ID,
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
  });
}
