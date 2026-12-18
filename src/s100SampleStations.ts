// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * S-111 sampling engine, station part (subproject 4b of docs/s100-design.md):
 * `layout: 'stations'` answers for UTCEF datasets (one instance per dataset)
 * and the legacy harmonic current stations that have a flood/ebb axis (one
 * instance, labelled with the stack's harmonic entry). Each station is written
 * at its own position. Same rules as `s100Sample.ts`: not imported by
 * `index.ts` / `api.ts`, no module-level cache, `resolveAt` never called.
 *
 * - Times: stations have no native steps, so regular steps `start, start +
 *   stepMs, ...` up to `end` inclusive (`stepMs` default 30 min, a whole number
 *   of seconds; `start` a whole second).
 * - Ownership per (station, time): written only where the station wins its OWN
 *   position at t (the resolver would answer with this very station there),
 *   from `ownWinFor` (one byte per station per range key, shared with `/grid`);
 *   the time-dependent ones (coastline GRIB cells) are decided per step with
 *   `claimAt`. Otherwise NaN (FILL). Legacy reference stations without an axis
 *   never win (`ownWinFor` skips them), so they are not instances.
 * - `source=<id>` (a UTCEF dataset or the harmonic entry): that dataset's
 *   stations are written everywhere they are in the box, higher-priority
 *   sources are not consulted.
 * - Cost: time-outer loop, each owned station predicted ONCE per step
 *   (`utcefSampleAt` / `currentSampleAt`, so astro.ts's per-time memo hits),
 *   nodes never go through `resolveAt`.
 * - Values equal `/vector` at the station's position and time: UTCEF speed
 *   magnitude in knots and direction TOWARD [0, 360); legacy stations speed
 *   MAGNITUDE (`/vector` keeps the sign) and the flood or ebb direction by the
 *   sign of the signed speed, exactly what `/grid?stations=1` reports.
 * - Longitudes are in [-180, 180]: a station on the antimeridian is written as
 *   180 (the eastern-hemisphere side, inside a box that ends at 180 or crosses),
 *   or -180 for a plain box that starts at -180 and stops short of 180, so it is
 *   never outside the box (and the file's root bounds do not widen to -180..180).
 *   A crossing box works per part.
 * - `ownWinFor` scans every station of the source once per range key without
 *   yielding (about 43 ms for 90k stations on the dev box, ~200 ms on a Pi);
 *   Pi follow-up, not changed here (resolve.ts stays as is).
 *
 * TODO(router-data#29): UTCEF datasets with `metadata.grid` become grid
 * instances (layout 'grid'); not handled here yet.
 */

import type { ApiState } from './api.js';
import { BboxWrap, createResolveCtxForBox, normalizeLon } from './bbox.js';
import { currentSampleAt, isVectorCapable } from './predict.js';
import { selectExplicitSource } from './s100Source.js';
import { OWN_TIME_DEPENDENT, OWN_WINS, ResolveCtx, claimAt, ownWinFor, stationReachKm } from './resolve.js';
import {
  S100BudgetError,
  S100NoDataError,
  S100RequestError,
  S100Suggestion,
  verifySuggestion,
  S100_DEFAULT_BUDGET,
  S100_DEFAULT_YIELD_MS,
  S100_MAX_STEPS,
  MAX_EPOCH_MS,
  abortError,
} from './s100Sample.js';
import { legacyHarmonicLabel, S100Dynamicity, S100Instance, S111Data, S111InstanceValues } from './s100Types.js';
import { UtcefCurrentStation, utcefSampleAt } from './utcef.js';
import type { IdxStation } from './harmonics.js';

/** Default step of a station answer. */
/** True when the instant's ISO string has a plain 4-digit year (years < 0 and > 9999 serialise as `-000001` / `+010000`, which `parseS111Query` rejects). */
const publicInstant = (ms: number): boolean => Number.isFinite(ms) && Math.abs(ms) < 8.64e15 && /^\d{4}-/.test(new Date(ms).toISOString());

export const S100_DEFAULT_STEP_MS = 30 * 60_000;
/** Stations between clock checks. */
const CHUNK_STATIONS = 2048;

export interface S100StationRequest {
  box: BboxWrap;
  /** Window, epoch ms, inclusive; `start` a whole second. */
  start: number;
  end: number;
  /** Step between times, ms: a positive whole number of seconds (default 30 min). */
  stepMs?: number;
  /** `'merged'` (default) or a UTCEF / harmonic dataset id (answers everywhere its stations are, ignoring higher-priority sources). */
  source?: 'merged' | string;
}

export interface S100StationCounters {
  /** Station predictions made (one per owned station per step). */
  predictions: number;
  /** `claimAt` calls (time-dependent stations only). */
  claims: number;
  /** Stations in the box over all instances, and steps. */
  stations: number;
  steps: number;
  /** stations x steps (the budget measure). */
  values: number;
}

export interface S100StationOptions {
  budget?: number;
  yieldMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  counters?: S100StationCounters;
  /** Source of the answer arrays: `alloc(n)` returns a NaN-filled `Float32Array` of length `n`, valid until the caller releases its lease (see `s100Pool.ts`). Default: a fresh array. Never called in probe mode. The returned S111Data step arrays are views into these arrays and become invalid when the lease is released. */
  alloc?: (n: number) => Float32Array;
  /** A prebuilt resolve context for the box, used instead of building one (see `S100SampleOptions.ctx`). */
  ctx?: ResolveCtx;
}

type Item = UtcefCurrentStation | IdxStation;
interface Group {
  datasetId: string;
  kind: 'utcef' | 'station';
  ranks: number[];
  items: readonly Item[];
}

/**
 * Longitude written for a station: [-180, 180) except on the antimeridian,
 * where it is 180 (the eastern-hemisphere side) unless the plain box starts at
 * -180 and stops short of 180 (then -180), as the grid sampler does.
 */
function stationLon(lon: number, box: BboxWrap): number {
  const n = normalizeLon(lon);
  if (n !== -180) return n;
  return !box.crosses && box.west === -180 && box.east < 180 ? -180 : 180;
}

/** Ranks (array positions) inside the box, ascending, deduplicated across the parts of a crossing box. */
export function ranksIn(
  index: { inBboxRanks(w: number, s: number, e: number, n: number, ordered?: boolean): Uint32Array },
  box: BboxWrap,
): number[] {
  const set = new Set<number>();
  for (const p of box.parts) for (const r of index.inBboxRanks(p.west, p.south, p.east, p.north, true)) set.add(r);
  return [...set].sort((a, b) => a - b);
}

/**
 * Sample the station sources of a box into S-111 station instances (see the
 * file header). Rejects with {@link S100RequestError}, {@link S100BudgetError}
 * (stations x steps over the budget, before any prediction; the suggestion has
 * `stepMs` and/or `end`) or `AbortError`.
 */
export async function sampleS111Stations(state: ApiState, req: S100StationRequest, opts: S100StationOptions = {}): Promise<S111Data> {
  return (await sampleStations(state, req, opts, false)) as S111Data;
}

/**
 * Cheap plan-only check of a station request (no prediction, no writing): throws {@link S100RequestError} /
 * {@link S100NoDataError} as the sampler would, else says whether stations x steps fit the budget and step cap.
 * Ownership-dependent emptiness (every station shadowed) is only known by sampling and is not checked.
 */
export function precheckS111Stations(state: ApiState, req: S100StationRequest, opts: S100StationOptions = {}): { fits: boolean } {
  const p = planStations(state, req, opts);
  return { fits: !(p.total > p.budget || p.steps > S100_MAX_STEPS) };
}

/** Validation, the resolve context, the explicit source and the station groups of a request: everything before the budget. */
function planStations(state: ApiState, req: S100StationRequest, opts: S100StationOptions) {
  const budget = opts.budget ?? S100_DEFAULT_BUDGET;
  const stepMs = req.stepMs ?? S100_DEFAULT_STEP_MS;
  const source = req.source ?? 'merged';
  const { box, start, end } = req;
  if (!Number.isInteger(stepMs) || stepMs < 1000 || stepMs % 1000 !== 0)
    throw new S100RequestError('stepMs must be a positive whole number of seconds');
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start % 1000 !== 0)
    throw new S100RequestError('start and end must be times (start a whole second) with start <= end');
  if (Math.abs(start) > MAX_EPOCH_MS || Math.abs(end) > MAX_EPOCH_MS)
    throw new S100RequestError('start and end must be representable times');
  if (!Number.isFinite(budget) || budget < 1) throw new S100RequestError('budget must be positive');
  if (opts.signal?.aborted) throw abortError();

  const ctx = opts.ctx ?? createResolveCtxForBox(state, stationReachKm(state), box);
  const explicit = source !== 'merged';
  const wantUtcef = ctx.layers.some((l) => l.type === 'utcef') && !!ctx.utcef && !!ctx.utcefIndex;
  const wantLegacy = ctx.layers.some((l) => l.type === 'harmonic') && !!ctx.harmonics && !!ctx.legacyIndex;
  let utcefFilter: ReadonlySet<string> | undefined;
  let legacyOnly = false;
  if (explicit) {
    const sel = selectExplicitSource(ctx, source, 'stations');
    if ('error' in sel) throw sel.reason === 'nodata' ? new S100NoDataError(sel.error) : new S100RequestError(sel.error);
    if (sel.kind === 'utcef') utcefFilter = sel.files;
    else legacyOnly = sel.kind === 'legacy';
  }

  // Dataset of a UTCEF file: the first stack entry (priority order) that owns it, else a label from the file name.
  const utcefLabel = new Map<string, string>();
  const labelOf = (file: string | undefined): string => {
    if (explicit) return source; // the caller named the dataset: two entries may own one file, the answer carries the requested id
    const key = file ?? '';
    let id = utcefLabel.get(key);
    if (id === undefined) {
      id = ctx.snapshot.find(
        (l) => l.stack && l.type === 'utcef' && l.datasetId !== undefined && file !== undefined && l.files?.has(file),
      )?.datasetId;
      id ??= `utcef:${file ?? 'unknown'}`;
      utcefLabel.set(key, id);
    }
    return id;
  };
  const groups: Group[] = [];
  if (wantUtcef && !legacyOnly) {
    const items = ctx.utcef!.currentStations;
    const byId = new Map<string, Group>();
    for (const r of ranksIn(ctx.utcefIndex!.points, box)) {
      const st = items[r];
      if (utcefFilter && !(st.file !== undefined && utcefFilter.has(st.file))) continue;
      const id = labelOf(st.file);
      let g = byId.get(id);
      if (!g) {
        g = { datasetId: id, kind: 'utcef', ranks: [], items };
        byId.set(id, g);
        groups.push(g);
      }
      g.ranks.push(r);
    }
    // Priority order: stack order first, then the unowned ones as found.
    const stackOrder = new Map<string, number>();
    ctx.snapshot.forEach((l, i) => l.datasetId !== undefined && !stackOrder.has(l.datasetId) && stackOrder.set(l.datasetId, i));
    groups.sort((a, b) => (stackOrder.get(a.datasetId) ?? 1e9) - (stackOrder.get(b.datasetId) ?? 1e9));
  }
  if (wantLegacy && (!explicit || legacyOnly)) {
    const index = ctx.legacyIndex!.index;
    const ranks = ranksIn(index, box).filter((r) => isVectorCapable(index.items[r]));
    if (ranks.length > 0) {
      const datasetId = explicit ? source : legacyHarmonicLabel(ctx.snapshot);
      groups.push({ datasetId, kind: 'station', ranks, items: index.items });
    }
  }
  if (groups.length === 0) throw new S100NoDataError('no UTCEF or legacy current stations in the requested box');

  const stations = groups.reduce((a, g) => a + g.ranks.length, 0);
  const steps = Math.floor((end - start) / stepMs) + 1;
  const total = stations * steps;
  return { budget, stepMs, source, box, start, end, ctx, explicit, groups, stations, steps, total };
}

/** The sampler; `probe` as in the grid sampler (`true` at the first station value, `false` when there is none). */
async function sampleStations(
  state: ApiState,
  req: S100StationRequest,
  opts: S100StationOptions,
  probe: boolean,
): Promise<S111Data | boolean> {
  const yieldMs = opts.yieldMs ?? S100_DEFAULT_YIELD_MS;
  const now = opts.now ?? (() => performance.now());
  const { budget, stepMs, box, start, end, ctx, explicit, groups, stations, steps, total } = planStations(state, req, opts);
  if (total > budget || steps > S100_MAX_STEPS) {
    if (probe) throw new S100BudgetError(total, budget, {}, steps);
    const sg: S100Suggestion = {};
    for (let m = 2; m <= 1 << 30; m *= 2) {
      const n = Math.floor((end - start) / (stepMs * m)) + 1;
      if (stations * n <= budget && n <= S100_MAX_STEPS) {
        sg.stepMs = stepMs * m;
        break;
      }
      if (n === 1) break; // a longer step cannot have fewer than one time
    }
    const fit = Math.min(Math.floor(budget / stations), S100_MAX_STEPS);
    // An end the public parser cannot read back (year outside 0000-9999) is never offered.
    const fitEnd = start + (fit - 1) * stepMs;
    if (fit >= 1 && publicInstant(fitEnd)) sg.end = fitEnd;
    const probeWith = (c: S100Suggestion): Promise<boolean> =>
      sampleStations(
        state,
        { ...req, stepMs: c.stepMs ?? stepMs, end: c.end ?? end },
        { budget, yieldMs: opts.yieldMs, signal: opts.signal, now: opts.now, ctx },
        true,
      ) as Promise<boolean>;
    const { suggestion, bound } = await verifySuggestion(sg, probeWith);
    throw new S100BudgetError(total, budget, suggestion, steps, bound);
  }

  const counters: S100StationCounters = opts.counters ?? { predictions: 0, claims: 0, stations: 0, steps: 0, values: 0 };
  Object.assign(counters, { predictions: 0, claims: 0, stations, steps, values: total });

  let lastYield = now();
  const turn = async (force: boolean): Promise<void> => {
    if (opts.signal?.aborted) throw abortError();
    if (!force && now() - lastYield < yieldMs) return;
    await new Promise<void>((r) => setImmediate(r));
    lastYield = now();
    if (opts.signal?.aborted) throw abortError();
  };

  // A probe only needs the times; it writes no answer arrays.
  const times = Array.from({ length: steps }, (_, i) => start + i * stepMs);
  const NO_VALUES = new Float32Array(0); // a probe stores nothing: no per-step views or lists (groups x steps can be millions)
  // ONE buffer per quantity and instance (views per step): big buffers are returned to the OS when freed, many small ones are not.
  const allocAnswer = opts.alloc ?? ((n: number) => new Float32Array(n).fill(NaN));
  const allSp = groups.map((g) => (probe ? new Float32Array(0) : allocAnswer(g.ranks.length * steps)));
  const allDi = groups.map((g) => (probe ? new Float32Array(0) : allocAnswer(g.ranks.length * steps)));
  const speeds = groups.map(() => [] as Float32Array[]);
  const directions = groups.map(() => [] as Float32Array[]);
  const any = groups.map(() => false);
  let work = 0;
  let stepNo = 0;
  for (const t of times) {
    await turn(true);
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const n = g.ranks.length;
      const step = stepNo;
      const sp = probe ? NO_VALUES : allSp[gi].subarray(step * n, (step + 1) * n);
      const di = probe ? NO_VALUES : allDi[gi].subarray(step * n, (step + 1) * n);
      const own = explicit ? undefined : ownWinFor(ctx, g.kind, t);
      for (let k = 0; k < n; k++) {
        if (++work >= CHUNK_STATIONS) {
          work = 0;
          await turn(false);
        }
        const rank = g.ranks[k];
        const st = g.items[rank];
        if (own) {
          const o = own[rank];
          if (o !== OWN_WINS) {
            if (o !== OWN_TIME_DEPENDENT) continue;
            const claim = claimAt(ctx, st.latitude, st.longitude, t);
            counters.claims++;
            if (!claim || claim.source !== g.kind || (claim as { station?: unknown }).station !== st) continue;
          }
        }
        counters.predictions++;
        let speed: number;
        let dir: number;
        if (g.kind === 'utcef') {
          const s = utcefSampleAt(st as UtcefCurrentStation, t);
          speed = s.speedKn;
          dir = s.direction;
        } else {
          const s = currentSampleAt(ctx.harmonics!, st as IdxStation, t);
          if (!s || s.direction === null) continue;
          speed = Math.abs(s.speedKn);
          dir = s.direction;
        }
        if (Number.isNaN(speed) || Number.isNaN(dir)) continue; // not a value: `any` and the probe agree
        if (!probe) {
          sp[k] = speed;
          di[k] = dir >= 360 ? 0 : dir; // the 0.1-degree rounding (or Float32) can reach 360
        }
        if (probe) return true;
        any[gi] = true;
      }
      if (!probe) {
        speeds[gi].push(sp);
        directions[gi].push(di);
      }
    }
    stepNo++;
  }

  if (probe) return false;
  const instances: S100Instance[] = [];
  const values: S111InstanceValues[] = [];
  groups.forEach((g, gi) => {
    if (!any[gi]) return; // every station shadowed by a higher-priority source over the whole window
    const items = g.ranks.map((r) => g.items[r]);
    instances.push({
      datasetId: g.datasetId,
      dataDynamicity: S100Dynamicity.AstronomicalPrediction,
      times: times.slice(),
      stations: {
        longitude: Float64Array.from(items, (s) => stationLon(s.longitude, box)),
        latitude: Float64Array.from(items, (s) => s.latitude),
        ids: items.map((s) => s.id),
      },
    });
    values.push({ speeds: speeds[gi], directions: directions[gi] });
  });
  if (instances.length === 0) throw new S100NoDataError('no station values inside the requested box and window');
  return { issued: Date.now(), layout: 'stations', instances, values };
}
