// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * S-104 sampling engine (subproject 8c of docs/s100-design.md): turns the water-level series of ONE datum group into
 * {@link S104Data} (grid instances of typed arrays; no HDF5, no writer import). The water-level counterpart of
 * `s100Sample.ts`, and it shares that file's planning pieces (column runs, row selection, window rule, budget arithmetic,
 * suggestion search), so a box, a stride and a window mean exactly what they mean for `/s111`.
 *
 * Model:
 * - One instance per (series, column run) on the series' OWN nodes cut to the box (no resampling); `stride` keeps every
 *   stride-th node from the grid's index 0; a box crossing +-180 gives one instance per side.
 * - Times of an instance are its slots in the window plus the bracketing slots. Values are read straight from the slot,
 *   never interpolated (they are already in the served datum, `gribwaterlevel.ts`); NaN = FILL.
 * - Ownership inside a group (`owned`, the merged case): per (node, time) the first series in group order that has a value
 *   there owns it; lower series get NaN. "Has a value at (lat, lon, t)" for a higher series H is, by definition,
 *   `levelSeriesInRange(H, t) && waterLevelSeriesSample(H, lat, lon, t) !== null` (the clamp slack of the loader, bilinear
 *   with NaN corners dropped); over a harmonic series without that slack and only by its own slots (`reachesTime`, `hasValueAt`). Done cheaply: a per-series cell mask (bit 0 = some corner defined in some slot, bit 1 = all
 *   four corners defined in every slot, so the sample is certainly non-null) settles most nodes with one lookup; claims
 *   are made ONCE per range key (which higher series are in range at t) for all nodes, and only nodes in partially
 *   defined cells are re-checked per step with the real sample.
 * - Budget: nodes x steps over all instances is checked BEFORE sampling (S100BudgetError, suggestions verified with a
 *   probe of this same sampler).
 *
 * A harmonic series (`harmonicLevel.ts`) has its slots at the request's `step` and the same valued nodes in all of them, so
 * whether it has a value somewhere never needs a prediction.
 *
 * The cell masks live in a module-level WeakMap keyed by the series object (its `harmonic` object, shared by the views of
 * each request): freed with the data when it reloads.
 */

import { BboxWrap } from './bbox.js';
import { type Grib2Grid, locateGridCell, sampleGrid } from './grib2.js';
import { bracketIndex } from './gribcurrents.js';
import { LevelSeries, levelSeriesInRange, slotValue, waterLevelSeriesSample } from './gribwaterlevel.js';
import {
  PlanShape,
  S100BudgetError,
  S100NoDataError,
  S100RequestError,
  S100Suggestion,
  S100_DEFAULT_BUDGET,
  S100_DEFAULT_YIELD_MS,
  S100_MAX_STEPS,
  MAX_EPOCH_MS,
  abortError,
  columnRuns,
  rowIndexes,
  shapesSteps,
  shapesValues,
  suggestBounds,
  verifySuggestion,
  windowIndexes,
} from './s100Sample.js';
import { S100Dynamicity, S100Instance, S104Data, S104InstanceValues } from './s100Types.js';

export interface S104SampleRequest {
  box: BboxWrap;
  /** Window, epoch ms, inclusive. */
  start: number;
  end: number;
  /** Keep every stride-th node of each series' grid from its index 0 (positive integer, default 1). */
  stride?: number;
  /** The series to sample, in group order (the first has the highest priority). One datum group: never mix datums. Merged: only contributing series (a valued own node in the box and window), so they alone shadow. */
  series: readonly LevelSeries[];
  /** Instance `datasetId` of each series (`WaterLevelData.seriesIds`). */
  ids: ReadonlyMap<LevelSeries, string>;
  /** S-100 vertical datum code of the group (the file's root attribute). */
  verticalDatum: number;
  /** Merged: a higher series in `series` shadows a lower one where it has a value. False (explicit source): each series answers on its own. */
  owned: boolean;
}

