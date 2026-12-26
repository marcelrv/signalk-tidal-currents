// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s104` request handling, the pure parts (subproject 8c of docs/s100-design.md): the query parser, which datum
 * group and series answer a request, the weak ETag and the file name. No route, no queue, no writer call and no sampling
 * lives here; the sampler is `s100SampleLevel.ts`, the route `s100S104Route.ts`.
 *
 * Loaded lazily with the other S-100 code. Everything is computed from the loaded water-level data
 * (`WaterLevelData`): the ETag hashes its load signatures (via the `/coverage` source ETag), never the live disk.
 */

import * as crypto from 'node:crypto';

import { BboxWrap, parseBboxWrap } from './bbox.js';
import type { LevelSeries, WaterLevelData } from './gribwaterlevel.js';
import { seriesNodesInBox, waterLevelSeriesMtime, waterLevelSourceEtag } from './s100Coverage.js';
import { levelHasValueInBoxWindow } from './s100SampleLevel.js';
import { MAX_EPOCH_MS, S100_DEFAULT_BUDGET, S100_MAX_STEPS } from './s100Sample.js';
import { S100_DEFAULT_STEP_MS } from './s100SampleStations.js';
import { S111QueryError, S111_DEFAULT_WINDOW_MS, parseIsoDurationMs, parseTime, s111Versions, sourceSlug } from './s100S111.js';
import { S100_PRODUCER_CODE, S104_PRECISION, s100NameSlug } from './s100Types.js';

/** Bump only when the file layout logic changes (what is written for the same samples). Part of every ETag. */
export const S104_SCHEMA = 1;

const HOUR_MS = 3_600_000;

/** A validated `/s104` request. */
export interface S104Request {
  box: BboxWrap;
  /** Epoch ms. */
  start: number;
  end: number;
  /** The caller omitted the parameter: the window then follows the clock (the hour, +96 h). */
  startDefaulted: boolean;
  endDefaulted: boolean;
  /** `'merged'` or a water-level source id as `/coverage` lists it. */
  source: string;
  /** S-100 vertical datum code that picks the datum group; absent = the highest-priority group that has a value. */
  verticalDatum?: number;
  /** Node stride (1 = every node). */
  res: number;
  /** Time step of the astronomical sources (forecasts have their own times). */
  stepMs: number;
  /** The caller omitted `step`. */
  stepDefaulted: boolean;
}

const bad = (error: string): S111QueryError => ({ status: 400, error });

const MAX_STEP_MS = 24 * HOUR_MS;
export const BAD_STEP = 'step must be an ISO 8601 duration of whole seconds, at most a day, such as PT30M or PT1H';
/** The `step` of `/s104` and `s104Levels` in ms; null when it is not allowed ({@link BAD_STEP}). */
export function parseLevelStep(raw: string): number | null {
  const ms = parseIsoDurationMs(raw);
  return ms !== null && ms <= MAX_STEP_MS ? ms : null;
}

/**
 * Parses and normalises the `/s104` query. `nowMs` only matters for an omitted `start` (the current UTC hour).
 * A repeated parameter is a 400; unknown parameters are ignored. `depth` belongs to `/s111`.
 */
export function parseS104Query(query: Record<string, unknown>, nowMs: number): S104Request | S111QueryError {
  // A server fault (the caller's clock), not a bad request: the endpoint answers it with a 500.
  if (!Number.isFinite(nowMs)) throw new RangeError('parseS104Query: nowMs must be a finite time');
  const get = (name: string): string | undefined | S111QueryError => {
    const v = query[name];
    if (v === undefined) return undefined;
    if (Array.isArray(v)) return bad(`${name} must be given once`);
    if (typeof v !== 'string') return bad(`${name} must be a string`);
    return v;
  };
  const raw: Record<string, string | undefined> = {};
  for (const name of ['bbox', 'start', 'end', 'step', 'depth', 'res', 'source', 'layout', 'verticalDatum']) {
    const v = get(name);
    if (typeof v === 'object') return v;
    raw[name] = v;
  }
  if (raw.bbox === undefined) return bad('bbox is required: "west,south,east,north"');
  const box = parseBboxWrap(raw.bbox);
  if ('error' in box) return bad(box.error);

  if (raw.depth !== undefined) return bad('depth is not allowed on /s104 (it belongs to /s111)');
  if (raw.layout !== undefined && raw.layout !== 'grid')
    return bad(raw.layout === 'stations' ? 'layout=stations is not available for water level (grid only)' : 'layout must be "grid"');

  const source = raw.source ?? 'merged';
  if (source === '') return bad('source must not be empty');

  let verticalDatum: number | undefined;
  if (raw.verticalDatum !== undefined) {
    if (!/^\d+$/.test(raw.verticalDatum) || !Number.isSafeInteger(Number(raw.verticalDatum)))
      return bad('verticalDatum must be a non-negative integer (an S-100 vertical datum code, such as 23 for LAT)');
    verticalDatum = Number(raw.verticalDatum);
  }

  let start: number;
  const startDefaulted = raw.start === undefined;
  if (raw.start === undefined) start = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  else {
    const t = parseTime(raw.start, 'start');
    if (typeof t === 'object') return t;
    start = t;
  }
  let end: number;
  const endDefaulted = raw.end === undefined;
  if (raw.end === undefined) end = start + S111_DEFAULT_WINDOW_MS;
  else {
    const t = parseTime(raw.end, 'end');
    if (typeof t === 'object') return t;
    end = t;
  }
  if (Math.abs(end) > MAX_EPOCH_MS) return bad('end must be a representable time');
  if (end < start) return bad('end must not be before start');

  let res = 1;
  if (raw.res !== undefined) {
    if (!/^\d+$/.test(raw.res) || !Number.isSafeInteger(Number(raw.res)) || Number(raw.res) < 1) return bad('res must be an integer >= 1');
    res = Number(raw.res);
  }
  const stepDefaulted = raw.step === undefined;
  const stepMs = raw.step === undefined ? S100_DEFAULT_STEP_MS : parseLevelStep(raw.step);
  if (stepMs === null) return bad(BAD_STEP);
  return {
    box,
    start,
    end,
    startDefaulted,
    endDefaulted,
    source,
    ...(verticalDatum !== undefined ? { verticalDatum } : {}),
    res,
    stepMs,
    stepDefaulted,
  };
}

