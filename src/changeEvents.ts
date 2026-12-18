// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * S-100 change events (design: docs/s100-design.md, step 6 and subproject 7): the always-loaded CORE half.
 * A listener registry and `notify(reason)`; the snapshot / diff code (src/s100Events.ts) is imported dynamically the first
 * time a debounced run happens, so a user without a listener loads, allocates and runs nothing:
 * with no listener `notify` is one `Set.size` read. Deliberately not named `s100*` (the zero-cost test's "S-100 module"
 * pattern): this file imports no S-100 code at load.
 *
 * Flow: a trigger calls `notify(reason)` (download, delete, priority, reload) -> reasons accumulate and a 500 ms trailing
 * one-shot timer (unref'd, armed only while a listener exists) is (re)armed -> when it fires the snapshot is taken (async,
 * off the caller's stack: it may run the loaders' synchronous reload), diffed against the last one, and ONE event is
 * handed to the listeners, each in its own microtask and try/catch. An empty diff emits nothing. Runs are serialized: a
 * notify during a run re-arms the debounce for after it.
 */

import { randomBytes } from 'node:crypto';

import type { ApiState } from './api.js';

export type S100ChangeReason = 'download' | 'delete' | 'priority' | 'reload' | 'restart';

/** The depth of a current entry: metres below datum 3 (MSL); `null` = surface values. Same shape as `/coverage`. */
export interface S100ChangeDepth {
  kind: 'heightOrDepth';
  depth: number;
  verticalDatum: 3;
}

/** A box in degrees, longitudes -180..180; `west > east` = a box running east across +-180. */
export interface S100ChangeBbox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** One entry of the data that changed, keyed (quantity, id, depth) like the `/coverage` entries. */
export interface S100Change {
  /** = `/coverage` `sources[].id`. */
  id: string;
  /** `waterLevel` entries rank after the currents. */
  quantity: 'current' | 'waterLevel';
  depth: S100ChangeDepth | null;
  change: 'added' | 'updated' | 'removed' | 'reranked';
  /** = that entry's `/coverage` `sources[].etag` now; null when removed. */
  etag: string | null;
  /** Position now in the box-independent listing (priority order); null when removed. */
  rank: number | null;
  /** Area affected: old ∪ new on update, old on remove, new on add and rerank; `west > east` crosses +-180; null = everything. */
  bbox: S100ChangeBbox | null;
}

/** What `tidalCurrentsS100.onChange` listeners and `GET /s100/events` deliver: the same JSON. */
export interface S100ChangeEvent {
  /** +1 per emitted event, per plugin instance (resets to 0 when `instance` changes). */
  seq: number;
  /** Random id per plugin start(): a different value means a consumer must resync everything. */
  instance: string;
  /** ISO time the event was made. */
  at: string;
  /** The union of the triggers coalesced into this event. */
  reasons: S100ChangeReason[];
  changes: S100Change[];
}

/** Debounce window: coalesces multi-file downloads and rapid priority drags into one event. */
export const CHANGE_DEBOUNCE_MS = 500;

const REASON_ORDER: S100ChangeReason[] = ['restart', 'download', 'delete', 'priority', 'reload'];

/** The module behind the dynamic import (types only here, so no S-100 code loads with this file). */
export type S100EventsModule = typeof import('./s100Events.js');
type Snapshot = import('./s100Events.js').Snapshot;

export interface ChangeHub {
  /** Called by every trigger. With no listener (or a stopped plugin) it returns at once. */
  notify(reason: S100ChangeReason): void;
  /** Registers a listener; the returned function removes it (idempotent). */
  subscribe(listener: (event: S100ChangeEvent) => void): () => void;
  /** The plugin start()ed: new `instance`, seq 0, and (when listeners exist) one 'restart' event listing everything current. */
  onStart(): void;
  /** The plugin stop()ped: pending work is dropped, the snapshot freed; listeners stay registered; stop callbacks run. */
  onStop(): void;
  /** Registers a callback for stop() (the SSE connections end themselves with it); returns the remover. */
  onStopped(cb: () => void): () => void;
  readonly instance: string;
  /** Sequence number of the last emitted event (0 = none yet). */
  readonly seq: number;
  /** Test/diagnostic view. */
  readonly stats: { listeners: number; timerArmed: boolean; snapshotHeld: boolean; runs: number };
}

export interface ChangeHubOptions {
  /** Defaults to a dynamic `import('./s100Events.js')`. */
  load?: () => Promise<S100EventsModule>;
  debounceMs?: number;
  /** Logs a warning (default console.warn). */
  warn?: (msg: string) => void;
}

const newInstanceId = (): string => randomBytes(8).toString('hex');

