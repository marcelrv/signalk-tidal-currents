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
 *   with NaN corners dropped). Done cheaply: a per-series cell mask (bit 0 = some corner defined in some slot, bit 1 = all
 *   four corners defined in every slot, so the sample is certainly non-null) settles most nodes with one lookup; claims
 *   are made ONCE per range key (which higher series are in range at t) for all nodes, and only nodes in partially
 *   defined cells are re-checked per step with the real sample.
 * - Budget: nodes x steps over all instances is checked BEFORE sampling (S100BudgetError, suggestions verified with a
 *   probe of this same sampler).
 *
 * The cell masks live in a module-level WeakMap keyed by the series object: freed with the data when it reloads.
 */

import { BboxWrap } from './bbox.js';
import { locateGridCell } from './grib2.js';
import { LevelSeries, levelSeriesInRange, waterLevelSeriesSample } from './gribwaterlevel.js';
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
  /** The series to sample, in group order (the first has the highest priority). One datum group: never mix datums. */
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

// ── Cell masks ──

/** Per series: bit 0 = some corner of the cell is defined in some slot, bit 1 = all four corners are defined in every slot. */
const cellMasks = new WeakMap<LevelSeries, Uint8Array>();

/** The cell mask of a series (index j0*ni + i0 of `locateGridCell`), built once per loaded series from its slot arrays. */
export function levelCellMask(series: LevelSeries): Uint8Array {
  let mask = cellMasks.get(series);
  if (mask) return mask;
  const g = series.grid;
  const n = g.ni * g.nj;
  const any = new Uint8Array(n);
  const all = new Uint8Array(n).fill(series.slots.length > 0 ? 1 : 0);
  for (const slot of series.slots) {
    const v = slot.values;
    for (let k = 0; k < n; k++) {
      if (Number.isNaN(v[k])) all[k] = 0;
      else any[k] = 1;
    }
  }
  mask = new Uint8Array(n);
  for (let j0 = 0; j0 < g.nj; j0++) {
    const j1 = Math.min(g.nj - 1, j0 + 1);
    for (let i0 = 0; i0 < g.ni; i0++) {
      const i1 = g.globalLon ? (i0 + 1) % g.ni : Math.min(g.ni - 1, i0 + 1);
      const k = [j0 * g.ni + i0, j0 * g.ni + i1, j1 * g.ni + i0, j1 * g.ni + i1];
      mask[k[0]] = any[k[0]] | any[k[1]] | any[k[2]] | any[k[3]] | ((all[k[0]] & all[k[1]] & all[k[2]] & all[k[3]]) << 1);
    }
  }
  cellMasks.set(series, mask);
  return mask;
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
const shapeOf = (p: LevelPlan): PlanShape => ({ nodes: nodesOf(p), steps: p.slotIdx.length });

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
 * Early exit at the first value; at most nodes x window slots.
 */
export function levelHasValueInBoxWindow(series: LevelSeries, box: BboxWrap, stride: number, start: number, end: number): boolean {
  const slotIdx = levelWindowSlots(series, start, end);
  if (slotIdx.length === 0) return false;
  const g = series.grid;
  const rows = rowIndexes(g, box, stride);
  if (rows.length === 0) return false;
  const runs = columnRuns(g, box, stride);
  for (const j of rows)
    for (const run of runs)
      for (const c of run) {
        const idx = j * g.ni + c.k;
        for (const si of slotIdx) if (!Number.isNaN(series.slots[si].values[idx])) return true;
      }
  return false;
}

/** The ownership definition, per node: does a higher series have a value at (lat, lon, t)? Slow reference of what the sampler computes. */
export function levelClaimedByHigher(higher: readonly LevelSeries[], lat: number, lon: number, t: number): boolean {
  return higher.some((h) => levelSeriesInRange(h, t) && waterLevelSeriesSample(h, lat, lon, t) !== null);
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
 * would, else says whether the planned values (nodes x in-window slots) fit the budget and step cap. Ownership-dependent
 * emptiness (every node shadowed, all land) is only known by sampling and is not checked.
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
    const stats: Array<Uint8Array | undefined> = [];
    const statOf = async (j: number): Promise<Uint8Array> => {
      let st = stats[j];
      if (st) return st;
      st = new Uint8Array(nodes);
      const h = higher[j];
      const mask = levelCellMask(h);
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
      for (let j = 0; j < higher.length; j++) if (levelSeriesInRange(higher[j], t)) inRange.push(j);
      const key = inRange.join(',');
      let e = ownByKey.get(key);
      if (!e) {
        counters.claimPasses++;
        const own = new Uint8Array(nodes).fill(OWN_YES);
        for (const j of inRange) {
          const st = await statOf(j);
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
              if (stats[j]![n] !== 2) continue;
              counters.recheckSamples++;
              if (waterLevelSeriesSample(higher[j], la, plan.lons[c], t) !== null) {
                o = OWN_NO;
                break;
              }
            }
            if (o === OWN_NO) continue;
          }
          const v = slot.values[rowBase + plan.ks[c]];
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
      dataDynamicity: S100Dynamicity.HydrodynamicForecast,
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
