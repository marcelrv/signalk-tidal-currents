// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The message protocol between `s100Writer.ts` (parent) and
 * `s100WriterChild.ts`. Types and constants only, so the parent can import it
 * without running the child's code (which reacts to `process.send`).
 */

import type { S100Grid, S111Data } from './s100Types.js';

/** Floats per `values` message (64 KB); station coordinates per message (32 KB per array). */
export const VALUES_PIECE = 16_384;
export const STATIONS_PIECE = 4_096;
/** Result chunk size, and how many chunks the child may have sent without an ack. */
export const CHUNK_BYTES = 65_536;
export const CHUNK_WINDOW = 4;

/** Everything about a job except the big arrays, which follow as small `stations` / `values` messages. */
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

/** Parent to child. All messages are small (well under 128 KB) on purpose: see `s100Writer.ts`. */
export type ToChild =
  | { type: 'job'; id: number; header: JobHeader }
  | { type: 'stations'; id: number; instance: number; offset: number; longitude: Float64Array; latitude: Float64Array }
  | { type: 'values'; id: number; instance: number; quantity: Quantity; step: number; offset: number; data: Float32Array }
  | { type: 'run'; id: number }
  /** One result chunk has been taken by the consumer; the child may send another. */
  | { type: 'ack'; id: number };

/** Child to parent. `error.code`: `unavailable` = the package or its WASM cannot load; `input` = the data is wrong (the child stays usable); `error` = anything else (the parent replaces the child). */
export type FromChild =
  | { type: 'start'; id: number; size: number }
  | { type: 'chunk'; id: number; bytes: Uint8Array }
  | { type: 'end'; id: number }
  | { type: 'error'; id: number; code: 'unavailable' | 'input' | 'error'; message: string };
