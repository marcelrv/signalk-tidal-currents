// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The in-process `tidalCurrentsS100.s104Levels(points, start, end, opts?)` (issue #35, docs/s100-design.md "s104Levels"):
 * water levels at a handful of points as plain JSON, for a consumer that wants a tide curve and not an S-104 file. It
 * reads the loaded water-level data (ONE snapshot, `holder.get()`), writes no file and uses no writer, pool or generation
 * queue; the answer is computed in time slices (`S100_DEFAULT_YIELD_MS`, then `setImmediate`).
 *
 * The rules are the ones `/s104` uses, called, not copied: the datum groups and their order (`WaterLevelData.groups`, only
 * eligible series), the ownership inside a group (`levelClaimedByHigher`: a higher series that has a value at the node and
 * time shadows the lower one), the time slots of a series (`levelWindowSlots`) and the node coordinates of its grid. A point
 * is answered by ONE source (never stitched) of ONE datum group (never mixed). Nothing here builds a whole-grid cache: the
 * (up to) four corners of a point's cell are read directly.
 */

import * as crypto from 'node:crypto';

import type { ApiState } from './api.js';
import { normalizeLon } from './bbox.js';
import { CURRENTS_API_PROVIDER_ID, CurrentsApiError } from './currentsApi.js';
import type { S104LevelsOptions, S104LevelsPoint, S104LevelsResult, S104LevelsSource } from './currentsS100Api.js';
import { type Grib2Grid, locateGridCell } from './grib2.js';
import { type LevelSeries, type LevelSlot, type WaterLevelData, type WaterLevelGroup, slotValue } from './gribwaterlevel.js';
import { levelDataAt } from './harmonicLevel.js';
import { isoUtc, waterLevelRunOf, waterLevelSeriesMtime, waterLevelSourceEtag } from './s100Coverage.js';
import { MAX_EPOCH_MS, S100_DEFAULT_YIELD_MS, abortError } from './s100Sample.js';
import { levelClaimedByHigher, levelWindowSlots } from './s100SampleLevel.js';
import { S100_DEFAULT_STEP_MS } from './s100SampleStations.js';
import { BAD_STEP, parseLevelStep } from './s100S104.js';
import { parseTime, s111Versions } from './s100S111.js';
import { S104_PRECISION } from './s100Types.js';
import { WATER_LEVEL_DATUMS } from './waterLevelDatum.js';

/** Bump only when the answer logic changes (what is returned for the same data). Part of every ETag. */
export const S104_LEVELS_SCHEMA = 2;
/** Most points of one call. */
export const S104_LEVELS_MAX_POINTS = 400;
/** Most distinct times of one answer (the union over the points). */
export const S104_LEVELS_MAX_TIMES = 1000;

/** The S-100 vertical datum codes the plugin can serve (the non-null codes of `WATER_LEVEL_DATUMS`). */
export const S104_LEVELS_DATUM_CODES: readonly number[] = [
  ...new Set(Object.values(WATER_LEVEL_DATUMS).filter((c): c is number => c !== null)),
].sort((a, b) => a - b);

/** Decimals of a rounded height, from the writer's precision (0.01 -> 2). */
const DECIMALS = Math.max(0, Math.ceil(-Math.log10(S104_PRECISION) - 1e-9));

/** A height as the S-104 file holds it (`steps * precision`, steps rounded as the writer does), as the clean decimal. */
const roundHeight = (v: number): number => Number((Math.round(v / S104_PRECISION) * S104_PRECISION).toFixed(DECIMALS));

const bad = (error: string, extra: Record<string, unknown> = {}): CurrentsApiError => new CurrentsApiError(400, { error, ...extra });
/** The 503 body of every S-100 route. Not imported from s100Generation.ts: that module pulls in the writer, the queue and the pool. */
const notRunningBody = (): Record<string, unknown> => ({ error: `${CURRENTS_API_PROVIDER_ID} is not running` });
const sha = (s: string): string => crypto.createHash('sha1').update(s).digest('hex');

