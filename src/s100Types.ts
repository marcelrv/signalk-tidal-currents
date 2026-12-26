// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The plugin-side shape of an S-111 / S-104 answer, between the sampling
 * engine (`s100Sample.ts`, which fills it from the resolver) and the writer
 * writer (`s100Writer.ts`, which copies it to a child process in small
 * messages, where `@dirkwa/s-100` encodes it). Plain data and typed arrays
 * only, so it survives structured clone. Deliberately free of any import from `@dirkwa/s-100`:
 * the writer is an optional dependency loaded on first use, and nothing that
 * runs for a user who never asks for S-100 may pull it in.
 *
 * Maps one-to-one onto the writer's `SurfaceCurrentFile` / `WaterLevelFile`:
 * one {@link S100Instance} per feature instance (one per data source), each
 * on its own grid or at its own stations, with its own times. One answer
 * holds grid instances or station instances, never both (the data coding
 * format is a container attribute in S-100 Part 10c).
 */

import { RESERVED_SOURCE_ID } from './catalogTypes.js';

/**
 * Dataset id of the legacy (OpenCPN/XTide) harmonic stations when the stack has no harmonic entry or its first harmonic entry has a reserved id: the one id
 * `/coverage` lists and the station sampler labels (and accepts as `source=`) them with.
 */
/**
 * A stack dataset id the selector vocabulary owns (`merged`, `grib:` / `utcef:` / `legacy:` labels; a manifest from an older
 * plugin may still carry one): it cannot be selected and `/coverage` does not list it. `orphan:` ids are the plugin's own and stay.
 */
export const isUnselectableSourceId = (id: string | undefined): boolean =>
  id !== undefined && RESERVED_SOURCE_ID.test(id) && !id.startsWith('orphan:');

export const LEGACY_HARMONIC_ID = 'legacy:harmonic';

/**
 * The id the legacy harmonic stations are labelled with. The legacy stations are answered by the FIRST stack harmonic
 * entry (the resolver keeps only the first harmonic layer), so that entry names them: its dataset id, unless it is a
 * reserved one (an old manifest's `merged`, `grib:...`; `orphan:` ids are the plugin's own and stay), else
 * `legacy:harmonic`. A later harmonic entry never names them. Shared by /coverage and the sampler so both agree.
 */
export function legacyHarmonicLabel(snapshot: ReadonlyArray<{ stack?: unknown; type?: string; datasetId?: string }>): string {
  const id = snapshot.find((l) => l.stack && l.type === 'harmonic' && l.datasetId !== undefined)?.datasetId;
  if (id === undefined || (RESERVED_SOURCE_ID.test(id) && !id.startsWith('orphan:'))) return LEGACY_HARMONIC_ID;
  return id;
}

/** S-100 Part 10c `dataDynamicity` values used here. */
export const S100Dynamicity = {
  /** Harmonic prediction (UTCEF, legacy stations). */
  AstronomicalPrediction: 2,
  /** Model forecast (GRIB). */
  HydrodynamicForecast: 5,
} as const;
export type S100Dynamicity = (typeof S100Dynamicity)[keyof typeof S100Dynamicity];

/**
 * A regular lon/lat grid. Nodes run row by row from the south-west node
 * (index = row * columns + column), as the writer and the S-100 reader
 * expect. Longitudes in [-180, 180]; a source grid crossing ±180° becomes
 * two instances, one each side.
 */
export interface S100Grid {
  /** Longitude and latitude of the south-west node, degrees. */
  origin: [number, number];
  /** Degrees between nodes, east and north; both > 0. */
  spacing: [number, number];
  columns: number;
  rows: number;
}

/** Fixed stations, one entry per station, in value order. Longitudes in [-180, 180]: an antimeridian station is 180, or -180 for a plain box that starts at -180 and stops short of 180 (the box decides the sign). */
export interface S100Stations {
  longitude: Float64Array;
  latitude: Float64Array;
  /** The plugin's station ids, same order (not written to the file; for tests and diagnostics). */
  ids: string[];
}

