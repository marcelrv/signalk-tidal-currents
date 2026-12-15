// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Bounding boxes that may cross the antimeridian (west > east), for the S-100
 * routes. `/grid` and `/stations` keep their own strict `parseBbox`
 * (west < east); nothing there calls this module.
 *
 * A crossing box is handled as two plain boxes, `[west, 180]` and
 * `[-180, east]`, so everything downstream (the resolver's layer pre-filter,
 * the cell indexes) keeps working on boxes that never wrap.
 */

import type { ApiState } from './api.js';
import { CtxLayer, CtxOptions, ResolveCtx, createResolveCtx } from './resolve.js';

export interface Box {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface BboxWrap extends Box {
  /** True when west > east: the box runs east across ±180°. */
  crosses: boolean;
  /** One box, or two for a crossing box (`[west,180]` then `[-180,east]`); longitudes within -180..180, west < east in each. */
  parts: Box[];
}

/** Normalise a longitude to [-180, 180) (180 -> -180). */
export function normalizeLon(lon: number): number {
  if (lon >= -180 && lon < 180) return lon; // exact for values already in range
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/**
 * Parse `west,south,east,north`. `west > east` is a box crossing ±180°.
 * Longitudes must be within [-180, 180], latitudes within [-90, 90],
 * south < north, and west != east (±180 are the same meridian: a west edge
 * of 180 is read as -180, an east edge of -180 as 180). The full world is `-180,-90,180,90`.
 * Returns the box, or `{ error }` with a message for a 400 answer.
 */
export function parseBboxWrap(raw: string): BboxWrap | { error: string } {
  const tokens = String(raw ?? '').split(',');
  const nums = tokens.map((t) => (t.trim() === '' ? NaN : Number(t)));
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) return { error: 'bbox must be "west,south,east,north"' };
  const [west, south, east, north] = nums;
  if (west < -180 || west > 180 || east < -180 || east > 180) return { error: 'bbox longitudes must be between -180 and 180' };
  if (south < -90 || south > 90 || north < -90 || north > 90) return { error: 'bbox latitudes must be between -90 and 90' };
  if (south >= north) return { error: 'bbox must have south < north' };
  if (west === east || (west === 180 && east === -180))
    return { error: 'bbox must have west != east (use -180,south,180,north for all longitudes)' };
  if (west < east) {
    return { west, south, east, north, crosses: false, parts: [{ west, south, east, north }] };
  }
  // west > east: crossing. A west edge of 180 is the -180 meridian (no wrap), and an east edge of -180 is 180.
  if (west === 180) return { west: -180, south, east, north, crosses: false, parts: [{ west: -180, south, east, north }] };
  if (east === -180) return { west, south, east: 180, north, crosses: false, parts: [{ west, south, east: 180, north }] };
  return {
    west,
    south,
    east,
    north,
    crosses: true,
    parts: [
      { west, south, east: 180, north },
      { west: -180, south, east, north },
    ],
  };
}

/** Which element of the snapshot a context layer came from: stack layers by their file set (unique object), type-rank layers by type. */
const layerKey = (l: CtxLayer): object | string => l.files ?? l.type;

/**
 * The resolve context for a (possibly crossing) box. A plain box is exactly
 * `createResolveCtx(state, maxKm, { bbox })`. A crossing box builds that
 * context for each part, so each part prunes with its own extent test, and
 * keeps a layer when it can reach either part: `layers` is the union in
 * priority order (a GRIB layer keeps the union of its series that reach
 * either part). `fullLayers` and the rest are those of an unpruned context,
 * so position-independent decisions (`ownWin`) are unaffected.
 */
export function createResolveCtxForBox(
  state: ApiState,
  maxStationKm: number,
  box: BboxWrap,
  opts: Pick<CtxOptions, 'legacy'> = {},
): ResolveCtx {
  const ctxs = box.parts.map((bbox) => createResolveCtx(state, maxStationKm, { ...opts, bbox }));
  const first = ctxs[0];
  if (ctxs.length === 1) return first;
  const layers: CtxLayer[] = [];
  for (const full of first.fullLayers) {
    const key = layerKey(full);
    const hits = ctxs.map((c) => c.layers.find((l) => layerKey(l) === key)).filter((l): l is CtxLayer => l !== undefined);
    if (hits.length === 0) continue;
    if (!full.series) {
      layers.push(hits[0]);
      continue;
    }
    const keep = new Set(hits.flatMap((h) => h.series!));
    const series = full.series.filter((s) => keep.has(s));
    layers.push(series.length === full.series.length ? full : { ...full, series });
  }
  return { ...first, layers };
}