interface Request {
  points: [number, number][];
  start: number;
  end: number;
  verticalDatum?: number;
  /** Time step of the astronomical sources. */
  stepMs: number;
}

function validate(points: unknown, startRaw: unknown, endRaw: unknown, opts: S104LevelsOptions): Request {
  if (!Array.isArray(points) || points.length === 0)
    throw bad('points must be a non-empty array of [lon, lat]', { limit: S104_LEVELS_MAX_POINTS });
  if (points.length > S104_LEVELS_MAX_POINTS)
    throw bad(`at most ${S104_LEVELS_MAX_POINTS} points per call (got ${points.length})`, { limit: S104_LEVELS_MAX_POINTS });
  const pts: [number, number][] = [];
  for (let i = 0; i < points.length; i++) {
    const p: unknown = points[i];
    if (
      !Array.isArray(p) ||
      p.length !== 2 ||
      typeof p[0] !== 'number' ||
      typeof p[1] !== 'number' ||
      !Number.isFinite(p[0]) ||
      !Number.isFinite(p[1])
    )
      throw bad(`points[${i}] must be [lon, lat], two finite numbers`);
    if (p[0] < -180 || p[0] > 180) throw bad(`points[${i}]: lon must be within -180..180`);
    if (p[1] < -90 || p[1] > 90) throw bad(`points[${i}]: lat must be within -90..90`);
    pts.push([p[0], p[1]]);
  }
  const time = (raw: unknown, name: string): number => {
    if (typeof raw !== 'string') throw bad(`${name} is required: an ISO 8601 date-time with a time zone, such as 2026-01-01T00:00:00Z`);
    const t = parseTime(raw, name);
    if (typeof t === 'object') throw bad(t.error);
    return t;
  };
  const start = time(startRaw, 'start');
  const end = time(endRaw, 'end');
  if (Math.abs(end) > MAX_EPOCH_MS || Math.abs(start) > MAX_EPOCH_MS) throw bad('start and end must be representable times');
  if (end < start) throw bad('end must not be before start');
  let verticalDatum: number | undefined;
  if (opts.verticalDatum !== undefined) {
    const v = opts.verticalDatum;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
      throw bad('verticalDatum must be a non-negative integer (an S-100 vertical datum code)');
    if (!S104_LEVELS_DATUM_CODES.includes(v)) throw bad(`verticalDatum ${v} is not served (codes: ${S104_LEVELS_DATUM_CODES.join(', ')})`);
    verticalDatum = v;
  }
  const stepMs = opts.step === undefined ? S100_DEFAULT_STEP_MS : typeof opts.step === 'string' ? parseLevelStep(opts.step) : null;
  if (stepMs === null) throw bad(BAD_STEP);
  return { points: pts, start, end, stepMs, ...(verticalDatum !== undefined ? { verticalDatum } : {}) };
}

// ── The node of a point ──

interface Node {
  k: number;
  lat: number;
  lon: number;
}

/**
 * A grid stored 0..360 inclusive holds the wrap meridian twice; `columnRuns` (so the file) keeps the first column. Returns the
 * number of distinct columns (columns at or past it repeat earlier ones), or null when the grid has no such duplicate.
 */
function wrapPeriod(g: Grib2Grid): number | null {
  const period = Math.round(360 / Math.abs(g.di));
  return period < g.ni && Math.abs(period * g.di - 360) < 1e-6 ? period : null;
}

/**
 * The grid node that answers a point: the NEAREST of the (up to four) corners of its cell whose own stored value is not NaN
 * in at least one of the slots of `slotIdx` (equirectangular distance, ties -> the lower grid index). Null when the series
 * does not cover the point or no corner has a value.
 */
