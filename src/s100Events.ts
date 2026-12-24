// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * S-100 change events, the lazily loaded half (the registry, `notify` and the debounce are in src/changeEvents.ts, which
 * imports this module dynamically on the first debounced run, i.e. only once somebody listens).
 *
 * A snapshot is a Map keyed `${quantity}|${id}|${depth}` -> { etag, rank, extent }, built by `coverageSnapshot`
 * (src/s100Coverage.ts: box-independent, no node counting). `diffSnapshots` turns two of them into the events' `changes`:
 *  - added / removed: the key is only in one of them;
 *  - updated: the entry's ETag changed (a rank change that comes with it is part of the same change);
 *  - reranked: same ETag, but the entry's place in the order moved relative to the other entries present in both
 *    snapshots (a priority or stack reorder leaves every source ETag alone). Adding or removing an entry shifts absolute
 *    ranks without reordering anything: that is not a rerank.
 */

import type { S100Change, S100ChangeBbox } from './changeEvents.js';
import { CURRENTS_API_PROVIDER_ID } from './currentsApi.js';
import { CoverageSnapshotEntry, coverageSnapshot, unionArcs } from './s100Coverage.js';
import type { WaterLevelData } from './gribwaterlevel.js';
import type { ApiState } from './api.js';

export interface SnapshotItem {
  quantity: 'current' | 'waterLevel';
  id: string;
  depth: CoverageSnapshotEntry['depth'];
  etag: string;
  rank: number;
  extent: S100ChangeBbox;
}
export type Snapshot = Map<string, SnapshotItem>;

export const snapshotKey = (e: Pick<CoverageSnapshotEntry, 'quantity' | 'id' | 'depth'>): string =>
  `${e.quantity}|${e.id}|${e.depth ? e.depth.depth : 'surface'}`;

/** The current state as a snapshot (insertion order = priority order). */
export function takeSnapshot(state: ApiState, level: WaterLevelData | null = null): Snapshot {
  const out: Snapshot = new Map();
  for (const e of coverageSnapshot(state, level)) out.set(snapshotKey(e), { ...e });
  return out;
}

/** Holders whose failure was already logged (one line per holder, not per run). */
const loggedFailures = new WeakSet<object>();

/**
 * The loaded water-level data for a snapshot (the async part, kept apart so the caller can tell a reload the holder
 * reports while it loads from one its own synchronous snapshot build causes). The holder is only asked here, i.e. only
 * once somebody listens. A load that fails (or no water-level data) leaves water level out: logged once, never thrown.
 */
export async function loadLevel(state: ApiState): Promise<WaterLevelData | null> {
  const holder = state.waterLevel;
  if (!holder) return null;
  try {
    // The holder takes its height grids from the UTCEF source, which has a throttle of its own.
    state.utcef?.invalidate();
    state.utcef?.get();
    holder.refresh?.(); // a hand change in the water-level files is seen now, not after the throttle
    return await holder.get();
  } catch (e) {
    if (!loggedFailures.has(holder)) {
      loggedFailures.add(holder);
      console.warn(
        `[${CURRENTS_API_PROVIDER_ID}] water level could not be loaded, left out of the change events: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
      );
    }
    return null;
  }
}

/** The snapshot of the plugin's current state, water level included. */
export async function snapshotNow(state: ApiState): Promise<Snapshot> {
  return takeSnapshot(state, await loadLevel(state));
}

/** Longitude width of an extent in degrees (west > east crosses +-180; -180..180 is the full circle). */
const widthOf = (b: S100ChangeBbox): number => (b.west <= b.east ? b.east - b.west : b.east + 360 - b.west);

/** The smallest extent that covers both; the whole longitude range when they cannot be told apart from it. */
export function unionExtent(a: S100ChangeBbox, b: S100ChangeBbox): S100ChangeBbox {
  const lon = unionArcs([
    { start: a.west, width: widthOf(a) },
    { start: b.west, width: widthOf(b) },
  ]) ?? { west: -180, east: 180 };
  return { west: lon.west, south: Math.min(a.south, b.south), east: lon.east, north: Math.max(a.north, b.north) };
}

/** `changes` that turn `prev` into `next` (`prev` null = nothing before: everything is `added`). Empty = nothing to report. */
export function diffSnapshots(prev: Snapshot | null, next: Snapshot): S100Change[] {
  const before: Snapshot = prev ?? new Map();
  // Place of each entry among the entries both snapshots have, in each snapshot's order.
  const placeBefore = new Map<string, number>();
  const placeNow = new Map<string, number>();
  for (const k of before.keys()) if (next.has(k)) placeBefore.set(k, placeBefore.size);
  for (const k of next.keys()) if (before.has(k)) placeNow.set(k, placeNow.size);

  const changes: S100Change[] = [];
  for (const [k, n] of next) {
    const o = before.get(k);
    const base = { id: n.id, quantity: n.quantity, depth: n.depth };
    if (!o) {
      changes.push({ ...base, change: 'added', etag: n.etag, rank: n.rank, bbox: { ...n.extent } });
    } else if (o.etag !== n.etag) {
      changes.push({ ...base, change: 'updated', etag: n.etag, rank: n.rank, bbox: unionExtent(o.extent, n.extent) });
    } else if (placeBefore.get(k) !== placeNow.get(k)) {
      changes.push({ ...base, change: 'reranked', etag: n.etag, rank: n.rank, bbox: { ...n.extent } });
    }
  }
  for (const [k, o] of before) {
    if (!next.has(k))
      changes.push({ id: o.id, quantity: o.quantity, depth: o.depth, change: 'removed', etag: null, rank: null, bbox: { ...o.extent } });
  }
  return changes;
}
