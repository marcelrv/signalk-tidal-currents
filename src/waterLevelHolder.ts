// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Lazy holder of the water-level data (8b): the only thing plugin state keeps for water level. It imports no loader
 * code statically; `get()` imports `waterLevelStore.js` on the first call that finds a `waterlevel/` folder, so a
 * user without water-level files pays one `fs.existsSync` per S-100 request and nothing at startup.
 *
 * One in-flight load is shared by concurrent callers. `invalidate()` (a download finished, a dataset was deleted)
 * drops the result: the next `get()` reloads. A failed load is not cached.
 */

import * as fs from 'fs';
import * as path from 'path';

import type { WaterLevelData } from './gribwaterlevel.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';

export interface WaterLevelHolder {
  /** The loaded water-level data; null when there is no `waterlevel/` folder or no water-level field in it. */
  get(): Promise<WaterLevelData | null>;
  invalidate(): void;
}

type StoreModule = { loadWaterLevelStore(dataDir: string, manifestPath: string): WaterLevelData | null };

export function createWaterLevelHolder(
  dataDir: string,
  manifestPath: string,
  importStore: () => Promise<StoreModule> = () => import('./waterLevelStore.js'),
): WaterLevelHolder {
  let pending: Promise<WaterLevelData | null> | null = null;
  return {
    get() {
      if (!fs.existsSync(path.join(dataDir, WATERLEVEL_DIR))) {
        pending = null; // the folder went away: forget what was loaded from it
        return Promise.resolve(null);
      }
      if (pending) return pending;
      const mine: Promise<WaterLevelData | null> = importStore().then((m) => m.loadWaterLevelStore(dataDir, manifestPath));
      pending = mine;
      mine.catch(() => {
        if (pending === mine) pending = null;
      });
      return mine;
    },
    invalidate() {
      pending = null;
    },
  };
}