function nearestValuedNode(series: LevelSeries, lat: number, lon: number, slotIdx: readonly number[]): Node | null {
  const g = series.grid;
  const cell = locateGridCell(g, lat, lon);
  if (!cell) return null;
  const period = wrapPeriod(g);
  const ks = new Map<number, [number, number]>();
  for (const j of [cell.j0, cell.j1])
    for (const i0 of [cell.i0, cell.i1]) {
      const i = period !== null ? i0 % period : i0;
      ks.set(j * g.ni + i, [i, j]);
    }
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let best: Node | null = null;
  let bestD = Infinity;
  for (const k of [...ks.keys()].sort((a, b) => a - b)) {
    if (series.harmonic ? Number.isNaN(series.valuedMask![k]) : !slotIdx.some((si) => !Number.isNaN(series.slots[si].values[k]))) continue;
    const [i, j] = ks.get(k)!;
    const nodeLat = g.lat0 + j * g.dj;
    const nodeLon = g.lon0 + i * g.di;
    const dLon = ((((lon - nodeLon) % 360) + 540) % 360) - 180;
    const d = Math.hypot(lat - nodeLat, dLon * cosLat);
    if (d < bestD - 1e-12) {
      bestD = d;
      best = { k, lat: nodeLat, lon: normalizeLon(nodeLon) };
    }
  }
  return best;
}

// ── One group ──

interface Served {
  series: LevelSeries;
  node: Node;
  times: number[];
  heights: (number | null)[];
  /** The slot of each time (same order). */
  slots: LevelSlot[];
}

/** What the answer needs from a run: how a point is served, and a way to take a time slice. */
interface Env {
  data: WaterLevelData;
  start: number;
  end: number;
  turn(): Promise<void>;
  /** Slot indexes of a series for the window (cached per run). */
  slots(series: LevelSeries): number[];
  /** Does the series CONTRIBUTE as `/s104` sees it (a window slot and a valued node in it)? Only such series shadow lower ones. Cached per run. */
  contributes(series: LevelSeries): Promise<boolean>;
}

/**
 * Answers every point from one group. `null` entries are points the group does not serve. Returns `over` as soon as the
 * distinct times of the answer exceed the cap (the answer is a 413 then, never cut).
 */
async function answerGroup(
  group: WaterLevelGroup,
  pts: readonly [number, number][],
  env: Env,
): Promise<{ served: (Served | null)[]; over: boolean }> {
  const seen = new Set<number>();
  const served: (Served | null)[] = [];
  for (const [lon, lat] of pts) {
    let hit: Served | null = null;
    for (let s = 0; s < group.series.length && !hit; s++) {
      const series = group.series[s];
      await env.turn();
      const slotIdx = env.slots(series);
      if (slotIdx.length === 0) continue;
      const node = nearestValuedNode(series, lat, lon, slotIdx);
      if (!node) continue;
      const higher: LevelSeries[] = [];
      for (const h of group.series.slice(0, s)) if (await env.contributes(h)) higher.push(h);
      const times: number[] = [];
      const heights: (number | null)[] = [];
      const slots: LevelSlot[] = [];
      let any = false;
      for (const si of slotIdx) {
        await env.turn();
        const slot = series.slots[si];
        const v = slotValue(slot, node.k);
        let h: number | null = null;
        if (!Number.isNaN(v) && !(higher.length > 0 && levelClaimedByHigher(higher, series, node.lat, node.lon, slot.time))) {
          h = roundHeight(v);
          any = true;
        }
        times.push(slot.time);
        heights.push(h);
        slots.push(slot);
      }
      // The slots stop at a limit before the window does and a forecast owns them all: too many times, not no data. (What
      // another tide owns, it owns at any time: no data.)
      const cutOff = series.windowSteps !== undefined && slotIdx.length === series.slots.length;
      const tides = higher.filter((h) => h.harmonic);
      if (!any && cutOff && !levelClaimedByHigher(tides, series, node.lat, node.lon, env.start)) return { served, over: true };
      if (any) hit = { series, node, times, heights, slots };
    }
    if (hit) {
      for (const t of hit.times) seen.add(t);
      if (seen.size > S104_LEVELS_MAX_TIMES) return { served, over: true };
    }
    served.push(hit);
  }
  return { served, over: false };
}

