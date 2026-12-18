// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * S-100 change events (design: docs/s100-design.md, step 6 and subproject 7): the always-loaded CORE half.
 * A listener registry and `notify(reason)`; the snapshot / diff code (src/s100Events.ts) is imported dynamically the first
 * time a debounced run happens, so a user without a listener loads, allocates and runs nothing:
 * with no listener `notify` is one counter read (the registry, the instance id and the callbacks are allocated lazily). Deliberately not named `s100*` (the zero-cost test's "S-100 module"
 * pattern): this file imports no S-100 code at load.
 *
 * Flow: a trigger calls `notify(reason)` (download, delete, priority, reload) -> reasons accumulate and a 500 ms trailing
 * timer (unref'd, armed only while a listener exists) is re-armed on every notify, with a 2 s max wait from the first
 * pending one so a steady stream cannot starve it -> when it fires the snapshot is taken (async,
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
/** A steady stream of triggers cannot postpone the event longer than this from the first pending one. */
export const CHANGE_MAX_WAIT_MS = 2000;
/** Retry delay after a failed run (a snapshot that threw). */
const RETRY_MS = 5000;
const RETRY_MAX_MS = 300_000;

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
  /**
   * Calls `cb` once the hub holds its baseline snapshot (at once when it already does), so anything that changes after it
   * arrives as an event. Returns the remover (no call after it). Dropped, uncalled, when the plugin stops or the last
   * listener leaves, unless `opts.keep` (the in-process `onReady`): it then waits for the next held baseline, across a stop/start,
   * and goes only with its own remover.
   */
  onBaseline(cb: () => void, opts?: { keep?: boolean }): () => void;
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
  /** Max wait from the first pending notify (default 2 s). */
  maxWaitMs?: number;
  /** Logs a warning (default console.warn). */
  warn?: (msg: string) => void;
}

const newInstanceId = (): string => randomBytes(8).toString('hex');

type Listener = (event: S100ChangeEvent) => void;

export function createChangeHub(state: ApiState, isRunning: () => boolean, opts: ChangeHubOptions = {}): ChangeHub {
  const load = opts.load ?? (() => import('./s100Events.js'));
  const debounceMs = opts.debounceMs ?? CHANGE_DEBOUNCE_MS;
  const maxWaitMs = opts.maxWaitMs ?? CHANGE_MAX_WAIT_MS;
  const warn = opts.warn ?? ((m: string) => console.warn(`[signalk-tidal-currents] ${m}`));

  /** One registration per subscribe() call (a function subscribed twice is two registrations). Allocated on the first one. */
  let listeners: Map<object, Listener> | null = null;
  let stopCallbacks: Set<() => void> | null = null;
  let instance: string | null = null; // made on first read
  let seq = 0;
  /** The trailing debounce timer, and the max-wait timer started by the first pending notify. */
  let timer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  /** The armed timer is an immediate one (baseline / restart): notifies do not postpone it. */
  let immediate = false;
  let pending = new Set<S100ChangeReason>();
  /** The last snapshot (a Map built by s100Events.ts); exists only while a listener exists and the plugin runs. */
  let snapshot: Snapshot | null = null;
  let busy = false;
  /** A restart event is owed (start() with listeners). */
  let restartOwed = false;
  /** Bumped by stop and by the last unsubscribe: a run that sees a different value drops its result. */
  let epoch = 0;
  /** True only around the synchronous part of the snapshot build, where a loader's reload calls notify('reload') itself. */
  let computing = false;
  let reloadDuringRun = false;
  let runs = 0;
  let retryMs = RETRY_MS;
  let failureLogged = false;
  let baselineWaiters: Set<{ cb: () => void; active: boolean; keep: boolean }> | null = null;

  const count = (): number => listeners?.size ?? 0;

  const clearTimers = (): void => {
    if (timer) clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);
    timer = maxTimer = null;
    immediate = false;
  };

  /** Run as soon as possible (the baseline, a restart event, a retry). */
  const armNow = (delay: number): void => {
    if (busy) return; // the running run re-arms when it ends
    if (timer && immediate) return;
    clearTimers();
    immediate = true;
    timer = setTimeout(() => void run(), delay);
    timer.unref?.();
  };

  /** Trailing debounce: 500 ms after the LAST notify, at most `maxWaitMs` after the first pending one. */
  const armTrailing = (): void => {
    if (busy || (timer && immediate)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), debounceMs);
    timer.unref?.();
    if (!maxTimer) {
      maxTimer = setTimeout(() => void run(), maxWaitMs);
      maxTimer.unref?.();
    }
  };

  const emit = (event: S100ChangeEvent): void => {
    const targets = [...(listeners?.entries() ?? [])];
    queueMicrotask(() => {
      for (const [token, l] of targets) {
        if (!listeners?.has(token)) continue;
        try {
          const r = l(event) as unknown;
          // An async listener's rejection must not become an unhandledRejection.
          if (r && typeof (r as PromiseLike<unknown>).then === 'function') {
            (r as PromiseLike<unknown>).then(undefined, (e: unknown) => warn(`an S-100 change listener rejected: ${errText(e)}`));
          }
        } catch (e) {
          warn(`an S-100 change listener threw: ${errText(e)}`);
        }
      }
    });
  };

  async function run(): Promise<void> {
    clearTimers();
    if (busy || count() === 0 || !isRunning()) return;
    busy = true;
    const myEpoch = epoch;
    const reasons = pending;
    pending = new Set();
    const restart = restartOwed;
    restartOwed = false;
    let failed = false;
    runs++;
    try {
      const mod = await load();
      if (myEpoch !== epoch) return;
      // The (async) water-level read first: a reload it reports is a new trigger, not part of this run.
      // Triggers that arrived up to here are covered by the snapshot of THIS run (the level is read after them): MOVE them
      // into the run's reasons now, so any trigger during the level read (the same reason too) stays pending and arms a
      // follow-up run that reads the level again. A failed run puts them back (the catch below).
      for (const r of [...pending]) {
        if (r === 'reload') continue;
        reasons.add(r);
        pending.delete(r);
      }
      const level = await mod.loadLevel(state);
      if (myEpoch !== epoch) return;
      reloadDuringRun = false;
      computing = true;
      let next: Snapshot;
      try {
        // The current ETags come from live file stats, the water-level ones from the load signatures of the data as loaded:
        // either way the loaders must serve what the disk holds before they are read (their reloads are part of this run).
        state.refreshSources?.();
        next = mod.takeSnapshot(state, level);
      } finally {
        computing = false;
      }
      const triggered = reasons.size > 0; // before the run's own reload is added
      if (reloadDuringRun && reasons.size === 0) reasons.add('reload');
      // 'reload' means a change the plugin did not cause itself: a manager action reads the sources right after it.
      if (reasons.has('download') || reasons.has('delete') || reasons.has('priority')) reasons.delete('reload');
      const prev = snapshot;
      snapshot = next;
      retryMs = RETRY_MS;
      failureLogged = false;
      // The baseline is held: tell whoever waits for it (before any event of this run).
      const waiters = baselineWaiters;
      baselineWaiters = null;
      for (const w of waiters ?? []) {
        if (!w.active) continue;
        try {
          w.cb();
        } catch (e) {
          warn(`a baseline callback threw: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (restart) {
        // New instance: everything current as `added`, whatever the last snapshot was.
        emitEvent(new Set<S100ChangeReason>(['restart']), mod.diffSnapshots(null, next));
      } else if (prev !== null && reasons.size > 0) {
        const changes = mod.diffSnapshots(prev, next);
        if (changes.length > 0) emitEvent(reasons, changes);
      } else if (prev === null && triggered && reasons.size > 0) {
        // A trigger arrived before this first baseline was held: the baseline already includes its effect, and nothing
        // before it can be diffed. Report everything as `added`, like a restart (the consumer re-reads). Never empty.
        const all = mod.diffSnapshots(null, next);
        if (all.length > 0) emitEvent(reasons, all);
      }
    } catch (e) {
      // A run of a cancelled epoch is not a failure of the new one.
      failed = myEpoch === epoch;
      if (failed && failureLogged) warn(`S-100 change detection failed again: ${e instanceof Error ? e.message : String(e)}`);
      else warn(`S-100 change detection failed: ${errText(e)}`);
      if (failed) failureLogged = true;
      if (myEpoch === epoch) {
        // Nothing was emitted: what this run took is still owed.
        if (restart) restartOwed = true;
        for (const r of reasons) pending.add(r);
      }
    } finally {
      busy = false;
      if (count() > 0 && isRunning()) {
        // cancel() empties the state, so what is owed here always belongs to the current epoch.
        if (failed) {
          armNow(retryMs);
          retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
        } else if (restartOwed || snapshot === null)
          armNow(0); // a restart event, or the baseline a cancelled run never took
        else if (pending.size > 0) armTrailing();
      }
    }
  }

  function emitEvent(reasons: Set<S100ChangeReason>, changes: S100Change[]): void {
    seq++;
    emit({
      seq,
      instance: instanceId(),
      at: new Date().toISOString(),
      reasons: REASON_ORDER.filter((r) => reasons.has(r)),
      changes,
    });
  }

  const instanceId = (): string => (instance ??= newInstanceId());

  const cancel = (): void => {
    epoch++;
    if (baselineWaiters) for (const w of baselineWaiters) if (!w.keep) baselineWaiters.delete(w);
    retryMs = RETRY_MS;
    failureLogged = false;
    clearTimers();
    pending = new Set();
    restartOwed = false;
    snapshot = null;
  };

  return {
    notify(reason) {
      if (count() === 0) return; // the zero-cost path: nothing allocated, no timer, no import
      if (computing && reason === 'reload') {
        // Our own snapshot build made a loader reload: part of the run in progress, not a new trigger.
        reloadDuringRun = true;
        return;
      }
      if (!isRunning()) return;
      pending.add(reason);
      armTrailing();
    },
    subscribe(listener) {
      const token = {};
      (listeners ??= new Map()).set(token, listener);
      // The first listener: take the baseline (deferred, through the same serialized path).
      if (listeners.size === 1 && isRunning() && snapshot === null) armNow(0);
      return () => {
        if (!listeners?.delete(token)) return;
        if (listeners.size === 0) cancel();
      };
    },
    onStart() {
      cancel();
      instance = null; // a new id on the next read
      seq = 0;
      if (count() > 0) {
        restartOwed = true;
        armNow(0);
      }
    },
    onStop() {
      cancel();
      for (const cb of [...(stopCallbacks ?? [])]) {
        try {
          cb();
        } catch (e) {
          warn(`a stop callback threw: ${errText(e)}`);
        }
      }
    },
    onBaseline(cb, o) {
      if (snapshot !== null) {
        cb();
        return () => {};
      }
      const w = { cb, active: true, keep: o?.keep === true };
      (baselineWaiters ??= new Set()).add(w);
      return () => {
        w.active = false; // also while the callbacks are being dispatched
        baselineWaiters?.delete(w);
      };
    },
    onStopped(cb) {
      (stopCallbacks ??= new Set()).add(cb);
      return () => void stopCallbacks?.delete(cb);
    },
    get instance() {
      return instanceId();
    },
    get seq() {
      return seq;
    },
    get stats() {
      return { listeners: count(), timerArmed: timer !== null || maxTimer !== null, snapshotHeld: snapshot !== null, runs };
    },
  };
}

const errText = (e: unknown): string => (e instanceof Error ? (e.stack ?? e.message) : String(e));
