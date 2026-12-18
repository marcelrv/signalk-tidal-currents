// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * S-111 sampling engine, GRIB part (subproject 4a of docs/s100-design.md):
 * turns the resolver's GRIB sources into {@link S111Data} (grid instances of
 * typed arrays; no HDF5, no writer import).
 *
 * Nothing here is imported by `index.ts` / `api.ts`, keeps no module-level
 * cache and leaves `resolveAt` / `claimAt` untouched (`claimAt` only gained an
 * optional out-flag). Working data lives for one call.
 *
 * Model:
 * - One instance per (GRIB layer, grid geometry) that reaches the box, in
 *   priority order, on the source grid's OWN nodes cut to the box (no
 *   resampling). `stride` keeps every stride-th node counted from the grid's
 *   index 0 (lattices nest, like `/grid`). A grid stored 0-360 that crosses
 *   +-180 and a crossing box give one instance per side, longitudes in
 *   [-180, 180] (a node exactly on the antimeridian is written once, on the
 *   eastern-hemisphere side, as 180; with a plain box starting at -180 as -180).
 * - Times are the instance's own valid times (series slots) inside
 *   [start, end], plus the bracketing slots (the last slot at or before
 *   `start`, the first at or after `end`) when the window overlaps the
 *   series, so a window between two slots still gets times that cover it.
 *   With `depth` set, a series' slots are first filtered to that depth, then
 *   windowed and bracketed (so one depth's times never pull in another depth's).
 *   There is no `step` parameter and no time interpolation here (that is for
 *   the endpoint to add later); values are read straight from the slot, never interpolated
 *   (at a slot time `/vector` returns exactly that slot where both of its
 *   bracketing slots have a value). Speed is knots (slots hold m/s), direction
 *   degrees true TOWARD in [0, 360), 0 for a still current - as `/vector`.
 * - Ownership per (node, time): `merged` writes a node only where `claimAt`
 *   says this instance's layer/series answers; otherwise NaN (FILL). Claims
 *   are made ONCE per range key (which GRIB series are in range at t) for all
 *   nodes; per step only the nodes whose claim touched a partially defined
 *   coastline cell (`TimeDependence`) are claimed again.
 * - No arrows on land: a node is written only where the instance's own slot
 *   has a value (NaN in either component -> NaN). The resolver's fall-through
 *   to a station is never used to fill a node. Deviation from `/vector` in one
 *   corner: where a coastline node is NaN in this slot but defined in the next,
 *   `/vector` would answer from the next slot; here it stays FILL. Likewise at
 *   land nodes `/vector` can answer from a neighbouring corner through float
 *   drift (weights ~1e-15) while the sampler writes FILL: deliberate (no arrows
 *   on land), and parity tests must not include such nodes.
 * - 413 suggestions (`S100BudgetError.suggestion`) are verified with a probe: the same planning, ownership and value
 *   code run on the candidate request, stopping at its first written value. A candidate that fits the budget but
 *   would hold no value is reported in `S100BudgetError.bound` instead.
 * - Budget: nodes x steps is computed BEFORE ownership, so it can over-count
 *   fully shadowed stack datasets (one the higher-priority sources cover
 *   completely still counts). A type-rank fallback layer whose series' files
 *   all belong to earlier stack layers of the same geometry is left out of the
 *   plan (it can only repeat them).
 */

import type { ApiState } from './api.js';
import { BboxWrap, createResolveCtxForBox } from './bbox.js';
import { type Grib2Grid } from './grib2.js';
import { GridSeries, TimeDependence, bracketIndex, gribSeriesDefinedAt } from './gribcurrents.js';
import { KNOTS_TO_MS } from './predict.js';
import { selectExplicitSource } from './s100Source.js';
import { CtxLayer, ResolveCtx, claimAt, stationReachKm } from './resolve.js';
import { S100Dynamicity, S100Instance, S100_MAX_STEPS, S111Data, S111InstanceValues } from './s100Types.js';

/** Default value budget: nodes x steps summed over all instances (about 32 MB of raw float32 pairs). Dirk's largest request (#19): about 3.5 x 3.5 degrees, 96 h, at the source's own steps. */
export const S100_DEFAULT_BUDGET = 4_000_000;
export { S100_MAX_STEPS };
/** Largest epoch a JS Date can represent (ms); beyond it `new Date()` is invalid and ISO formatting throws. */
export const MAX_EPOCH_MS = 8.64e15;
/** Default time (ms) a chunk of sampling may run before the event loop gets a turn. */
export const S100_DEFAULT_YIELD_MS = 20;

const RAD2DEG = 180 / Math.PI;
export const EPS = 1e-9;
/** Nodes between clock checks inside a step. */
const CHUNK_NODES = 2048;

/** Bad input: no GRIB data in the box or window, unknown or non-GRIB source id, invalid stride/window. */
export class S100RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'S100RequestError';
  }
}