interface Solution {
  group: WaterLevelGroup | null;
  /** Series of every group that was examined, in order (the chosen one last). */
  examined: LevelSeries[];
  served: (Served | null)[];
  over: boolean;
}

/** The ONE datum group that answers: with `verticalDatum` that group, else the first group in which a point gets a source. */
async function solve(req: Request, end: number, data: WaterLevelData | null, turn: () => Promise<void>): Promise<Solution> {
  const none = (examined: LevelSeries[]): Solution => ({ group: null, examined, served: req.points.map(() => null), over: false });
  if (!data) return none([]);
  const cache = new Map<LevelSeries, number[]>();
  const contrib = new Map<LevelSeries, boolean>();
  const env: Env = {
    data,
    start: req.start,
    end,
    turn,
    slots: (s) => {
      let v = cache.get(s);
      if (!v) cache.set(s, (v = levelWindowSlots(s, req.start, end)));
      return v;
    },
    contributes: async (s) => {
      let p = contrib.get(s);
      if (p === undefined) {
        const idx = env.slots(s);
        let any = s.harmonic !== undefined && idx.length > 0; // it has a node, valued at any time
        scan: for (const si of any ? [] : idx) {
          const v = s.slots[si].values;
          const dup = wrapPeriod(s.grid);
          for (let k = 0; k < v.length; k++) {
            if (dup !== null && k % s.grid.ni >= dup) continue; // the duplicate wrap column(s): not in the file
            if (!Number.isNaN(v[k])) {
              any = true;
              break scan;
            }
            if ((k & 0xffff) === 0xffff) await turn();
          }
        }
        contrib.set(s, (p = any));
      }
      return p;
    },
  };
  const examined: LevelSeries[] = [];
  for (const group of data.groups) {
    if (req.verticalDatum !== undefined && group.verticalDatum !== req.verticalDatum) continue;
    examined.push(...group.series);
    const r = await answerGroup(group, req.points, env);
    if (r.over || r.served.some((x) => x !== null)) return { group, examined, served: r.served, over: r.over };
  }
  return none(examined);
}

// ── The call ──

/** Test hooks: the clock slice (ms) between event-loop turns. */
export interface S104LevelsTuning {
  yieldMs?: number;
}

/**
 * Answers one `s104Levels` call. Rejects with a `CurrentsApiError` (400 / 413 / 503) or an `AbortError` (an aborted
 * `opts.signal`). The water-level holder is captured at entry: a stop, or a stop and restart, during the call is a 503.
 */