interface InstanceBase {
  /** The dataset that answers this instance (`datasetIdOfClaim`), e.g. an install id or `orphan:grib:<file>`. */
  datasetId: string;
  dataDynamicity: S100Dynamicity;
  /** Epoch ms per time step, strictly increasing, whole seconds. */
  times: number[];
}

/** One feature instance: on a grid or at stations, never both. */
export type S100Instance = InstanceBase & ({ grid: S100Grid; stations?: undefined } | { stations: S100Stations; grid?: undefined });

/**
 * S-111 values of one instance: one array per time, `nodes` long each; NaN = no value (FILL).
 *
 * The step arrays may be VIEWS (`subarray`) on one shared buffer per quantity
 * (the samplers allocate nodes x times once: while glibc's mmap threshold is
 * still low a big buffer goes back to the OS when freed, many small ones do
 * not). Consumers must respect `byteOffset` / `length` and must not keep a
 * single step beyond the answer (it pins the whole buffer). The writer writes
 * each step view to a temp file straight from this memory (no serialization,
 * no copy of the backing buffer); do not push a big buffer through an IPC
 * message or a pipe: that raises glibc's mmap threshold or leaves a high-water
 * mark, and the freed memory then stays in the plugin's heap (see
 * docs/s100-bench.md, "Writer").
 *
 * When the sampler got an `alloc` from an answer pool (`s100Pool.ts`), the step arrays are views into pooled memory
 * and become invalid once the lease is released.
 */
export interface S111InstanceValues {
  /** Knots, >= 0. */
  speeds: Float32Array[];
  /** Degrees true the current flows towards, [0, 360). */
  directions: Float32Array[];
}

/** S-104 values of one instance: metres above the answer's vertical datum, one array per time; NaN = no value. */
export interface S104InstanceValues {
  heights: Float32Array[];
}

/** A complete S-111 answer, ready for the writer. */
export interface S111Data {
  /** Epoch ms the answer was issued (generation time). */
  issued: number;
  /**
   * The water the currents describe. One depth per file (a root attribute in S-111), so sources with
   * different depths are a file-split constraint, like `verticalDatum` in S-104. Default: 0 m below
   * mean sea level (datum 3), i.e. surface values; `layerAverage` would claim a layer mean.
   */
  depth?: { kind: 'heightOrDepth'; depth: number; verticalDatum: number } | { kind: 'layerAverage'; thickness: number };
  layout: 'grid' | 'stations';
  instances: S100Instance[];
  /** Same order and length as `instances`. */
  values: S111InstanceValues[];
}

/** A complete S-104 answer, ready for the writer. Grid only; one vertical datum per file. */
export interface S104Data {
  issued: number;
  /** S-100 vertical datum code (23 = LAT, 44 = BSCD2000, 12 = MLLW, 24 = LWD, 3 = MSL). */
  verticalDatum: number;
  instances: (S100Instance & { grid: S100Grid })[];
  values: S104InstanceValues[];
}

/**
 * Max time steps of one instance, whatever the value budget says: one station at
 * 1 s steps stays inside 4 M values yet means millions of views, event-loop turns
 * and timestamps, and the writer's header (which travels over IPC) must stay small.
 * 20,000 allows 96 h at 1 min and 7 d at 30 min. The samplers refuse above it and
 * the writer rejects an instance with more times.
 */
export const S100_MAX_STEPS = 20_000;

/**
 * S-100 producer code of the files this plugin writes: the 4 characters after the product number in a dataset file
 * name (`111TCSK_…`, `104TCSK_…`), per S-100 Part 17-4.3.
 */
export const S100_PRODUCER_CODE = 'TCSK';

/**
 * A slug for an S-100 dataset file name: upper case `A-Z 0-9`, other runs become one `_`, no leading or trailing `_`
 * (the characters the S-100WG harmonised naming allows after the producer code).
 */
export const s100NameSlug = (s: string): string =>
  s
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/** Writer options with the defaults from docs/s100-design.md. */
export const S111_PRECISION = { speed: 0.01, direction: 1 } as const;
export const S104_PRECISION = 0.01;

/** Number of nodes of an instance (grid columns × rows, or stations). */
export function instanceNodes(i: S100Instance): number {
  return i.grid ? i.grid.columns * i.grid.rows : i.stations.longitude.length;
}