/** The request is fine but nothing answers it: no data, nodes or values in the box and window (HTTP 404, where other request errors are 400). */
export class S100NoDataError extends S100RequestError {
  constructor(message: string) {
    super(message);
    this.name = 'S100NoDataError';
  }
}

/**
 * What would fit the budget: a stride (smallest power of two) and/or a shorter window ending at `end` (epoch ms, start
 * unchanged). In `S100BudgetError.suggestion` every value is verified: it is only offered when its probe finds a value
 * (and, without a depth selector, a single depth). In `S100BudgetError.bound` sits the smallest fitting value whose
 * retry would hold no values (or be refused); no further candidate is searched then.
 */
export interface S100Suggestion {
  /** Stations only: smallest power-of-two multiple of the requested step that fits the budget. */
  stepMs?: number;
  /**
   * Smallest power of two (> the requested stride) whose total fits the budget; absent when even the coarsest stride does not.
   * Offered in `suggestion` only when a probe finds a value with it; otherwise it is in `bound` and no larger stride is tried.
   */
  stride?: number;
  /** Latest end (epoch ms) of the window that fits the budget at the requested stride; absent when not even the first time step fits. */
  end?: number;
}

/**
 * The request would sample more values (nodes x steps) than the budget; thrown BEFORE any sampling. `suggestion` holds
 * candidates that fit the budget AND keep at least one value (checked with a probe of the sampler); a candidate that
 * fits but would hold no value is in `bound`.
 */
export class S100BudgetError extends Error {
  constructor(
    readonly values: number,
    readonly budget: number,
    readonly suggestion: S100Suggestion,
    /** The largest step count of one instance, set when it is over {@link S100_MAX_STEPS}. */
    readonly steps?: number,
    /** Candidates that fit the budget but whose retry would hold no values (not worth offering). */
    readonly bound?: S100Suggestion,
  ) {
    super(
      (steps !== undefined && steps > S100_MAX_STEPS
        ? `request needs ${steps} time steps in one instance, the limit is ${S100_MAX_STEPS}; `
        : '') +
        `request needs ${values} values, budget is ${budget}` +
        (suggestion.stepMs ? `; try stepMs=${suggestion.stepMs}` : '') +
        (suggestion.stride ? `; try stride=${suggestion.stride}` : '') +
        (suggestion.end !== undefined ? `; or end=${new Date(suggestion.end).toISOString()}` : '') +
        boundNote(bound),
    );
    this.name = 'S100BudgetError';
  }
}

const boundNote = (b: S100Suggestion | undefined): string => {
  const parts: string[] = [];
  if (b?.stepMs) parts.push(`stepMs=${b.stepMs}`);
  if (b?.stride) parts.push(`stride=${b.stride}`);
  if (b?.end !== undefined) parts.push(`end=${new Date(b.end).toISOString()}`);
  return parts.length
    ? ` (${parts.map((p) => `${p} fits the budget but was not verified as a usable retry (no values, or mixed depths)`).join('; ')})`
    : '';
};

/**
 * Split candidates into verified ones and bounds. `probe` runs the real sampler in probe mode on the retry request
 * built from ONE candidate field and says whether it would write a value; a request error or a budget miss of the
 * candidate counts as not verified, an abort propagates. No further candidates are searched for a failed one.
 */
export async function verifySuggestion(
  raw: S100Suggestion,
  probe: (candidate: S100Suggestion) => Promise<boolean>,
): Promise<{ suggestion: S100Suggestion; bound?: S100Suggestion }> {
  const suggestion: S100Suggestion = {};
  const bound: S100Suggestion = {};
  for (const key of ['stepMs', 'stride', 'end'] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    let ok = false;
    try {
      ok = await probe({ [key]: v });
    } catch (e) {
      if (!(e instanceof S100RequestError) && !(e instanceof S100BudgetError)) throw e;
    }
    (ok ? suggestion : bound)[key] = v;
  }
  return Object.keys(bound).length > 0 ? { suggestion, bound } : { suggestion };
}

export interface S100SampleRequest {
  box: BboxWrap;
  /** Window, epoch ms, inclusive. */
  start: number;
  end: number;
  /**
   * `'merged'` (default): priority ownership as the resolver decides it. A
   * dataset id: only that GRIB dataset, and it answers wherever its own slot
   * has a value - higher-priority sources are NOT consulted (the caller asked
   * for that dataset's own field), so values can differ from `/vector` there.
   */
  source?: 'merged' | string;
  /** Keep every stride-th node of the source grid from its index 0 (positive integer, default 1). */
  stride?: number;
  /**
   * Depth selector (metres below the surface, 0 = surface; compared at 1e-6 m). Absent: every slot takes part and a
   * window that mixes depths is refused. Set: each series' slots are filtered to that depth BEFORE the window and
   * its bracketing slots are planned, for merged and explicit sources alike (budget and suggestions use the filtered
   * slots). Ownership is unchanged (`claimAt` decides who answers at each slot time); a series without a slot at
   * that depth contributes nothing.
   */
  depth?: number;
}