export interface S104SampleCounters {
  /** Values written (non-FILL nodes). */
  samples: number;
  /** Nodes summed over instances. */
  nodes: number;
  /** nodes x steps summed over instances. */
  values: number;
  /** Distinct (plan, range key) claim passes. */
  claimPasses: number;
  /** Per-node, per-step re-checks of a partially defined cell with the real sample. */
  recheckSamples: number;
}

export interface S104SampleOptions {
  /** Max nodes x steps (default {@link S100_DEFAULT_BUDGET}). */
  budget?: number;
  /** Max ms of work between event-loop turns inside a step (default {@link S100_DEFAULT_YIELD_MS}); between steps it always yields. */
  yieldMs?: number;
  /** Abort -> the promise rejects with an `AbortError`. */
  signal?: AbortSignal;
  /** Clock in ms (default `performance.now`), for tests. */
  now?: () => number;
  counters?: S104SampleCounters;
  /** Source of the answer array (`s100Pool.ts`): `alloc(n)` = a NaN-filled `Float32Array` of length n. Never called in probe mode. */
  alloc?: (n: number) => Float32Array;
}

/** Nodes between clock checks inside a step. */
const CHUNK_NODES = 2048;

// ── Per-series caches (valued-any-slot flags, cell masks) ──

interface LevelCache {
  /** One byte per node: 1 = the node holds a value in at least one slot. */
  valued?: Uint8Array;
  /** Per cell (index j0*ni + i0 of `locateGridCell`): bit 0 = some corner defined in some slot, bit 1 = all four corners defined in every slot. */
  mask?: Uint8Array;
}

/** The only long-lived cache of this module, keyed by the series object: freed with the data when it reloads. */
const caches = new WeakMap<object, LevelCache>();
const cacheOf = (series: LevelSeries): LevelCache => {
  const key = series.harmonic ?? series;
  let c = caches.get(key);
  if (!c) caches.set(key, (c = {}));
  return c;
};

/** Node reads between two yields of a builder (a few ms of work). */
const BUILD_BLOCK = 1 << 20;

type Build<T> = Generator<void, T>;

/** Run a builder to the end without yielding to the event loop (small data, tests, direct callers). */
function runSync<T>(gen: Build<T>): T {
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
  }
}

/** An ineligible series is loaded compact: its slots hold empty value arrays and nothing is ever sampled from it. */
const hasValues = (series: LevelSeries): boolean => series.harmonic !== undefined || series.slots.some((s) => s.values.length > 0);
/** The arrays that say which nodes have a value (NaN = none): the fields of the slots, or the one mask of a harmonic series. */
const valueArrays = (series: LevelSeries): Float32Array[] => (series.harmonic ? [series.valuedMask!] : series.slots.map((s) => s.values));

function* buildValued(series: LevelSeries): Build<Uint8Array> {
  const cache = cacheOf(series);
  if (cache.valued) return cache.valued;
  if (!hasValues(series)) return new Uint8Array(0); // not cached: nothing to keep
  const n = series.grid.ni * series.grid.nj;
  const valued = new Uint8Array(n);
  for (const v of valueArrays(series)) {
    for (let k0 = 0; k0 < n; k0 += BUILD_BLOCK) {
      const k1 = Math.min(n, k0 + BUILD_BLOCK);
      for (let k = k0; k < k1; k++) if (!Number.isNaN(v[k])) valued[k] = 1;
      yield;
    }
  }
  return (cache.valued ??= valued);
}