// ── Contributors ──

/** Which datum group and series answer a request: ONE function for the ETag, the file name, the 304 / HEAD shortcut and the job. */
export interface S104Contributing {
  /** S-100 vertical datum code of the chosen group (the file's root attribute). */
  verticalDatum: number;
  /** Catalog name of the served datum (`lat`, `bscd2000`, `mllw`, `lwd`, `msl`). */
  servedDatum: string;
  /**
   * The series to sample, in group order: exactly the CONTRIBUTING ones (`levelHasValueInBoxWindow`: a valued own node in the
   * box and window, the same predicate that picked the group). Only they shadow lower ones, so the first is never shadowed and
   * the group yields values unless the request is over budget (the budget shortcut counts an
   * over-budget series as contributing without scanning; such a request answers 413). Explicit source: that series alone.
   */
  series: LevelSeries[];
  /**
   * Every series whose data decided the answer, in scan order: the whole chosen group plus the series of the groups ranked
   * before it (all had no value). Any of them can flip to contributing when its file changes, so the ETag hashes them all.
   */
  examined: LevelSeries[];
  /** Ids of the group's series in order (merged), or the one source id: what the ETag hashes as the order. */
  order: string[];
  /** Higher (contributing) series shadow lower ones where they have a value (merged); an explicit source answers on its own. */
  owned: boolean;
}

export interface S104ContributingError {
  status: 400 | 404;
  error: string;
}

/**
 * The datum group and series that answer a request (sync, no sampling beyond early-exit value probes; no disk access):
 * - merged: the highest-priority group (`waterLevelGroups` order: lat, bscd2000, mllw, lwd, msl, ...) with at least one value in the box
 *   AND the window (the planned nodes of the slots inside it plus both bracketing ones); with `verticalDatum`, that group
 *   alone. Datums are never mixed in one file. Inside the group, the series with such a value CONTRIBUTE; only they shadow
 *   lower ones (a series without a value in the box never blanks anything), so the answer is never empty after this check.
 *   Over budget `has()` is true (the request is a 413 anyway, `/s111`'s order); the job re-plans with the same request, and a
 *   resolution suggestion the client retries is a new request with its own contribution set, so an over-budget guess cannot
 *   reach a 200.
 * - explicit source: the series with that id (400 when unknown, a current source (`isCurrentSource`), not eligible, or served
 *   as another datum than `verticalDatum`, or a forecast when the request has a `step`; 404 without a value in the box and window).
 * A 404 for merged says so when water level without a served datum has values in the box (the series is not eligible).
 */