export interface S100SampleCounters {
  /** `claimAt` calls made. */
  claims: number;
  /** Layer probes made by those claims. */
  layerProbes: number;
  /** Values written (non-FILL nodes). */
  samples: number;
  /** Nodes summed over instances (before dropping empty ones). */
  nodes: number;
  /** nodes x steps summed over instances. */
  values: number;
  /** Distinct (instance, range key) claim passes. */
  claimPasses: number;
}

export interface S100SampleOptions {
  /** Max nodes x steps (default {@link S100_DEFAULT_BUDGET}). */
  budget?: number;
  /** Max ms of work between event-loop turns inside a step (default {@link S100_DEFAULT_YIELD_MS}); between steps it always yields. */
  yieldMs?: number;
  /** Abort -> the promise rejects with an `AbortError`. */
  signal?: AbortSignal;
  /** Clock in ms (default `performance.now`), for tests. */
  now?: () => number;
  /** Out-parameter: filled with the work counters (for tests and diagnostics). */
  counters?: S100SampleCounters;
  /**
   * Source of the ANSWER arrays (the big per-plan speed and direction buffers). `alloc(n)` returns a `Float32Array`
   * of exactly length `n` filled with NaN, valid until the caller releases its lease (see `s100Pool.ts`). Default:
   * a fresh `new Float32Array(n).fill(NaN)`. Never called in probe mode.
   * The returned S111Data step arrays are views into these arrays and become invalid when the lease is released.
   */
  alloc?: (n: number) => Float32Array;
  /**
   * A prebuilt resolve context for the request's box (`createResolveCtxForBox(state, stationReachKm(state), box)`), used
   * instead of building one: `/s111` hashes its ETag from the same context it samples, so both come from one snapshot.
   * Behaviour is otherwise unchanged; budget probes reuse it.
   */
  ctx?: ResolveCtx;
}

// ── Planning ──

interface Plan {
  layer: CtxLayer;
  series: GridSeries;
  /** Stored column index per output column, west to east. */
  ks: Int32Array;
  /** Longitude of each output column, [-180, 180]. */
  lons: Float64Array;
  /** Stored row index of the first output row, and the step between rows. */
  j0: number;
  jStep: number;
  rows: number;
  /** Indexes into `series.slots` inside the window. */
  slotIdx: number[];
}

/** A depth rounded to 1e-6 m: decimal scale noise (0.30000000000000004 vs 0.3) is one depth. */
const depthKey = (d: number): number => Math.round(d * 1e6) / 1e6;

/**
 * Indexes into `series.slots` in [start, end] plus the bracketing ones (last at or before start, first at or after
 * end) where the window overlaps the series. With `depth`, only the slots of that depth are considered at all (so
 * bracketing never reaches a slot of another depth).
 */
function windowSlots(series: GridSeries, start: number, end: number, depth?: number): number[] {
  const all = series.slots;
  const idx: number[] = [];
  for (let i = 0; i < all.length; i++) if (depth === undefined || depthKey(all[i].depth) === depth) idx.push(i);
  return windowIndexes(all, idx, start, end);
}

/**
 * The window rule on its own: of `idx` (indexes into `all`, ascending in time), those in [start, end] plus the bracketing
 * ones (last at or before start, first at or after end) where the window overlaps them. Shared with the S-104 sampler,
 * so a water-level series is windowed exactly like a current series.
 */
export function windowIndexes(all: readonly { time: number }[], idx: readonly number[], start: number, end: number): number[] {
  const n = idx.length;
  if (n === 0 || start > all[idx[n - 1]].time || end < all[idx[0]].time) return [];
  let lo = -1;
  let hi = n;
  for (let i = 0; i < n; i++) {
    if (all[idx[i]].time <= start) lo = i;
    if (all[idx[i]].time >= end && hi === n) hi = i;
  }
  const out: number[] = [];
  for (let i = Math.max(lo, 0); i < n && i <= Math.min(hi, n - 1); i++) out.push(idx[i]);
  return out;
}

const nodesOf = (p: Plan): number => p.ks.length * p.rows;

