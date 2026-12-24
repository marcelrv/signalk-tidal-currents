// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Lazy holder of the water-level data (8b): the only thing plugin state keeps for water level. It imports no loader
 * code statically; `get()` imports `waterLevelStore.js` on the first call that finds a `waterlevel/` folder or a UTCEF
 * file with a height grid (noted by the UTCEF source, see `HeightGridRef`), so a user without water-level data pays one
 * `fs.existsSync` per S-100 request and nothing at startup.
 *
 * One in-flight load is shared by concurrent callers. `invalidate()` (a download finished, a dataset was deleted)
 * drops the result: the next `get()` reloads, and a load that was still running is not kept (its callers get what
 * they asked for, nobody after them does). A failed load is not cached.
 *
 * Files dropped in or replaced by hand are noticed too: at most every `WATER_LEVEL_CHECK_MS`, and only when an S-100
 * caller asks, `get()` compares a stamp of the folder (relative names, sizes and mtimes of its GRIB files, with
 * `datum/`, the manifest's size and mtime, and the UTCEF files with a height grid) with the one the kept result was
 * loaded under. A height grid that could not be read (a file error, not a faulty grid) is tried as often, whatever
 * `refresh()` asks, and loaded again only once the file can be read. Unchanged grids are not read again.
 */

import * as fs from 'fs';
import * as path from 'path';

import { GRIB_EXT_RE } from './gribcurrents.js';
import type { WaterLevelData } from './gribwaterlevel.js';
import type { HeightGridMemory } from './heightGrid.js';
import { HeightGridFile, listDataFilesRecursive } from './utcef.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';

export interface WaterLevelHolder {
  /** The loaded water-level data; null when there is no `waterlevel/` folder and no height grid, or nothing usable in them. */
  get(): Promise<WaterLevelData | null>;
  invalidate(): void;
  /**
   * Makes the next `get()` compare the folder with what was loaded NOW instead of waiting for the throttle (a reload only
   * when it changed; unlike `invalidate()`, which forces one).
   */
  refresh?(): void;
}

type StoreModule = {
  loadWaterLevelStore(
    dataDir: string,
    manifestPath: string,
    heightGrids?: readonly HeightGridFile[],
    memory?: HeightGridMemory,
  ): WaterLevelData | null;
};

/** How often a kept result is checked against the folder, ms. */
export const WATER_LEVEL_CHECK_MS = 60_000;

export function createWaterLevelHolder(
  dataDir: string,
  manifestPath: string,
  importStore: () => Promise<StoreModule> = () => import('./waterLevelStore.js'),
  now: () => number = Date.now,
  /** S-100 change events: called when the data changed under a kept result (a stamp change, or folder and height grids went away), NOT on `invalidate()`. */
  onReload?: () => void,
  /** The UTCEF files that hold a height grid now (`UtcefData.heightGrids`). */
  heightGrids: () => readonly HeightGridFile[] = () => [],
): WaterLevelHolder {
  const dir = path.join(dataDir, WATERLEVEL_DIR);
  let pending: Promise<WaterLevelData | null> | null = null;
  let stamp = '';
  let checkedAt = -Infinity;
  /** get() has seen no folder and no height grid: when it shows up later, subscribers are told (a hand-created folder). */
  let seenAbsent = false;
  /** The last load failed: the next one that succeeds is reported, so subscribers see what came back. */
  let failedBefore = false;
  const noGrids = (): HeightGridMemory => ({ grids: [], warnings: [], unread: [] });
  let memory = noGrids();
  let triedAt = -Infinity;
  /** Reads all of it: a file on a bad card can open and still fail to read, and a reload costs far more (all forecasts). */
  const readable = (file: string): boolean => {
    try {
      fs.readFileSync(path.join(dataDir, file));
      return true;
    } catch {
      return false;
    }
  };

  const stat = (p: string): string => {
    try {
      const st = fs.statSync(p);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return 'gone';
    }
  };
  const stampOf = (grids: readonly HeightGridFile[]): string =>
    [
      stat(manifestPath || path.join(dataDir, 'install-manifest.json')),
      ...listDataFilesRecursive(dir, GRIB_EXT_RE).map((f) => `${f}:${stat(path.join(dir, f))}`),
      ...grids.map((g) => `utcef:${g.file}:${g.sig}`),
    ].join('|');

  return {
    get() {
      const grids = heightGrids();
      if (!fs.existsSync(dir) && grids.length === 0) {
        if (pending) onReload?.();
        seenAbsent = true;
        pending = null; // the data went away: forget what was loaded from it
        memory = noGrids();
        return Promise.resolve(null);
      }
      const t = now();
      if (pending && t - checkedAt >= WATER_LEVEL_CHECK_MS) {
        checkedAt = t;
        if (stampOf(grids) !== stamp) {
          pending = null;
          onReload?.();
        }
      }
      if (pending && memory.unread.length > 0 && t - triedAt >= WATER_LEVEL_CHECK_MS) {
        triedAt = t;
        if (memory.unread.some(readable)) {
          pending = null;
          onReload?.();
        }
      }
      if (pending) return pending;
      if (seenAbsent) {
        seenAbsent = false;
        onReload?.(); // data appeared after get() saw none (not the first load, not invalidate())
      }
      checkedAt = t;
      triedAt = t;
      stamp = stampOf(grids); // before the load: a change during it shows at the next check
      const mine: Promise<WaterLevelData | null> = importStore().then((m) => m.loadWaterLevelStore(dataDir, manifestPath, grids, memory));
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