export async function runS104Levels(
  state: ApiState,
  points: unknown,
  startRaw: unknown,
  endRaw: unknown,
  opts: S104LevelsOptions = {},
  isRunning?: () => boolean,
  tuning: S104LevelsTuning = {},
): Promise<S104LevelsResult> {
  const holder = state.waterLevel;
  const stopped = (): boolean => (isRunning !== undefined && !isRunning()) || state.waterLevel !== holder;
  const check = (): void => {
    if (opts.signal?.aborted) throw abortError();
    if (stopped()) throw new CurrentsApiError(503, notRunningBody());
  };
  check();
  const req = validate(points, startRaw, endRaw, opts);

  let data: WaterLevelData | null;
  try {
    data = (await holder?.get()) ?? null;
    if (data) data = levelDataAt(data, req.start, req.end, req.stepMs);
  } catch (e) {
    check(); // aborted or stopped meanwhile: that answer, not the load error
    throw e;
  }
  check();

  const yieldMs = tuning.yieldMs ?? S100_DEFAULT_YIELD_MS;
  let last = performance.now();
  const turn = async (): Promise<void> => {
    if (performance.now() - last < yieldMs) return;
    await new Promise<void>((r) => setImmediate(r));
    last = performance.now();
    check();
  };

  const sol = await solve(req, req.end, data, turn);
  check();
  if (sol.over) throw await tooManyTimes(req, data, turn, check);

  // Sources used, once each, in group order.
  const used = new Set(sol.served.map((s) => s?.series).filter((s): s is LevelSeries => s !== undefined));
  const ordered = sol.group ? sol.group.series.filter((s) => used.has(s)) : [];
  const ids = data?.seriesIds;
  // The slots whose height the answer gives, per source: their oldest run is the source's `issued`.
  const answered = new Map<LevelSeries, LevelSlot[]>();
  for (const s of sol.served) {
    if (!s) continue;
    let list = answered.get(s.series);
    if (!list) answered.set(s.series, (list = []));
    for (let i = 0; i < s.slots.length; i++) if (s.heights[i] !== null) list.push(s.slots[i]);
  }
  const sources: S104LevelsSource[] = ordered.map((s) => {
    const d = s.datum;
    const run = waterLevelRunOf(answered.get(s) ?? []);
    return {
      id: ids!.get(s)!,
      dataDynamicity: s.harmonic ? 2 : 5,
      s100VerticalDatum: d.s100VerticalDatum!,
      servedDatum: d.servedDatum,
      ...(d.via ? { via: { toDatum: d.via.toDatum, grid: d.via.grid } } : {}),
      datumValidated: d.datumValidated === true,
      etag: waterLevelSourceEtag(data!, s) ?? '',
      ...(run !== null ? { issued: isoUtc(run) } : {}),
    };
  });
  let issuedMs: number | null = null;
  for (const s of ordered) {
    const m = waterLevelSeriesMtime(data!, s);
    if (m !== null && (issuedMs === null || m > issuedMs)) issuedMs = m;
  }

  // The points of one source share its times: format each once, not 400 x 1000 times in one go.
  const isoOf = new Map<number, string>();
  const timeText = (t: number): string => {
    let s = isoOf.get(t);
    if (s === undefined) isoOf.set(t, (s = isoUtc(t)));
    return s;
  };
  const out: S104LevelsPoint[] = sol.served.map((s, i) => {
    const at: [number, number] = [req.points[i][0], req.points[i][1]];
    if (!s) return { at, source: null, times: [], heights: [] };
    return { at, node: [s.node.lon, s.node.lat], source: ids!.get(s.series)!, times: s.times.map(timeText), heights: s.heights };
  });

  const etag = `s104l-${sha(
    JSON.stringify([
      S104_LEVELS_SCHEMA,
      s111Versions().plugin,
      S104_PRECISION,
      data ? data.groups.map((g) => g.verticalDatum) : [],
      sol.group?.verticalDatum ?? null,
      sol.examined.map((s) => [data!.seriesIds.get(s), waterLevelSourceEtag(data!, s)]),
      req.points,
      req.start,
      req.end,
      req.verticalDatum ?? null,
      sol.examined.some((s) => s.harmonic) ? req.stepMs : null,
    ]),
  ).slice(0, 20)}`;
  return { etag, issued: issuedMs === null ? null : isoUtc(issuedMs), sources, points: out };
}

/**
 * The 413 for an answer over the time cap, with a VERIFIED `suggestion.end`: the latest slot time that, recomputed as a
 * whole request (group choice included), gives at most the cap and is not before `start`. No such end: no suggestion.
 */
async function tooManyTimes(
  req: Request,
  data: WaterLevelData | null,
  turn: () => Promise<void>,
  check: () => void,
): Promise<CurrentsApiError> {
  const body: Record<string, unknown> = {
    error: `the answer would hold more than ${S104_LEVELS_MAX_TIMES} distinct times: shorten the window`,
    limit: S104_LEVELS_MAX_TIMES,
  };
  const cand = new Set<number>();
  for (const g of data?.groups ?? [])
    for (const s of g.series) for (const slot of s.slots) if (slot.time >= req.start && slot.time < req.end) cand.add(slot.time);
  const times = [...cand].sort((a, b) => a - b);
  let lo = 0;
  let hi = times.length - 1;
  let best: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = await solve(req, times[mid], data, turn);
    check();
    if (!r.over) {
      best = times[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best !== null) body.suggestion = { end: isoUtc(best) };
  return new CurrentsApiError(413, body);
}