/** Output columns of one grid for a box: [stored index, longitude] sorted by longitude, split into regularly spaced runs. */
export function columnRuns(g: GridSeries['grid'], box: BboxWrap, stride: number): Array<{ k: number; lon: number }[]> {
  const found: { k: number; lon: number; part: number }[] = [];
  const seenLon = new Set<number>();
  for (let k = 0; k < g.ni; k += stride) {
    const l360 = (((g.lon0 + k * g.di) % 360) + 360) % 360;
    // A grid stored 0..360 (or -180..180) inclusive holds the wrap meridian twice: keep the first column.
    const key = Math.round(l360 * 1e6) % 360_000_000;
    if (seenLon.has(key)) continue;
    seenLon.add(key);
    const rep = l360 > 180 ? l360 - 360 : l360;
    for (const [pi, part] of box.parts.entries()) {
      let lon = rep;
      // A node on the antimeridian is 180 unless the plain box starts at -180 and stops short of 180.
      if (lon === 180 && !box.crosses && part.west === -180 && part.east < 180) lon = -180;
      if (lon >= part.west - EPS && lon <= part.east + EPS) {
        found.push({ k, lon, part: pi });
        break;
      }
    }
  }
  found.sort((a, b) => a.lon - b.lon);
  const runs: Array<{ k: number; lon: number }[]> = [];
  const gap = g.di * stride;
  let lastPart = -1;
  for (const c of found) {
    const run = runs[runs.length - 1];
    // A run never joins columns that came from different parts of a crossing box.
    if (run && c.part === lastPart && Math.abs(c.lon - run[run.length - 1].lon - gap) < 1e-6) run.push(c);
    else runs.push([c]);
    lastPart = c.part;
  }
  // Runs in box order, west to east from the box's west edge (a crossing box: the eastern-hemisphere side first).
  const rel = (run: Array<{ lon: number }>): number => (((run[0].lon - box.west) % 360) + 360) % 360;
  return runs.sort((a, b) => rel(a) - rel(b));
}

/** Stored row indexes of one grid inside the box's latitudes, every stride-th from row 0. */
export function rowIndexes(g: GridSeries['grid'], box: BboxWrap, stride: number): number[] {
  const rowIdx: number[] = [];
  for (let j = 0; j < g.nj; j += stride) {
    const lat = g.lat0 + j * g.dj;
    if (lat >= box.south - EPS && lat <= box.north + EPS) rowIdx.push(j);
  }
  return rowIdx;
}

/**
 * Nodes of one source grid inside a box at a stride: exactly the nodes the sampler plans for it (same row and
 * column selection, so a box crossing +-180 or a 0..360 grid holding the wrap meridian twice count as the plan
 * does). Metadata only, no time axis; used by `/coverage` for `nodesInBox`.
 */
export function gridNodesInBox(g: GridSeries['grid'], box: BboxWrap, stride = 1): number {
  const rows = rowIndexes(g, box, stride).length;
  if (rows === 0) return 0;
  return rows * columnRuns(g, box, stride).reduce((a, run) => a + run.length, 0);
}

/**
 * Nodes of one grid inside a box (the same rows and columns as `gridNodesInBox`) whose value in `values` (one field of
 * the grid, row-major) is not NaN. One pass over the box's nodes, no time axis; used by `/coverage` for the
 * `nodesInBox` of a water-level source (counted on its first field: the sea mask does not change from slot to slot).
 */
export function gridValuedNodesInBox(g: GridSeries['grid'], box: BboxWrap, values: ArrayLike<number>, stride = 1): number {
  const rows = rowIndexes(g, box, stride);
  if (rows.length === 0) return 0;
  const runs = columnRuns(g, box, stride);
  let n = 0;
  for (const j of rows) for (const run of runs) for (const c of run) if (!Number.isNaN(values[j * g.ni + c.k])) n++;
  return n;
}

/**
 * Would the sampler write a value at some node of this grid in the box? True exactly when one of the nodes it plans
 * (the same rows and columns as `gridNodesInBox`) has BOTH its own stored u and v non-NaN in at least one of
 * `series.slots` (pass a series whose `slots` are the entry's depth: `{ ...series, slots }`). The sampler writes a
 * value only from the node's own stored pair, never an interpolated one, so a node whose own values are NaN does not
 * count even when a neighbour has a value (the sea test `gribSeriesDefinedAt` renormalises over the cell's corners and
 * would accept it). No interpolation and no `gribSeriesDefinedAt` here: typed-array reads with an early exit, at
 * most nodes x slots (an all-NaN depth over sea nodes is the worst case). `series.cellMask` (built over every slot of
 * the series, so a superset of any depth subset) is a cheap per-node pre-filter checked before any slot is read: bit 0
 * is clear when no corner of the node's cell has a value in any slot, and a node with its own pair always has bit 0
 * set, so an all-land box costs one mask read per node, independent of the slot count.
 */
export function gridHasValueInBox(series: GridSeries, box: BboxWrap, stride = 1): boolean {
  const g = series.grid;
  const rows = rowIndexes(g, box, stride);
  if (rows.length === 0 || series.slots.length === 0) return false;
  const runs = columnRuns(g, box, stride);
  const { cellMask } = series;
  // Node by node (pre-filter once per node), then slot by slot: a node counts when its own u and v are both defined
  // in the same slot. No node-sized list; the first hit returns.
  for (const j of rows)
    for (const run of runs)
      for (const c of run) {
        const idx = j * g.ni + c.k;
        if (!(cellMask[idx] & 1)) continue;
        for (const slot of series.slots) if (!Number.isNaN(slot.u[idx]) && !Number.isNaN(slot.v[idx])) return true;
      }
  return false;
}