function* buildMask(series: LevelSeries): Build<Uint8Array> {
  const cache = cacheOf(series);
  if (cache.mask) return cache.mask;
  const g = series.grid;
  const n = g.ni * g.nj;
  const any = yield* buildValued(series);
  const arrays = valueArrays(series);
  const all = new Uint8Array(n).fill(arrays.length > 0 ? 1 : 0);
  for (const v of arrays) {
    for (let k0 = 0; k0 < n; k0 += BUILD_BLOCK) {
      const k1 = Math.min(n, k0 + BUILD_BLOCK);
      for (let k = k0; k < k1; k++) if (Number.isNaN(v[k])) all[k] = 0;
      yield;
    }
  }
  const mask = new Uint8Array(n);
  const rowsPerBlock = Math.max(1, Math.floor(BUILD_BLOCK / Math.max(1, g.ni)));
  for (let j0 = 0; j0 < g.nj; j0++) {
    const j1 = Math.min(g.nj - 1, j0 + 1);
    for (let i0 = 0; i0 < g.ni; i0++) {
      const i1 = g.globalLon ? (i0 + 1) % g.ni : Math.min(g.ni - 1, i0 + 1);
      const k = [j0 * g.ni + i0, j0 * g.ni + i1, j1 * g.ni + i0, j1 * g.ni + i1];
      mask[k[0]] = any[k[0]] | any[k[1]] | any[k[2]] | any[k[3]] | ((all[k[0]] & all[k[1]] & all[k[2]] & all[k[3]]) << 1);
    }
    if ((j0 + 1) % rowsPerBlock === 0) yield;
  }
  return (cache.mask ??= mask);
}

/** The cell mask of a series, built once per loaded series from its slot arrays (synchronously: tests and small grids; the sampler builds it with yields). */
export function levelCellMask(series: LevelSeries): Uint8Array {
  return runSync(buildMask(series));
}

/**
 * Build the per-node "valued in any slot" flags of every series of the data without blocking the event loop for long
 * (`yieldTurn` runs between blocks; default one `setImmediate`). Call it before the synchronous contributor / ETag block so
 * `levelHasValueInBoxWindow` finds them cached. Idempotent. Rejects with `AbortError` when `signal` aborts (checked before each
 * series and between blocks).
 */
export async function prepareLevelSeries(
  list: readonly LevelSeries[],
  yieldTurn: () => Promise<void> = turnNow,
  signal?: AbortSignal,
): Promise<void> {
  for (const s of list) {
    if (signal?.aborted) throw abortError();
    if (!hasValues(s)) continue;
    const gen = buildValued(s);
    for (;;) {
      const r = gen.next();
      if (r.done) break;
      await yieldTurn();
      if (signal?.aborted) throw abortError();
    }
  }
}

const turnNow = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

/**
 * True only when no node of the plan (rows between `latA` and `latB`, columns at `lons`) can be inside `g`: the same
 * latitude and (wrapped) longitude tests `locateGridCell` uses, on the extent instead of every node. Conservative: false when unsure.
 */
function gridDisjointFromPlan(g: Grib2Grid, latA: number, latB: number, lons: ArrayLike<number>): boolean {
  if (g.nj <= 1 || g.ni <= 1) return false;
  const lo = Math.min(g.lat0, g.lat0 + (g.nj - 1) * g.dj);
  const hi = Math.max(g.lat0, g.lat0 + (g.nj - 1) * g.dj);
  const eps = Math.abs(g.dj) * 1e-6 + 1e-9;
  if (Math.max(latA, latB) < lo - eps || Math.min(latA, latB) > hi + eps) return true;
  if (g.globalLon) return false;
  const span = (g.ni - 1) * g.di;
  const tol = Math.abs(g.di) * 1e-6 + 1e-9;
  for (let c = 0; c < lons.length; c++) {
    const d = (((lons[c] - g.lon0) % 360) + 360) % 360;
    if (d <= span + tol || 360 - d < tol) return false;
  }
  return true;
}

// ── Planning ──

interface LevelPlan {
  series: LevelSeries;
  /** Index of the series in the request's list (its higher-priority series are the ones before it). */
  k: number;
  ks: Int32Array;
  lons: Float64Array;
  j0: number;
  jStep: number;
  rows: number;
  /** Indexes into `series.slots` inside the window. */
  slotIdx: number[];
}

