// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The message protocol between `s100Writer.ts` (parent) and
 * `s100WriterChild.ts`. Types and constants only, so the parent can import it
 * without running the child's code (which reacts to `process.send`).
 */

import type { S100Grid, S111Data } from './s100Types.js';

/** Result chunks are at most this big (one reused buffer in the parent). */
export const CHUNK_BYTES = 65_536;
/** A job's private temp directory is `<tmp>/signalk-tidal-s100-XXXXXX`, holding these two files. */
export const DIR_PREFIX = 'signalk-tidal-s100-';
export const IN_FILE = 'in.bin';
export const OUT_FILE = 'out.bin';

/** Everything about a job except the big arrays, which are in the job's input file (see `inputSegments`). */
export type JobHeader = {
  issued: number;
  instances: { datasetId: string; dataDynamicity: number; times: number[]; grid?: S100Grid; stations?: number }[];
} & (
  | {
      kind: 's111';
      layout: 'grid' | 'stations';
      depth?: S111Data['depth'];
      opts: { precision?: { speed?: number; direction?: number } | null };
    }
  | { kind: 's104'; verticalDatum: number; opts: { precision?: number | null } }
);
export type Quantity = 'speeds' | 'directions' | 'heights';

/**
 * The input file (`IN_FILE` in the job's directory) holds the job's arrays as
 * raw little-endian bytes, no framing, in the order of {@link inputSegments};
 * the child writes the HDF5 bytes to `OUT_FILE`. The IPC channel carries only
 * these small control messages.
 */
export type ToChild = { type: 'job'; id: number; header: JobHeader; dir: string; inputBytes: number };

/** Child to parent. `done`: `OUT_FILE` holds `size` bytes. `error.code`: `unavailable` = the package or its WASM cannot load; `input` = the data is wrong; `error` = anything else. The parent replaces the child after any error. */
export type FromChild =
  { type: 'done'; id: number; size: number } | { type: 'error'; id: number; code: 'unavailable' | 'input' | 'error'; message: string };

export interface InputSegment {
  instance: number;
  /** `longitude` / `latitude` (Float64, one per station) or a value quantity (Float32, one per node, one segment per step). */
  what: 'longitude' | 'latitude' | Quantity;
  step: number;
  /** Element count. */
  length: number;
  bytesPerElement: 4 | 8;
}

export const quantitiesOf = (kind: JobHeader['kind']): Quantity[] => (kind === 's111' ? ['speeds', 'directions'] : ['heights']);

/** The order in which a job's arrays are written to the input file: per instance the station coordinates, then each quantity, step by step. */
export function* inputSegments(header: JobHeader): Generator<InputSegment> {
  for (let instance = 0; instance < header.instances.length; instance++) {
    const inst = header.instances[instance];
    if (inst.stations !== undefined) {
      yield { instance, what: 'longitude', step: 0, length: inst.stations, bytesPerElement: 8 };
      yield { instance, what: 'latitude', step: 0, length: inst.stations, bytesPerElement: 8 };
    }
    const nodes = inst.grid ? inst.grid.columns * inst.grid.rows : (inst.stations ?? 0);
    for (const what of quantitiesOf(header.kind)) {
      for (let step = 0; step < inst.times.length; step++) yield { instance, what, step, length: nodes, bytesPerElement: 4 };
    }
  }
}