function plansFor(layers: readonly CtxLayer[], box: BboxWrap, stride: number, start: number, end: number, depth?: number): Plan[] {
  const plans: Plan[] = [];
  const seen = new Set<GridSeries>();
  /** Files of the stack layers seen so far, per grid geometry (the grid object is shared per geometry). */
  const stackFiles = new Map<Grib2Grid, Set<string>>();
  for (const layer of layers) {
    if (layer.type !== 'grib2') continue;
    for (const series of layer.series!) {
      // The same series object in a later layer can only claim what the earlier layer's copy did not claim: shadowed.
      if (seen.has(series)) continue;
      seen.add(series);
      // A fallback layer's merged series over files that stack layers of the same geometry already own repeats them.
      const owned = stackFiles.get(series.grid);
      if (!layer.stack && owned && series.files.every((f) => owned.has(f))) continue;
      if (layer.stack) {
        let set = stackFiles.get(series.grid);
        if (!set) stackFiles.set(series.grid, (set = new Set()));
        for (const f of series.files) set.add(f);
      }
      const slotIdx = windowSlots(series, start, end, depth);
      if (slotIdx.length === 0) continue;
      const g = series.grid;
      const rowIdx = rowIndexes(g, box, stride);
      if (rowIdx.length === 0) continue;
      for (const run of columnRuns(g, box, stride)) {
        plans.push({
          layer,
          series,
          ks: Int32Array.from(run, (c) => c.k),
          lons: Float64Array.from(run, (c) => c.lon),
          j0: rowIdx[0],
          jStep: stride,
          rows: rowIdx.length,
          slotIdx,
        });
      }
    }
  }
  return plans;
}

/** What the budget arithmetic needs of one planned instance: its nodes and its time steps. */
export interface PlanShape {
  nodes: number;
  steps: number;
}

const shapeOf = (p: Plan): PlanShape => ({ nodes: nodesOf(p), steps: p.slotIdx.length });
export const shapesValues = (plans: readonly PlanShape[]): number => plans.reduce((a, p) => a + p.nodes * p.steps, 0);
export const shapesSteps = (plans: readonly PlanShape[]): number => plans.reduce((a, p) => Math.max(a, p.steps), 0);
/**
 * Within the budget and the step cap (and not empty). The cap is per plan, on purpose: `shapesSteps(plans)` counts a merged
 * fallback series across all its files, which is >= every per-file instance emitted from it, so the writer's per-instance
 * limit (S100_MAX_STEPS) always holds; it is only conservative and may refuse a shape whose per-file instances would each
 * fit (revisit with subproject 6 if needed).
 */
export const shapesFit = (plans: readonly PlanShape[], budget: number): boolean => {
  const v = shapesValues(plans);
  return v > 0 && v <= budget && shapesSteps(plans) <= S100_MAX_STEPS;
};
const stepsOf = (plans: readonly Plan[]): number => shapesSteps(plans.map(shapeOf));
const valuesOf = (plans: readonly Plan[]): number => shapesValues(plans.map(shapeOf));

/**
 * Planned-work bounds of a request that is over the budget (`res` stride and `end`); the caller verifies them with a probe
 * (`verifySuggestion`). `plansAt(stride, end)` plans the same request at another stride and end; `times` are the valid
 * times of the original plans (the candidates for `end`).
 */
export function suggestBounds(
  plansAt: (stride: number, end: number) => PlanShape[],
  stride: number,
  start: number,
  end: number,
  budget: number,
  times: readonly number[],
): S100Suggestion {
  const suggestion: S100Suggestion = {};
  for (let p = 1; p <= 1 << 20; p *= 2) {
    if (p <= stride) continue;
    const ps = plansAt(p, end);
    if (shapesValues(ps) === 0) break; // a coarser stride only has fewer nodes
    if (shapesFit(ps, budget)) {
      suggestion.stride = p;
      break;
    }
  }
  // Latest end that fits at the requested stride: candidates are the slot times after `start`; the value count
  // (bracketing slots included, via the plan) never decreases with the end, so binary search.
  const cand = [...new Set(times)].filter((t) => t >= start && t <= end).sort((a, b) => a - b);
  let lo = 0;
  let hi = cand.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (shapesFit(plansAt(stride, cand[mid]), budget)) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (best >= 0) suggestion.end = cand[best];
  return suggestion;
}

function suggest(
  layers: readonly CtxLayer[],
  box: BboxWrap,
  stride: number,
  start: number,
  end: number,
  budget: number,
  plans: Plan[],
  depth?: number,
) {
  return suggestBounds(
    (p, e) => plansFor(layers, box, p, start, e, depth).map(shapeOf),
    stride,
    start,
    end,
    budget,
    plans.flatMap((pl) => pl.slotIdx.map((i) => pl.series.slots[i].time)),
  );
}

// ── Sampling ──

const OWN_NO = 0;
const OWN_YES = 1;
const OWN_TD = 2;