const allIndexes = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const nodesOf = (p: LevelPlan): number => p.ks.length * p.rows;
/** Steps of a plan; the real number when the slots stop at the limit (`windowSteps`). */
const stepsOf = (p: LevelPlan): number =>
  p.slotIdx.length === p.series.slots.length ? (p.series.windowSteps ?? p.slotIdx.length) : p.slotIdx.length;
const shapeOf = (p: LevelPlan): PlanShape => ({ nodes: nodesOf(p), steps: stepsOf(p) });

/** Indexes into `series.slots` of the slots an instance of the series holds for a window (in it, plus both bracketing ones). */
export function levelWindowSlots(series: LevelSeries, start: number, end: number): number[] {
  return windowIndexes(series.slots, allIndexes(series.slots.length), start, end);
}

function plansFor(list: readonly LevelSeries[], box: BboxWrap, stride: number, start: number, end: number): LevelPlan[] {
  const plans: LevelPlan[] = [];
  list.forEach((series, k) => {
    const slotIdx = levelWindowSlots(series, start, end);
    if (slotIdx.length === 0) return;
    const rowIdx = rowIndexes(series.grid, box, stride);
    if (rowIdx.length === 0) return;
    for (const run of columnRuns(series.grid, box, stride)) {
      plans.push({
        series,
        k,
        ks: Int32Array.from(run, (c) => c.k),
        lons: Float64Array.from(run, (c) => c.lon),
        j0: rowIdx[0],
        jStep: stride,
        rows: rowIdx.length,
        slotIdx,
      });
    }
  });
  return plans;
}

/**
 * Would one of the nodes the sampler plans for this series (box, stride) hold a value in at least one slot of the window
 * (with its bracketing slots)? The node's OWN stored value counts, as in the written file; ownership is not considered.
 * A node that holds no value in any slot costs one byte read (the cached per-node flags, built here when `prepareLevelSeries`
 * has not run), so an all-NaN region is cheap; early exit at the first value.
 * Over budget or step cap (`/s111` checks the plan before it looks at values): answers true without scanning, so the request
 * reaches the queue and gets its 413, an empty over-budget request included (413, not 404).
 */
export function levelHasValueInBoxWindow(series: LevelSeries, box: BboxWrap, stride: number, start: number, end: number): boolean {
  const slotIdx = levelWindowSlots(series, start, end);
  if (slotIdx.length === 0) return false;
  const g = series.grid;
  const rows = rowIndexes(g, box, stride);
  if (rows.length === 0) return false;
  const runs = columnRuns(g, box, stride);
  const cols = runs.reduce((a, run) => a + run.length, 0);
  if (cols === 0) return false;
  // Not for a harmonic series: its nodes are known without scanning slots, and one without a node here must not cause a 413.
  if (!series.harmonic && (rows.length * cols * slotIdx.length > S100_DEFAULT_BUDGET || slotIdx.length > S100_MAX_STEPS)) return true;
  const valued = runSync(buildValued(series));
  for (const j of rows)
    for (const run of runs)
      for (const c of run) {
        const idx = j * g.ni + c.k;
        if (!valued[idx]) continue;
        if (series.harmonic) return true;
        for (const si of slotIdx) if (!Number.isNaN(series.slots[si].values[idx])) return true;
      }
  return false;
}

/**
 * Does a higher series that reaches `t` have a value at (lat, lon, t), as seen by `lower`? Over a harmonic series a forecast
 * must have it itself: at its own time in that slot, between two times in both (the sample would accept either one).
 */
function hasValueAt(h: LevelSeries, lower: LevelSeries, lat: number, lon: number, t: number): boolean {
  if (h.harmonic) return sampleGrid(h.grid, h.valuedMask!, lat, lon) !== null;
  if (!lower.harmonic) return waterLevelSeriesSample(h, lat, lon, t) !== null;
  const i = bracketIndex(h.slots, t);
  const slots = h.slots.slice(i, h.slots[i].time === t ? i + 1 : i + 2);
  return slots.every((s) => sampleGrid(s.grid, s.values, lat, lon) !== null);
}

