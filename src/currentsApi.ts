// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * In-process handle to the current-prediction API, published to other
 * plugins through Signal K's PropertyValues mechanism as the well-known
 * property `currentsApi` (see README "In-process API for other plugins").
 *
 * The methods run the SAME handlers as the HTTP routes
 * (`handleStations` / `handleStationTimeline` in src/api.ts) against a
 * capturing response, so the in-process results are byte-for-byte the JSON
 * that `GET /signalk/v2/api/currents/stations…` returns and cannot drift.
 * An HTTP error status (400/404/503) becomes a rejected promise carrying a
 * `CurrentsApiError` with the same status and body.
 *
 * The handle is one stable object per plugin instance that reads the live
 * `ApiState` at call time: it stays valid across a config save (stop/start)
 * and rejects while the plugin is stopped, so it never serves stale data.
 */

import { ApiState, Req, Res, handleCoverage, handleStationTimeline, handleStations } from './api.js';
import { CurrentSample } from './predict.js';

/** PropertyValues name the handle is emitted under. */
export const CURRENTS_API_PROPERTY = 'currentsApi';
/** Contract version; bump only on a change that would break a consumer. */
export const CURRENTS_API_VERSION = 1;
export const CURRENTS_API_PROVIDER_ID = 'signalk-tidal-currents';

/** One element of `GET /stations?latitude=&longitude=` (legacy harmonic or UTCEF station). */
export interface CurrentStationDto {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  /** 'reference' | 'subordinate' (legacy harmonic) or 'harmonic' (UTCEF). */
  type: string;
  distanceKm: number;
  /** True when the station gives a direction (set), not just signed speed. */
  vectorCapable: boolean;
  source?: 'utcef';
  [key: string]: unknown;
}

/** Body of `GET /stations/:id/timeline`. */
export interface CurrentTimelineDto {
  station: Record<string, unknown> & { id: string; name: string; latitude: number; longitude: number };
  units: { speedKn: string; u: string; v: string };
  estimated: boolean;
  timeline: CurrentSample[];
}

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
  /** Stack entry id: a manifest install id, `orphan:grib:<file>`, `orphan:utcef:<file>`, or `legacy:harmonic`. */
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
    /** ISO 8601 durations of the distinct intervals between consecutive valid times, e.g. ["PT1H","PT3H"]. */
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

/** Body of `GET /coverage` (and result of `getCoverage`). */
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

export interface CurrentsApiV1 {
  readonly version: 1;
  readonly providerId: string;
  findStations(latitude: number, longitude: number, limit?: number): Promise<CurrentStationDto[]>;
  getTimeline(stationId: string, startIso: string, endIso: string, stepMinutes?: number): Promise<CurrentTimelineDto>;
  /**
   * What S-100 data (S-111 currents, S-104 water level) the plugin can serve for a box: the same JSON as
   * `GET /plugins/signalk-tidal-currents/coverage?bbox=west,south,east,north[&quantity=]`. `west > east` is a box
   * crossing +-180. Metadata only, nothing is sampled. Rejects with `CurrentsApiError` 400 (bad box or quantity)
   * or 503 (plugin stopped, or no data loaded). Optional: absent on plugin versions without S-100 output.
   */
  getCoverage?(
    bbox: { west: number; south: number; east: number; north: number },
    opts?: { quantity?: 'current' | 'waterLevel' },
  ): Promise<CoverageDto>;
  /**
   * Declared for the contract, NOT implemented yet: `getS111` / `getS104` (the file bytes plus `etag`, `source` and
   * `dataCodingFormat`) land with subproject 6 (`/s111`) and 8c (`/s104`), `onChange` (listener for data, priority
   * and stack changes, returns an unsubscribe function) with subproject 7. Consumers must feature-detect them.
   */
  getS111?(...args: unknown[]): Promise<unknown>;
  getS104?(...args: unknown[]): Promise<unknown>;
  onChange?(listener: (event: unknown) => void): () => void;
}

/** Rejection reason of a handle method: the HTTP status and JSON body the matching route would send. */
export class CurrentsApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    const msg =
      body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `HTTP ${status}`;
    super(msg);
    this.name = 'CurrentsApiError';
  }
}

/** Runs a route handler against a capturing response; resolves with the 2xx body, rejects with CurrentsApiError otherwise. Exported for tests. */
export function invoke(
  handler: (state: ApiState, req: Req, res: Res) => void | Promise<void>,
  state: ApiState,
  params: Record<string, string>,
  query: Record<string, unknown>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let status = 200;
    let answered = false;
    const res: Res = {
      status(code) {
        status = code;
        return res;
      },
      json(body) {
        answered = true;
        // Through JSON, like the HTTP response: undefined-valued keys vanish,
        // NaN becomes null, and the caller never holds references into the
        // plugin's own state.
        const wire: unknown = body === undefined ? undefined : JSON.parse(JSON.stringify(body));
        if (status >= 400) reject(new CurrentsApiError(status, wire));
        else resolve(wire);
      },
    };
    let returned: void | Promise<void>;
    try {
      returned = handler(state, { params, query }, res);
    } catch (e) {
      reject(e);
      return;
    }
    // An async handler (the lazy S-100 routes) answers when its promise settles; a sync one has answered by now.
    // One that finished without a response must fail loudly here rather than leave the caller awaiting forever.
    const unanswered = () => {
      if (!answered) reject(new CurrentsApiError(500, { error: 'handler returned without a response' }));
    };
    if (returned && typeof (returned as Promise<void>).then === 'function') (returned as Promise<void>).then(unanswered, reject);
    else unanswered();
  });
}

/** Only the keys that were given — an absent key must reach the handler as absent, exactly like an omitted query parameter. */
function definedOnly(q: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined));
}

/**
 * Builds the handle. `isRunning` gates every call: while it returns false
 * (before start(), after stop()) the methods reject with status 503.
 */
export function createCurrentsApi(state: ApiState, isRunning: () => boolean): CurrentsApiV1 {
  const notRunning = () => Promise.reject(new CurrentsApiError(503, { error: `${CURRENTS_API_PROVIDER_ID} is not running` }));
  return Object.freeze({
    version: CURRENTS_API_VERSION,
    providerId: CURRENTS_API_PROVIDER_ID,
    findStations(latitude: number, longitude: number, limit?: number) {
      if (!isRunning()) return notRunning();
      return invoke(handleStations, state, {}, definedOnly({ latitude, longitude, limit })) as Promise<CurrentStationDto[]>;
    },
    getTimeline(stationId: string, startIso: string, endIso: string, stepMinutes?: number) {
      if (!isRunning()) return notRunning();
      return invoke(
        handleStationTimeline,
        state,
        { id: String(stationId) },
        definedOnly({ start: startIso, end: endIso, step: stepMinutes }),
      ) as Promise<CurrentTimelineDto>;
    },
    getCoverage(bbox: { west: number; south: number; east: number; north: number }, opts?: { quantity?: 'current' | 'waterLevel' }) {
      if (!isRunning()) return notRunning();
      const b = bbox ?? ({} as Partial<typeof bbox>);
      return invoke(
        (st, req, res) => handleCoverage(st, req, res, isRunning),
        state,
        {},
        definedOnly({ bbox: `${b.west},${b.south},${b.east},${b.north}`, quantity: opts?.quantity }),
      ) as Promise<CoverageDto>;
    },
  });
}