export function abortError(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * Sample the GRIB sources of a box into S-111 grid instances (see the file
 * header for the rules). Rejects with {@link S100RequestError} for bad input,
 * {@link S100BudgetError} when nodes x steps exceeds the budget (before any
 * sampling) and `AbortError` when `opts.signal` aborts.
 */
export async function sampleS111Grid(state: ApiState, req: S100SampleRequest, opts: S100SampleOptions = {}): Promise<S111Data> {
  return (await sampleGrid(state, req, opts, false)) as S111Data;
}

/**
 * Cheap plan-only check of a grid request (no sampling, no writing): throws {@link S100RequestError} / {@link S100NoDataError}
 * as the sampler would, else says whether the planned values (nodes x in-window slots) fit the budget and step cap.
 * Ownership-dependent emptiness (every node shadowed, all land) is only known by sampling and is not checked.
 */
export function precheckS111Grid(state: ApiState, req: S100SampleRequest, opts: S100SampleOptions = {}): { fits: boolean } {
  const p = planGrid(state, req, opts);
  return { fits: !(p.total > p.budget || stepsOf(p.plans) > S100_MAX_STEPS) };
}

/** Validation, the resolve context, the explicit source and the plans of a grid request: everything before the budget. */
function planGrid(state: ApiState, req: S100SampleRequest, opts: S100SampleOptions) {
  const budget = opts.budget ?? S100_DEFAULT_BUDGET;
  const stride = req.stride ?? 1;
  const source = req.source ?? 'merged';
  const { box, start, end } = req;
  if (!Number.isInteger(stride) || stride < 1) throw new S100RequestError('stride must be a positive integer');
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end)
    throw new S100RequestError('start and end must be times with start <= end');
  if (Math.abs(start) > MAX_EPOCH_MS || Math.abs(end) > MAX_EPOCH_MS)
    throw new S100RequestError('start and end must be representable times');
  if (!Number.isFinite(budget) || budget < 1) throw new S100RequestError('budget must be positive');
  if (req.depth !== undefined && (!Number.isFinite(req.depth) || req.depth < 0))
    throw new S100RequestError('depth must be a number >= 0 (metres below the surface)');
  const wantDepth = req.depth === undefined ? undefined : depthKey(req.depth);
  if (opts.signal?.aborted) throw abortError();

  const ctx = opts.ctx ?? createResolveCtxForBox(state, stationReachKm(state), box);
  let layers: CtxLayer[] = ctx.layers;
  const explicit = source !== 'merged';
  if (explicit) {
    const sel = selectExplicitSource(ctx, source, 'grid');
    if ('error' in sel) throw sel.reason === 'nodata' ? new S100NoDataError(sel.error) : new S100RequestError(sel.error);
    layers = (sel as Extract<typeof sel, { kind: 'grib' }>).layers;
  } else if (!ctx.layers.some((l) => l.type === 'grib2')) {
    throw new S100NoDataError('no GRIB data in the requested box');
  }

  const plans = plansFor(layers, box, stride, start, end, wantDepth);
  if (plans.length === 0)
    throw new S100NoDataError(
      wantDepth === undefined
        ? 'no GRIB nodes and times inside the requested box and window'
        : `no GRIB nodes and times at depth ${wantDepth} m inside the requested box and window`,
    );
  const total = valuesOf(plans);
  return { budget, stride, source, box, start, end, wantDepth, ctx, layers, explicit, plans, total };
}

/**
 * The sampler. With `probe` it runs the same planning, ownership and value code but returns `true` at the first value
 * it would write and `false` when it would write none; it allocates no answer arrays and throws a plain
 * {@link S100BudgetError} without suggestion when the request does not fit (used by {@link verifySuggestion}).
 */