/** Between forecast times further apart than this the tide is served (a missing file, two runs far apart). */
const MAX_FORECAST_GAP_MS = 6 * 3_600_000;

/**
 * Can `h` own times of the lower series at `t`? Over another forecast: in range with the loader's clamp slack. Over a
 * harmonic series only at its own times and between two that are not far apart: elsewhere it writes no value, so the tide
 * would have a hole there.
 */
const reachesTime = (h: LevelSeries, lower: LevelSeries, t: number): boolean => {
  if (h.harmonic || !lower.harmonic) return levelSeriesInRange(h, t);
  const i = bracketIndex(h.slots, t);
  if (i < 0) return false;
  const from = h.slots[i].time;
  const to = h.slots[i + 1]?.time;
  return t === from || (t > from && to !== undefined && to - from <= MAX_FORECAST_GAP_MS);
};

/** The ownership definition, per node of `lower`: does a higher series have a value at (lat, lon, t)? Slow reference of what the sampler computes. */
export function levelClaimedByHigher(higher: readonly LevelSeries[], lower: LevelSeries, lat: number, lon: number, t: number): boolean {
  return higher.some((h) => reachesTime(h, lower, t) && hasValueAt(h, lower, lat, lon, t));
}

// ── Validation and budget ──

function validate(req: S104SampleRequest, opts: S104SampleOptions): { budget: number; stride: number } {
  const budget = opts.budget ?? S100_DEFAULT_BUDGET;
  const stride = req.stride ?? 1;
  if (!Number.isInteger(stride) || stride < 1) throw new S100RequestError('stride must be a positive integer');
  if (!Number.isFinite(req.start) || !Number.isFinite(req.end) || req.start > req.end)
    throw new S100RequestError('start and end must be times with start <= end');
  if (Math.abs(req.start) > MAX_EPOCH_MS || Math.abs(req.end) > MAX_EPOCH_MS)
    throw new S100RequestError('start and end must be representable times');
  if (!Number.isFinite(budget) || budget < 1) throw new S100RequestError('budget must be positive');
  if (opts.signal?.aborted) throw abortError();
  return { budget, stride };
}

function planAll(req: S104SampleRequest, opts: S104SampleOptions) {
  const { budget, stride } = validate(req, opts);
  const plans = plansFor(req.series, req.box, stride, req.start, req.end);
  if (plans.length === 0) throw new S100NoDataError('no water-level nodes and times inside the requested box and window');
  const shapes = plans.map(shapeOf);
  const total = shapesValues(shapes);
  return { budget, stride, plans, total, steps: shapesSteps(shapes) };
}

/**
 * Cheap plan-only check (no sampling, no writing): throws {@link S100RequestError} / {@link S100NoDataError} as the sampler
 * would, else says whether the planned values (nodes x in-window slots) fit the budget and step cap. Every series passed is a
 * contributor (the route passes only those), so the first is never shadowed and a plan that passes here yields values.
 */
export function precheckS104Grid(req: S104SampleRequest, opts: S104SampleOptions = {}): { fits: boolean } {
  const p = planAll(req, opts);
  return { fits: !(p.total > p.budget || p.steps > S100_MAX_STEPS) };
}

/**
 * Sample the series of a datum group into S-104 grid instances (see the file header for the rules). Rejects with
 * {@link S100RequestError} for bad input, {@link S100NoDataError} when nothing has a value, {@link S100BudgetError} when
 * nodes x steps exceeds the budget (before any sampling) and `AbortError` when `opts.signal` aborts.
 */
export async function sampleS104Grid(req: S104SampleRequest, opts: S104SampleOptions = {}): Promise<S104Data> {
  return (await sampleLevel(req, opts, false)) as S104Data;
}

