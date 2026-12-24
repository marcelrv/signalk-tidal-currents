// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The water-level data for S-100 (8b): `<dataDir>/waterlevel/` loaded with the datum of every file from the install
 * manifest (and the R1 tag of the file names) and the separation grids applied (`gribwaterlevel.ts`), plus the height
 * grids inside UTCEF files (`heightGrid.ts`) as astronomical series (`harmonicLevel.ts`).
 *
 * Never imported statically by `index.ts`, `api.ts` or any module they load at startup: the lazy holder
 * (`waterLevelHolder.ts`) imports it on the first S-100 request that asks for water level, and only when the folder
 * or a height grid exists. The load is synchronous (decode + convert), like the rest of `/coverage`; the holder keeps its result until
 * the data changes.
 */

import * as fs from 'fs';
import * as path from 'path';

import { WaterLevelData, loadWaterLevelDir } from './gribwaterlevel.js';
import { withHeightGrids } from './harmonicLevel.js';
import { HeightGridMemory, loadHeightGrids } from './heightGrid.js';
import { ManifestInstall, readManifest } from './manifest.js';
import type { HeightGridFile } from './utcef.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';

/** Load `<dataDir>/waterlevel` and the given height grids (unchanged ones from `memory`); null when neither gives any water level. */
export function loadWaterLevelStore(
  dataDir: string,
  manifestPath: string,
  heightGrids: readonly HeightGridFile[] = [],
  memory: HeightGridMemory = { grids: [], warnings: [], unread: [] },
): WaterLevelData | null {
  const dir = path.join(dataDir, WATERLEVEL_DIR);
  const installs = manifestPath ? readManifest(manifestPath).installs : [];
  const forecast = fs.existsSync(dir) ? loadForecast(dir, installs) : null;
  const warnings: string[] = [];
  const reported = memory.warnings;
  const grids = loadHeightGrids(dataDir, heightGrids, warnings, memory);
  for (const w of warnings) if (!reported.includes(w)) console.warn(`[signalk-tidal-currents] ${w}`); // nothing else reports them
  if (!forecast && grids.length === 0) return null;
  const base = forecast ?? {
    dir,
    files: [],
    series: [],
    seriesIds: new Map(),
    groups: [],
    datumGrids: [],
    fileSigs: new Map(),
    warnings: [],
  };
  return withHeightGrids({ ...base, warnings: [...base.warnings, ...warnings] }, grids, installs);
}

function loadForecast(dir: string, installs: readonly ManifestInstall[]): WaterLevelData | null {
  return loadWaterLevelDir(dir, {
    installs,
    // Series that are not eligible are only listed by /coverage: drop their values, keep which nodes have any.
    compactIneligible: true,
  });
}