async function sampleGrid(state: ApiState, req: S100SampleRequest, opts: S100SampleOptions, probe: boolean): Promise<S111Data | boolean> {
  const yieldMs = opts.yieldMs ?? S100_DEFAULT_YIELD_MS;
  const now = opts.now ?? (() => performance.now());
  const answerAlloc = opts.alloc ?? ((n: number) => new Float32Array(n).fill(NaN));
  const { budget, stride, box, start, end, wantDepth, ctx, layers, explicit, plans, total } = planGrid(state, req, opts);
  // Plan-wide step cap on purpose (see `fits`): >= every per-file instance emitted, so the writer limit holds; conservative.
  if (total > budget || stepsOf(plans) > S100_MAX_STEPS) {
    if (probe) throw new S100BudgetError(total, budget, {}, stepsOf(plans));
    const raw = suggest(layers, box, stride, start, end, budget, plans, wantDepth);
    const probeWith = (c: S100Suggestion): Promise<boolean> =>
      sampleGrid(
        state,
        { ...req, stride: c.stride ?? stride, end: c.end ?? end },
        { budget, yieldMs: opts.yieldMs, signal: opts.signal, now: opts.now, ctx },
        true,
      ) as Promise<boolean>;
    const { suggestion, bound } = await verifySuggestion(raw, probeWith);
    throw new S100BudgetError(total, budget, suggestion, stepsOf(plans), bound);
  }

  const counters: S100SampleCounters = opts.counters ?? { claims: 0, layerProbes: 0, samples: 0, nodes: 0, values: 0, claimPasses: 0 };
  Object.assign(counters, { claims: 0, layerProbes: 0, samples: 0, nodes: 0, values: 0, claimPasses: 0 });
  counters.nodes = plans.reduce((a, p) => a + nodesOf(p), 0);
  counters.values = total;

  // Every distinct GRIB series that takes part in the claims (the range key is over these).
  const allSeries: GridSeries[] = [];
  for (const l of ctx.layers) if (l.type === 'grib2') for (const s of l.series!) if (!allSeries.includes(s)) allSeries.push(s);
  const rangeKeyAt = (t: number): string => {
    let k = '';
    for (const s of allSeries) k += bracketIndex(s.slots, t) >= 0 ? '1' : '0';
    return k;
  };

  let lastYield = now();
  const turn = async (force: boolean): Promise<void> => {
    if (opts.signal?.aborted) throw abortError();
    if (!force && now() - lastYield < yieldMs) return;
    await new Promise<void>((r) => setImmediate(r));
    lastYield = now();
    if (opts.signal?.aborted) throw abortError();
  };

  const instances: S100Instance[] = [];
  const values: S111InstanceValues[] = [];
  /** Depth (m below the surface) of every slot that contributed a value to an emitted instance. */
  const depths = new Set<number>();

  for (const plan of plans) {
    const { series, layer } = plan;
    const g = series.grid;
    const cols = plan.ks.length;
    const nodes = cols * plan.rows;
    const lat = (r: number): number => g.lat0 + (plan.j0 + r * plan.jStep) * g.dj;

    // Sea nodes of this source (defined in some slot): the rest is land and never written or claimed.
    const sea = new Uint8Array(nodes);
    let work = 0;
    for (let r = 0; r < plan.rows; r++) {
      const la = lat(r);
      for (let c = 0; c < cols; c++) {
        // The node's own stored column `k` fixes its longitude in the grid's own frame (lon0 + k*di): locateGridCell
        // then lands exactly on column k. (The normalised output longitude `lons[c]` can sit a float's width west of
        // lon0, 359.8 -> -0.20000000000004547; locateGridCell accepts that as the west-edge column, so the claim below
        // uses `lons[c]` unchanged, the position /vector resolves, and a node has one owner in every plan.)
        if (gribSeriesDefinedAt(series, la, g.lon0 + plan.ks[c] * g.di)) sea[r * cols + c] = 1;
        if (++work >= CHUNK_NODES) {
          work = 0;
          await turn(false);
        }
      }
    }

    const ownByKey = new Map<string, Uint8Array>();
    const td: TimeDependence = { timeDependent: false };
    const matches = (claim: ReturnType<typeof claimAt>): boolean =>
      !!claim && claim.layer === layer && claim.source === 'grib' && claim.series === series;
    /** Dataset id of a fallback-layer time step, from the file of the slot that supplies it (as datasetIdOfClaim does). */
    const labelFor = (file: string): string => {
      for (const l of ctx.snapshot)
        if (l.stack && l.type === 'grib2' && l.datasetId !== undefined && l.files?.has(file)) return l.datasetId;
      return `grib:${file}`;
    };
    const ownFor = async (t: number): Promise<Uint8Array> => {
      const key = rangeKeyAt(t);
      let own = ownByKey.get(key);
      if (!own) {
        counters.claimPasses++;
        own = new Uint8Array(nodes);
        let claimed = 0;
        for (let r = 0; r < plan.rows; r++) {
          const la = lat(r);
          for (let c = 0; c < cols; c++) {
            const n = r * cols + c;
            if (!sea[n]) continue;
            if (explicit) {
              own[n] = OWN_YES;
              continue;
            }
            td.timeDependent = false;
            const claim = claimAt(ctx, la, plan.lons[c], t, td);
            own[n] = td.timeDependent ? OWN_TD : matches(claim) ? OWN_YES : OWN_NO;
            if (++claimed >= CHUNK_NODES) {
              claimed = 0;
              await turn(false);
            }
          }
        }
        ownByKey.set(key, own);
      }
      return own;
    };

    // One output instance per dataset: a stack layer is one dataset; a fallback layer is routed per time step to the
    // `grib:<file>` of the slot that supplies that time (the merged series has one slot per valid time), so
    // `datasetId` names the file the values come from. Step arrays stay views on the plan's shared buffers.
    interface Group {
      times: number[];
      speeds: Float32Array[];
      directions: Float32Array[];
      depths: Set<number>;
      any: boolean;
    }
    const groups = new Map<string, Group>();
    // ONE buffer per quantity (views per step): big buffers are returned to the OS when freed, many small ones are not.
    const allSp = probe ? new Float32Array(0) : answerAlloc(nodes * plan.slotIdx.length);
    const allDi = probe ? new Float32Array(0) : answerAlloc(nodes * plan.slotIdx.length);
    let stepNo = 0;
    for (const si of plan.slotIdx) {
      let slotAny = false;
      await turn(true);
      const slot = series.slots[si];
      const t = slot.time;
      const own = await ownFor(t);
      const step = stepNo++;
      const sp = probe ? allSp : allSp.subarray(step * nodes, (step + 1) * nodes); // a probe stores no per-step views
      const di = probe ? allDi : allDi.subarray(step * nodes, (step + 1) * nodes);
      let chunk = 0;
      slotNodes: for (let r = 0; r < plan.rows; r++) {
        const la = lat(r);
        const rowBase = (plan.j0 + r * plan.jStep) * g.ni;
        for (let c = 0; c < cols; c++) {
          const n = r * cols + c;
          let o = own[n];
          if (o === OWN_NO) continue;
          if (o === OWN_TD) {
            td.timeDependent = false;
            o = matches(claimAt(ctx, la, plan.lons[c], t, td)) ? OWN_YES : OWN_NO;
            if (o === OWN_NO) continue;
          }
          const idx = rowBase + plan.ks[c];
          const u = slot.u[idx];
          const v = slot.v[idx];
          if (Number.isNaN(u) || Number.isNaN(v)) continue;
          if (probe) {
            // With a depth selector one value settles it. Without one the real run refuses a window that mixes depths, so
            // note the depth of every slot that holds a value (its first value is enough) and stop at a second depth.
            if (wantDepth !== undefined) return true;
            depths.add(depthKey(slot.depth));
            if (depths.size > 1) return false;
            slotAny = true;
            break slotNodes;
          }
          const ms = Math.hypot(u, v);
          sp[n] = ms / KNOTS_TO_MS;
          di[n] = ms > 1e-6 ? (((Math.atan2(u, v) * RAD2DEG) % 360) + 360) % 360 : 0;
          if (di[n] >= 360) di[n] = 0; // a value just below 360 rounds to 360 in Float32
          counters.samples++;
          slotAny = true;
        }
        chunk += cols;
        if (chunk >= CHUNK_NODES) {
          chunk = 0;
          await turn(false);
        }
      }
      // Known gap (pre-existing; revisit with subproject 6, /s111): a bracketing step owned by a stacked file whose own plan
      // has no slot in the window is claimed by that stack, so its group here is empty and dropped.
      const id = layer.datasetId ?? labelFor(slot.file);
      let grp = groups.get(id);
      if (!grp) groups.set(id, (grp = { times: [], speeds: [], directions: [], depths: new Set(), any: false }));
      if (slotAny) {
        grp.any = true;
        grp.depths.add(depthKey(slot.depth)); // decimal scale noise (0.30000000000000004 vs 0.3) is one depth
      }
      if (!probe) {
        grp.times.push(t);
        grp.speeds.push(sp);
        grp.directions.push(di);
      }
    }
    // A single node row / column has no spacing of its own: report a positive one without moving the node.
    const dLon = Math.abs(g.di * stride) || Math.abs(g.dj * stride) || 1;
    const dLat = Math.abs(g.dj * stride) || Math.abs(g.di * stride) || 1;
    for (const [id, grp] of groups) {
      if (!grp.any) continue; // shadowed by higher-priority sources (or all land) over this file's times
      for (const d of grp.depths) depths.add(d);
      instances.push({
        datasetId: id,
        dataDynamicity: S100Dynamicity.HydrodynamicForecast,
        times: grp.times,
        grid: {
          origin: [plan.lons[0], lat(0)],
          spacing: [cols > 1 ? g.di * stride : dLon, plan.rows > 1 ? g.dj * stride : dLat],
          columns: cols,
          rows: plan.rows,
        },
      });
      values.push({ speeds: grp.speeds, directions: grp.directions });
    }
  }

  if (probe) return depths.size > 0;
  if (instances.length === 0) throw new S100NoDataError('no GRIB values inside the requested box and window');
  counters.claims = ctx.counters.claims;
  counters.layerProbes = ctx.counters.layerProbes;
  // One depth per file (S-111 root attribute): a subsurface field is not written as surface, mixed depths are refused.
  if (depths.size > 1)
    throw new S100RequestError(
      `the requested box and window mix current depths (${[...depths].sort((a, b) => a - b).join(', ')} m); pass depth=<m> (a depth of the /coverage entry) to select one`,
    );
  const [depth] = depths;
  return {
    issued: Date.now(),
    ...(depth !== undefined && depth > 0 ? { depth: { kind: 'heightOrDepth' as const, depth, verticalDatum: 3 } } : {}),
    layout: 'grid',
    instances,
    values,
  };
}