/** Drive a builder, taking a (time-sliced) turn at each of its yields. */
async function runAsync<T>(gen: Build<T>, turn: (force: boolean) => Promise<void>): Promise<T> {
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
    await turn(false);
  }
}

const OWN_NO = 0;
const OWN_YES = 1;
const OWN_TD = 2;

async function sampleLevel(req: S104SampleRequest, opts: S104SampleOptions, probe: boolean): Promise<S104Data | boolean> {
  const yieldMs = opts.yieldMs ?? S100_DEFAULT_YIELD_MS;
  const now = opts.now ?? (() => performance.now());
  const answerAlloc = opts.alloc ?? ((n: number) => new Float32Array(n).fill(NaN));
  const { budget, stride, plans, total, steps } = planAll(req, opts);
  if (total > budget || steps > S100_MAX_STEPS) {
    if (probe) throw new S100BudgetError(total, budget, {}, steps);
    const times = plans.flatMap((p) => p.slotIdx.map((i) => p.series.slots[i].time));
    const raw = suggestBounds(
      (s, e) => plansFor(req.series, req.box, s, req.start, e).map(shapeOf),
      stride,
      req.start,
      req.end,
      budget,
      times,
    );
    const probeWith = (c: S100Suggestion): Promise<boolean> =>
      sampleLevel(
        { ...req, stride: c.stride ?? stride, end: c.end ?? req.end },
        { budget, yieldMs: opts.yieldMs, signal: opts.signal, now: opts.now },
        true,
      ) as Promise<boolean>;
    const { suggestion, bound } = await verifySuggestion(raw, probeWith);
    throw new S100BudgetError(total, budget, suggestion, steps, bound);
  }

  const counters: S104SampleCounters = opts.counters ?? { samples: 0, nodes: 0, values: 0, claimPasses: 0, recheckSamples: 0 };
  Object.assign(counters, {
    samples: 0,
    nodes: plans.reduce((a, p) => a + nodesOf(p), 0),
    values: total,
    claimPasses: 0,
    recheckSamples: 0,
  });

  let lastYield = now();
  const turn = async (force: boolean): Promise<void> => {
    if (opts.signal?.aborted) throw abortError();
    if (!force && now() - lastYield < yieldMs) return;
    await new Promise<void>((r) => setImmediate(r));
    lastYield = now();
    if (opts.signal?.aborted) throw abortError();
  };

  const instances: (S100Instance & { grid: NonNullable<S100Instance['grid']> })[] = [];
  const values: S104InstanceValues[] = [];

  for (const plan of plans) {
    const { series } = plan;
    const g = series.grid;
    const cols = plan.ks.length;
    const nodes = cols * plan.rows;
    const lat = (r: number): number => g.lat0 + (plan.j0 + r * plan.jStep) * g.dj;
    const higher = req.owned ? req.series.slice(0, plan.k) : [];

    // Per higher series: how each node of this plan relates to its cells (0 never has a value, 1 always, 2 depends on slot and time).
    // `null` = a higher grid that cannot contain any node of this plan: it owns nothing here (no array, no scan).
    const stats: Array<Uint8Array | null | undefined> = [];
    const statOf = async (j: number): Promise<Uint8Array | null> => {
      let st = stats[j];
      if (st !== undefined) return st;
      const h = higher[j];
      if (gridDisjointFromPlan(h.grid, lat(0), lat(plan.rows - 1), plan.lons)) return (stats[j] = null);
      st = new Uint8Array(nodes);
      const mask = await runAsync(buildMask(h), turn);
      let work = 0;
      for (let r = 0; r < plan.rows; r++) {
        const la = lat(r);
        for (let c = 0; c < cols; c++) {
          const cell = locateGridCell(h.grid, la, plan.lons[c]);
          if (cell) {
            const m = mask[cell.j0 * h.grid.ni + cell.i0];
            st[r * cols + c] = m & 2 ? 1 : m & 1 ? 2 : 0;
          }
          if (++work >= CHUNK_NODES) {
            work = 0;
            await turn(false);
          }
        }
      }
      return (stats[j] = st);
    };

    // Claims per range key (which higher series are in range at t): one pass over all nodes, then per step only OWN_TD nodes.
    const ownByKey = new Map<string, { own: Uint8Array; inRange: number[] }>();
    const ownFor = async (t: number): Promise<{ own: Uint8Array; inRange: number[] }> => {
      const inRange: number[] = [];
      for (let j = 0; j < higher.length; j++) if (reachesTime(higher[j], series, t)) inRange.push(j);
      const key = inRange.join(',');
      let e = ownByKey.get(key);
      if (!e) {
        counters.claimPasses++;
        const own = new Uint8Array(nodes).fill(OWN_YES);
        for (const j of inRange) {
          const st = await statOf(j);
          if (!st) continue;
          for (let n = 0; n < nodes; n++) {
            if (st[n] === 1) own[n] = OWN_NO;
            else if (st[n] === 2 && own[n] === OWN_YES) own[n] = OWN_TD;
          }
          await turn(false);
        }
        ownByKey.set(key, (e = { own, inRange }));
      }
      return e;
    };

    // ONE buffer for the plan (views per step): big buffers are returned to the OS when freed, many small ones are not.
    const all = probe ? new Float32Array(0) : answerAlloc(nodes * plan.slotIdx.length);
    const times: number[] = [];
    const heights: Float32Array[] = [];
    let any = false;
    let stepNo = 0;
    for (const si of plan.slotIdx) {
      await turn(true);
      const slot = series.slots[si];
      const t = slot.time;
      const { own, inRange } = await ownFor(t);
      const step = stepNo++;
      const out = probe ? all : all.subarray(step * nodes, (step + 1) * nodes);
      let chunk = 0;
      for (let r = 0; r < plan.rows; r++) {
        const la = lat(r);
        const rowBase = (plan.j0 + r * plan.jStep) * g.ni;
        for (let c = 0; c < cols; c++) {
          const n = r * cols + c;
          let o = own[n];
          if (o === OWN_NO) continue;
          if (o === OWN_TD) {
            o = OWN_YES;
            for (const j of inRange) {
              if (stats[j]?.[n] !== 2) continue; // null = disjoint grid: owns nothing
              counters.recheckSamples++;
              if (hasValueAt(higher[j], series, la, plan.lons[c], t)) {
                o = OWN_NO;
                break;
              }
            }
            if (o === OWN_NO) continue;
          }
          const v = slotValue(slot, rowBase + plan.ks[c]);
          if (Number.isNaN(v)) continue;
          if (probe) return true;
          out[n] = v;
          counters.samples++;
          any = true;
        }
        chunk += cols;
        if (chunk >= CHUNK_NODES) {
          chunk = 0;
          await turn(false);
        }
      }
      if (!probe) {
        times.push(t);
        heights.push(out);
      }
    }
    if (probe || !any) continue; // shadowed by higher-priority series (or all land) over this series' times
    // A single node row / column has no spacing of its own: report a positive one without moving the node.
    const dLon = Math.abs(g.di * stride) || Math.abs(g.dj * stride) || 1;
    const dLat = Math.abs(g.dj * stride) || Math.abs(g.di * stride) || 1;
    instances.push({
      datasetId: req.ids.get(series)!,
      dataDynamicity: series.harmonic ? S100Dynamicity.AstronomicalPrediction : S100Dynamicity.HydrodynamicForecast,
      times,
      grid: {
        origin: [plan.lons[0], lat(0)],
        spacing: [cols > 1 ? g.di * stride : dLon, plan.rows > 1 ? g.dj * stride : dLat],
        columns: cols,
        rows: plan.rows,
      },
    });
    values.push({ heights });
  }

  if (probe) return false;
  if (instances.length === 0) throw new S100NoDataError('no water-level values inside the requested box and window');
  return { issued: Date.now(), verticalDatum: req.verticalDatum, instances, values };
}