export function s104Contributing(
  data: WaterLevelData,
  req: S104Request,
  isCurrentSource?: (id: string) => boolean,
): S104Contributing | S104ContributingError {
  const idOf = (s: LevelSeries): string => data.seriesIds.get(s)!;
  const has = (s: LevelSeries): boolean => levelHasValueInBoxWindow(s, req.box, req.res, req.start, req.end);

  if (req.source !== 'merged') {
    let series: LevelSeries | undefined;
    for (const [s, id] of data.seriesIds) if (id === req.source) series = s;
    if (!series) {
      if (isCurrentSource?.(req.source)) return { status: 400, error: `source '${req.source}' is a current source: use /s111` };
      return { status: 400, error: `unknown source '${req.source}' (not a water-level source: see /coverage)` };
    }
    const d = series.datum;
    if (!d.eligible || d.s100VerticalDatum === null)
      return { status: 400, error: d.reason ?? `source '${req.source}' is not eligible for S-104 (see /coverage)` };
    if (req.verticalDatum !== undefined && req.verticalDatum !== d.s100VerticalDatum)
      return {
        status: 400,
        error: `source '${req.source}' is served as vertical datum ${d.s100VerticalDatum} (${d.servedDatum}), not ${req.verticalDatum}`,
      };
    if (!series.harmonic && !req.stepDefaulted)
      return { status: 400, error: `step is not allowed with source '${req.source}': a forecast has its own times` };
    if (!has(series)) return { status: 404, error: `source '${req.source}' has no water level in the requested box and window` };
    return {
      verticalDatum: d.s100VerticalDatum,
      servedDatum: d.servedDatum,
      series: [series],
      examined: [series],
      order: [req.source],
      owned: false,
    };
  }

  const examined: LevelSeries[] = [];
  for (const group of data.groups) {
    if (req.verticalDatum !== undefined && group.verticalDatum !== req.verticalDatum) continue;
    examined.push(...group.series);
    const contributing = group.series.filter(has);
    if (contributing.length === 0) continue;
    return {
      verticalDatum: group.verticalDatum,
      servedDatum: group.series[0].datum.servedDatum,
      series: contributing,
      examined: [...examined],
      order: group.series.map(idOf),
      owned: true,
    };
  }
  const where = req.verticalDatum === undefined ? '' : ` with vertical datum ${req.verticalDatum}`;
  // Water level that exists in the box (any window/stride: /coverage lists box-only) but has no served datum is never served.
  const hidden = data.series.some((s) => !s.datum.eligible && seriesNodesInBox(s, req.box) > 0);
  return {
    status: 404,
    error:
      `no eligible water level${where} in the requested box and window` +
      (hidden ? '; water level without a served vertical datum is present in the box (see /coverage for its notEligibleReason)' : ''),
  };
}

// ── ETag ──

const sha = (s: string): string => crypto.createHash('sha1').update(s).digest('hex');

const boxNumbers = (b: BboxWrap): number[] => [b.west, b.south, b.east, b.north];

/**
 * Weak ETag of the file for this request: `W/"s104-<hex>"` (HDF5 object headers carry one-second timestamps, so equal data
 * is not byte-identical). Sync and cheap (nothing sampled, no disk access): the schema, plugin and `@dirkwa/s-100`
 * versions, precision, budget and step cap, the chosen group, the order of the groups and of its series, the normalised
 * request and the `/coverage` ETag of every EXAMINED series (`c.examined`: the chosen group and the groups ranked before it).
 * Why all of them and not only the contributors: whether a series contributes depends on its data, so a changed file of a
 * non-contributing series can turn it into a contributor (or a group before the chosen one into the answer); hashing every
 * series that took part in the decision is the simplest rule that never serves a stale 304. The contributing ids are hashed
 * as well. Call it again right before sampling
 * to detect a change during the wait.
 */
export function s104Etag(data: WaterLevelData, req: S104Request, c: S104Contributing): string {
  const v = s111Versions();
  const h = sha(
    JSON.stringify([
      S104_SCHEMA,
      v.plugin,
      v.s100,
      S104_PRECISION,
      S100_DEFAULT_BUDGET,
      S100_MAX_STEPS,
      c.verticalDatum,
      data.groups.map((g) => g.verticalDatum),
      c.order,
      c.owned,
      c.series.map((s) => data.seriesIds.get(s)),
      c.examined.map((s) => [data.seriesIds.get(s), waterLevelSourceEtag(data, s)]),
      [boxNumbers(req.box), req.start, req.end, req.res, req.source, req.verticalDatum ?? null],
      c.examined.some((s) => s.harmonic) ? req.stepMs : null,
    ]),
  );
  return `W/"s104-${h.slice(0, 20)}"`;
}

/** The data's issue time (epoch ms): the newest loaded file mtime among the contributing series, else `fallbackMs` (the request start). */
export function s104Issued(data: WaterLevelData, c: S104Contributing, fallbackMs: number): number {
  let max = -Infinity;
  for (const s of c.series) {
    const m = waterLevelSeriesMtime(data, s);
    if (m !== null && m > max) max = m;
  }
  return Number.isFinite(max) ? max : fallbackMs;
}

// ── File name ──

const datumSlug = (d: string): string => s100NameSlug(d) || 'DATUM';

/**
 * `104TCSK_GRID_<DATUM>_<SOURCE>_<HASH8>.h5` (S-100 dataset naming: product number, producer code, then upper case
 * `A-Z 0-9 _`). Built from the request and the served datum of the chosen group
 * only (nothing sampled), so a 304 and a 200 carry the same name. A window the caller did not give stays out of the hash:
 * the name is stable from hour to hour, and a client's next download replaces the file.
 */
export function s104FileName(req: S104Request, servedDatum: string): string {
  const hash = sha(
    JSON.stringify([
      boxNumbers(req.box),
      req.source,
      req.verticalDatum ?? null,
      req.res,
      req.startDefaulted ? null : req.start,
      req.endDefaulted ? null : req.end,
      ...(req.stepDefaulted ? [] : [req.stepMs]),
    ]),
  )
    .slice(0, 8)
    .toUpperCase();
  return `104${S100_PRODUCER_CODE}_GRID_${datumSlug(servedDatum)}_${s100NameSlug(sourceSlug(req.source))}_${hash}.h5`;
}
