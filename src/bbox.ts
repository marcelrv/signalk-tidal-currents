// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Bounding boxes that may cross the antimeridian (west > east), for the S-100
 * routes. `/grid` and `/stations` keep their own `parseBbox` (api.ts), which
 * reads such a box as `east + 360`; nothing there calls this module.
 *
 * A crossing box is handled as two plain boxes, `[west, 180]` and
 * `[-180, east]`, so everything downstream (the resolver's layer pre-filter,
 * the cell indexes) keeps working on boxes that never wrap.
 */

import type { ApiState } from './api.js';
import { CtxOptions, ResolveCtx, createResolveCtx } from './resolve.js';

export interface Box {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface BboxWrap extends Box {
  /** True when the box runs east across ±180° (west > east); false for a plain box, including a west edge of 180 (read as -180) or an east edge of -180 (read as 180). */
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
export function parseBboxWrap(raw: unknown): BboxWrap | { error: string } {
  if (typeof raw !== 'string') return { error: 'bbox must be "west,south,east,north"' }; // e.g. a repeated query parameter
  const tokens = raw.split(',');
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

/** The box as the resolver's extent filter reads it: a crossing box has `east + 360`. */
export function resolverBbox(box: BboxWrap): Box {
  return { west: box.west, south: box.south, east: box.crosses ? box.east + 360 : box.east, north: box.north };
}

/**
 * The resolve context for a (possibly crossing) box: ONE `createResolveCtx`
 * call. The resolver's 10-degree extent buckets wrap modulo 360, so a
 * crossing box is passed as `east + 360` (west..east+360 spans less than 360
 * degrees) and keeps exactly the layers that reach either side. A plain box is
 * `createResolveCtx(state, maxKm, { bbox })` unchanged.
 */
export function createResolveCtxForBox(
  state: ApiState,
  maxStationKm: number,
  box: BboxWrap,
  opts: Pick<CtxOptions, 'legacy'> = {},
): ResolveCtx {
  return createResolveCtx(state, maxStationKm, { ...opts, bbox: resolverBbox(box) });
}