export function createChangeHub(state: ApiState, isRunning: () => boolean, opts: ChangeHubOptions = {}): ChangeHub {
  const load = opts.load ?? (() => import('./s100Events.js'));
  const debounceMs = opts.debounceMs ?? CHANGE_DEBOUNCE_MS;
  const warn = opts.warn ?? ((m: string) => console.warn(`[signalk-tidal-currents] ${m}`));

  const listeners = new Set<(event: S100ChangeEvent) => void>();
  const stopCallbacks = new Set<() => void>();
  let instance = newInstanceId();
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending = new Set<S100ChangeReason>();
  /** The last snapshot (a Map built by s100Events.ts); exists only while a listener exists and the plugin runs. */
  let snapshot: Snapshot | null = null;
  let busy = false;
  /** A restart event is owed (start() with listeners). */
  let restartOwed = false;
  /** Bumped by stop and by the last unsubscribe: a run that sees a different value drops its result. */
  let epoch = 0;
  /** True only around the snapshot build, where a loader's reload calls notify('reload') itself. */
  let computing = false;
  let reloadDuringRun = false;
  let runs = 0;

  const arm = (delay: number): void => {
    if (timer || busy) return; // busy: the run re-arms when it ends if anything is pending
    timer = setTimeout(() => void run(), delay);
    timer.unref?.();
  };

  const emit = (event: S100ChangeEvent): void => {
    const targets = [...listeners];
    queueMicrotask(() => {
      for (const l of targets) {
        if (!listeners.has(l)) continue;
        try {
          l(event);
        } catch (e) {
          warn(`an S-100 change listener threw: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        }
      }
    });
  };

  async function run(): Promise<void> {
    timer = null;
    if (busy || listeners.size === 0 || !isRunning()) return;
    busy = true;
    const myEpoch = epoch;
    const reasons = pending;
    pending = new Set();
    const restart = restartOwed;
    restartOwed = false;
    runs++;
    try {
      const mod = await load();
      if (myEpoch !== epoch) return;
      reloadDuringRun = false;
      computing = true;
      let next: Snapshot;
      try {
        next = await mod.snapshotNow(state);
      } finally {
        computing = false;
      }
      if (reloadDuringRun && reasons.size === 0) reasons.add('reload');
      if (myEpoch !== epoch) return;
      const prev = snapshot;
      snapshot = next;
      if (restart) {
        // New instance: everything current as `added`, whatever the last snapshot was.
        emitEvent(new Set<S100ChangeReason>(['restart']), mod.diffSnapshots(null, next));
      } else if (prev !== null && reasons.size > 0) {
        const changes = mod.diffSnapshots(prev, next);
        if (changes.length > 0) emitEvent(reasons, changes);
      }
      // prev === null: this run was the baseline; whatever triggered before it is in it by definition.
    } catch (e) {
      warn(`S-100 change detection failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    } finally {
      busy = false;
      // cancel() empties `pending` / `restartOwed`, so what is left here always belongs to the current epoch.
      if (listeners.size > 0 && isRunning() && (pending.size > 0 || restartOwed)) arm(debounceMs);
    }
  }

  function emitEvent(reasons: Set<S100ChangeReason>, changes: S100Change[]): void {
    seq++;
    emit({
      seq,
      instance,
      at: new Date().toISOString(),
      reasons: REASON_ORDER.filter((r) => reasons.has(r)),
      changes,
    });
  }

  const cancel = (): void => {
    epoch++;
    if (timer) clearTimeout(timer);
    timer = null;
    pending = new Set();
    restartOwed = false;
    snapshot = null;
  };

  return {
    notify(reason) {
      if (listeners.size === 0) return; // the zero-cost path: nothing allocated, no timer, no import
      if (computing && reason === 'reload') {
        // Our own snapshot build made a loader reload: part of the run in progress, not a new trigger.
        reloadDuringRun = true;
        return;
      }
      if (!isRunning()) return;
      pending.add(reason);
      arm(debounceMs);
    },
    subscribe(listener) {
      listeners.add(listener);
      // The first listener: take the baseline (deferred, through the same serialized path).
      if (listeners.size === 1 && isRunning() && snapshot === null) arm(0);
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) cancel();
      };
    },
    onStart() {
      cancel();
      instance = newInstanceId();
      seq = 0;
      if (listeners.size > 0) {
        restartOwed = true;
        arm(0);
      }
    },
    onStop() {
      cancel();
      for (const cb of [...stopCallbacks]) {
        try {
          cb();
        } catch (e) {
          warn(`a stop callback threw: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    },
    onStopped(cb) {
      stopCallbacks.add(cb);
      return () => void stopCallbacks.delete(cb);
    },
    get instance() {
      return instance;
    },
    get seq() {
      return seq;
    },
    get stats() {
      return { listeners: listeners.size, timerArmed: timer !== null, snapshotHeld: snapshot !== null, runs };
    },
  };
}
