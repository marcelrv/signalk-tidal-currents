// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The message protocol between `s100Writer.ts` (parent) and
 * `s100WriterChild.ts`. Types and constants only, so the parent can import it
 * without running the child's code (which reacts to `process.send`).
 */

import type { S100Grid, S111Data } from './s100Types.js';

/** Result chunks are at most this big (what libuv hands out per read), and this many may sit unread in the parent. */
export const CHUNK_BYTES = 65_536;
export const CHUNK_WINDOW = 4;

/** Everything about a job except the big arrays, which follow as raw bytes on the data pipe (see `inputSegments`). */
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
 * The data pipe (stdio fd 4) carries the job's arrays as raw little-endian
 * bytes, no framing, in the order of {@link inputSegments}; and, back, the file
 * bytes. The IPC channel carries only these small control messages.
 */
export type ToChild =
  /** `inputBytes`: how many bytes will follow on the data pipe. */
  | { type: 'job'; id: number; header: JobHeader; inputBytes: number }
  /** All input bytes have been written to the pipe. */
  | { type: 'run'; id: number };

/** Child to parent. After `start`, `size` file bytes follow on the data pipe. `error.code`: `unavailable` = the package or its WASM cannot load; `input` = the data is wrong; `error` = anything else. The parent replaces the child after any error. */
export type FromChild =
  { type: 'start'; id: number; size: number } | { type: 'error'; id: number; code: 'unavailable' | 'input' | 'error'; message: string };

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

/** The order in which a job's arrays go over the data pipe: per instance the station coordinates, then each quantity, step by step. */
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
