// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The explicit `source=<id>` selection of the S-100 samplers (`sampleS111Grid`, `sampleS111Stations`) and of the `/s111`
 * ETag, in ONE place so they accept and resolve exactly the same ids: a stack dataset id, `grib:<file>`, `utcef:<file>`,
 * `orphan:...` (a stack id), and the legacy stations label (`legacy:harmonic`, or the first harmonic stack entry's id).
 * Pure: reads the resolve context, throws nothing; the samplers turn an `error` into their `S100RequestError`.
 */

import { gribSubsetSeries } from './gribcurrents.js';
import type { CtxLayer, ResolveCtx } from './resolve.js';
import { LEGACY_HARMONIC_ID, isUnselectableSourceId, legacyHarmonicLabel } from './s100Types.js';

export type S100SourceLayout = 'grid' | 'stations';

/** An explicit source resolved for one layout. */
export type ExplicitSource =
  /** `layers`: the layers the grid sampler answers from (empty = no data in the box). */
  | { kind: 'grib'; layers: CtxLayer[] }
  /** `files`: the dataset-relative UTCEF files whose stations are served. */
  | { kind: 'utcef'; files: ReadonlySet<string> }
  | { kind: 'legacy' };

export interface ExplicitSourceError {
  /** Same wording the samplers have always used. */
  error: string;
  /** `unknown`: no such id; `layout`: it exists but is served as the other layout; `nodata`: it has nothing in the box. */
  reason: 'unknown' | 'layout' | 'nodata';
}

/**
 * The strict-subset series of one unstacked GRIB file (`gribSubsetSeries` reuses the canonical series when the file is the
 * whole series), built once per loaded GRIB data snapshot: the ETag step, the pre-check, the job and the budget probes
 * share it whatever resolve context they hold, and it is freed with the data.
 */
const subsets = new WeakMap<object, Map<string, ReturnType<typeof gribSubsetSeries>>>();
function subsetOf(ctx: ResolveCtx, file: string): ReturnType<typeof gribSubsetSeries> {
  const data = ctx.grib!;
  let m = subsets.get(data);
  if (!m) subsets.set(data, (m = new Map()));
  let s = m.get(file);
  if (!s) m.set(file, (s = gribSubsetSeries(data, new Set([file]))));
  return s;
}

/** Resolve `source` (not `merged`) against `ctx` for `layout`. */
export function selectExplicitSource(ctx: ResolveCtx, source: string, layout: S100SourceLayout): ExplicitSource | ExplicitSourceError {
  // A reserved-id stack entry (an older manifest) is not selectable, as in /coverage: the label branches below handle the id.
  const named = ctx.snapshot.find((l) => l.datasetId === source && !isUnselectableSourceId(l.datasetId));
  if (layout === 'grid') {
    let layers: CtxLayer[];
    if (named) {
      if (named.type !== 'grib2')
        return { error: `source '${source}' is not a GRIB dataset (only GRIB is sampled here)`, reason: 'layout' };
      layers = ctx.layers.filter((l) => l.type === 'grib2' && l.datasetId === source);
    } else if (source.startsWith('grib:') && source.length > 5) {
      // An unstacked file, as `/coverage` lists it: `grib:<dataset-relative file>`. Served as its own layer over just that file.
      const file = source.slice(5);
      if (!ctx.grib || !ctx.fullLayers.some((l) => l.type === 'grib2' && !l.stack) || !ctx.grib.series.some((s) => s.files.includes(file)))
        return { error: `unknown source '${source}'`, reason: 'unknown' };
      const fallback = ctx.layers.find((l) => l.type === 'grib2' && !l.stack);
      layers = fallback ? [{ ...fallback, datasetId: source, files: new Set([file]), series: subsetOf(ctx, file) }] : [];
    } else if (source.startsWith('utcef:') || source === LEGACY_HARMONIC_ID) {
      return { error: `source '${source}' is not a GRIB dataset (only GRIB is sampled here)`, reason: 'layout' };
    } else return { error: `unknown source '${source}'`, reason: 'unknown' };
    if (layers.length === 0) return { error: `source '${source}' has no data in the requested box`, reason: 'nodata' };
    return { kind: 'grib', layers };
  }

  if (named) {
    if (named.type === 'grib2') return { error: `source '${source}' is a GRIB dataset: it is served as layout=grid`, reason: 'layout' };
    if (named.type === 'utcef') return { kind: 'utcef', files: named.files ?? new Set() };
    if (source === legacyHarmonicLabel(ctx.snapshot)) return { kind: 'legacy' };
    return { error: `unknown source '${source}'`, reason: 'unknown' }; // only the id `/coverage` lists names the legacy stations
  }
  if (source === LEGACY_HARMONIC_ID && source === legacyHarmonicLabel(ctx.snapshot)) return { kind: 'legacy' }; // no harmonic stack entry, or a reserved-id first one
  if (source.startsWith('utcef:') && source.length > 6 && ctx.utcef?.currentStations.some((st) => st.file === source.slice(6)))
    return { kind: 'utcef', files: new Set([source.slice(6)]) }; // an unstacked file, as `/coverage` lists it
  if (source.startsWith('grib:')) return { error: `source '${source}' is a GRIB dataset: it is served as layout=grid`, reason: 'layout' };
  return { error: `unknown source '${source}'`, reason: 'unknown' };
}
