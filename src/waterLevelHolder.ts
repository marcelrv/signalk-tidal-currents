// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Lazy holder of the water-level data (8b): the only thing plugin state keeps for water level. It imports no loader
 * code statically; `get()` imports `waterLevelStore.js` on the first call that finds a `waterlevel/` folder, so a
 * user without water-level files pays one `fs.existsSync` per S-100 request and nothing at startup.
 *
 * One in-flight load is shared by concurrent callers. `invalidate()` (a download finished, a dataset was deleted)
 * drops the result: the next `get()` reloads, and a load that was still running is not kept (its callers get what
 * they asked for, nobody after them does). A failed load is not cached.
 *
 * Files dropped in or replaced by hand are noticed too: at most every `WATER_LEVEL_CHECK_MS`, and only when an S-100
 * caller asks, `get()` compares a stamp of the folder (relative names, sizes and mtimes of its GRIB files, with
 * `datum/`, and the manifest's size and mtime) with the one the kept result was loaded under.
 */

import * as fs from 'fs';
import * as path from 'path';

import { GRIB_EXT_RE } from './gribcurrents.js';
import type { WaterLevelData } from './gribwaterlevel.js';
import { listDataFilesRecursive } from './utcef.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';

export interface WaterLevelHolder {
  /** The loaded water-level data; null when there is no `waterlevel/` folder or no water-level field in it. */
  get(): Promise<WaterLevelData | null>;
  invalidate(): void;
  /**
   * Makes the next `get()` compare the folder with what was loaded NOW instead of waiting for the throttle (a reload only
   * when it changed; unlike `invalidate()`, which forces one).
   */
  refresh?(): void;
}

type StoreModule = { loadWaterLevelStore(dataDir: string, manifestPath: string): WaterLevelData | null };

/** How often a kept result is checked against the folder, ms. */
export const WATER_LEVEL_CHECK_MS = 60_000;

export function createWaterLevelHolder(
  dataDir: string,
  manifestPath: string,
  importStore: () => Promise<StoreModule> = () => import('./waterLevelStore.js'),
  now: () => number = Date.now,
  /** S-100 change events: called when the folder changed under a kept result (a stamp change, or the folder went away), NOT on `invalidate()`. */
  onReload?: () => void,
): WaterLevelHolder {
  const dir = path.join(dataDir, WATERLEVEL_DIR);
  let pending: Promise<WaterLevelData | null> | null = null;
  let stamp = '';
  let checkedAt = -Infinity;
  /** get() has seen the folder missing: when it shows up later, subscribers are told (a hand-created folder). */
  let seenAbsent = false;
  /** The last load failed: the next one that succeeds is reported, so subscribers see what came back. */
  let failedBefore = false;

  const stat = (p: string): string => {
    try {
      const st = fs.statSync(p);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return 'gone';
    }
  };
  const stampOf = (): string =>
    [
      stat(manifestPath || path.join(dataDir, 'install-manifest.json')),
      ...listDataFilesRecursive(dir, GRIB_EXT_RE).map((f) => `${f}:${stat(path.join(dir, f))}`),
    ].join('|');

  return {
    get() {
      if (!fs.existsSync(dir)) {
        if (pending) onReload?.();
        seenAbsent = true;
        pending = null; // the folder went away: forget what was loaded from it
        return Promise.resolve(null);
      }
      const t = now();
      if (pending && t - checkedAt >= WATER_LEVEL_CHECK_MS) {
        checkedAt = t;
        if (stampOf() !== stamp) {
          pending = null;
          onReload?.();
        }
      }
      if (pending) return pending;
      if (seenAbsent) {
        seenAbsent = false;
        onReload?.(); // the folder appeared after get() saw it missing (not the first load, not invalidate())
      }
      checkedAt = t;
      stamp = stampOf(); // before the load: a change during it shows at the next check
      const mine: Promise<WaterLevelData | null> = importStore().then((m) => m.loadWaterLevelStore(dataDir, manifestPath));
      pending = mine;
      mine.then(
        () => {
          if (failedBefore) {
            failedBefore = false;
            onReload?.();
          }
        },
        () => {
          failedBefore = true;
          if (pending === mine) pending = null;
        },
      );
      return mine;
    },
    invalidate() {
      pending = null;
    },
    refresh() {
      checkedAt = -Infinity;
    },
  };
}
