// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * The water-level data for S-100 (8b): `<dataDir>/waterlevel/` loaded with the datum of every file from the install
 * manifest (and the R1 tag of the file names) and the separation grids applied (`gribwaterlevel.ts`).
 *
 * Never imported statically by `index.ts`, `api.ts` or any module they load at startup: the lazy holder
 * (`waterLevelHolder.ts`) imports it on the first S-100 request that asks for water level, and only when the folder
 * exists. The load is synchronous (decode + convert), like the rest of `/coverage`; the holder keeps its result until
 * the data changes.
 */

import * as fs from 'fs';
import * as path from 'path';

import { WaterLevelData, loadWaterLevelDir } from './gribwaterlevel.js';
import { readManifest } from './manifest.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';

/** Load `<dataDir>/waterlevel`; null when the folder is absent or holds no water-level field. */
export function loadWaterLevelStore(dataDir: string, manifestPath: string): WaterLevelData | null {
  const dir = path.join(dataDir, WATERLEVEL_DIR);
  if (!fs.existsSync(dir)) return null;
  return loadWaterLevelDir(dir, {
    installs: manifestPath ? readManifest(manifestPath).installs : [],
    // Series that are not eligible are only listed by /coverage: drop their values, keep which nodes have any.
    compactIneligible: true,
  });
}
