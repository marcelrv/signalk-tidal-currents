// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Auto-download sweep (issue #1, a scheduled "Update All") — re-downloads
 * every manifest install that is not opted out (`autoUpdate !== false`) AND
 * is currently stale (per `computeInstallStatus`, the same check the
 * /datasets listing uses). Only called while auto-download is switched on;
 * `autoDownload.ts` decides when (this plugin is expected to run for weeks
 * unattended on a boat).
 *
 * Safety: never starts a download that would push disk usage past 90% full
 * (same threshold the webapp's own Update-All banner warns on), and never
 * double-queues a source/region that already has a job in flight. A
 * template/forecast install has no catalog-declared size up front — its
 * PREVIOUS install's `size_bytes` is used as a same-source empirical
 * estimate (a real prior download of the exact same region, not a guess).
 */

import * as fs from 'fs';
import * as path from 'path';

import { CatalogClient } from './catalog.js';
import { CatalogDocument, isTemplateFile } from './catalogTypes.js';
import { computeInstallStatus } from './datasetStatus.js';
import { DownloadEngine, FileSelector } from './downloads.js';
import { ManifestInstall, readManifest } from './manifest.js';
import { statStorage } from './storage.js';
import { CompanionItem, plannedInstallId, planCompanions } from './waterLevelCompanions.js';

const DISK_FULL_THRESHOLD = 0.9;

export interface AutoUpdateDeps {
  catalog: CatalogClient;
  downloads: DownloadEngine;
  manifestPath: string;
  /** The plugin's single configured Data Directory. */
  dataDir: string;
  /** Live water-level settings (the scheduler passes its own); absent = the switch is off. Read only after the stale installs are handled, see the sweep. */
  waterLevel?: () => { includeWaterLevel: boolean; declined: string[] };
}

export interface AutoUpdateResult {
  started: string[];
  /** Skipped because a job for the same source/region was already queued/active — not an error, just avoids piling up duplicate jobs across sweeps. */
  skippedInFlight: string[];
  /** Skipped because starting it would push disk usage past the 90% threshold. */
  skippedDiskFull: string[];
}

/** The selector that re-selects the catalog file an install was made from (`filename` only for per-file static installs). */
function selectorOf(install: ManifestInstall): FileSelector {
  return { region_id: install.regionId, type: install.fileType, variant: install.variant, filename: install.filename };
}

/**
 * Size to reserve for a planned companion: a water-level file has no declared
 * size, so the currents install it accompanies is the stand-in (the currents
 * file of the same region is the larger one); a grid carries its catalog size.
 */
function companionSizeEstimate(item: CompanionItem, installs: ManifestInstall[], doc: CatalogDocument): number {
  if (item.selector.filename !== undefined) {
    const file = doc.sources
      .find((s) => s.id === item.sourceId)
      ?.files.find((f) => !isTemplateFile(f) && f.filename === item.selector.filename);
    return file && !isTemplateFile(file) ? file.size_bytes : 0;
  }
  return Math.max(0, ...item.forInstallIds.map((id) => installs.find((i) => i.id === id)?.size_bytes ?? 0));
}

function filesExist(install: ManifestInstall, dataDir: string): boolean {
  return install.files.every((f) => fs.existsSync(path.join(dataDir, f)));
}

/**
 * `isCancelled` is checked after the async storage scan and before every
 * start, so a sweep whose scheduler was stopped (plugin restart, which swaps
 * the engine/data dir on the shared deps object) never enqueues stale
 * candidates into the replacement engine.
 */
export async function runAutoUpdateSweep(deps: AutoUpdateDeps, isCancelled: () => boolean = () => false): Promise<AutoUpdateResult> {
  const manifest = readManifest(deps.manifestPath);
  const catalogDoc = deps.catalog.get().document;
  const result: AutoUpdateResult = { started: [], skippedInFlight: [], skippedDiskFull: [] };

  const candidates = manifest.installs.filter((install) => {
    if (install.autoUpdate === false) return false; // opted out
    const source = catalogDoc?.sources.find((s) => s.id === install.catalogSourceId);
    const status = computeInstallStatus(install, source, filesExist(install, deps.dataDir));
    return status.status === 'update-available';
  });
  // Water-level companions (8d) are planned only while the switch is on: one
  // boolean read, no extra work otherwise. They go through the same disk and
  // in-flight checks as a refresh.
  const wlSettings = deps.waterLevel?.();
  const companions: CompanionItem[] =
    wlSettings?.includeWaterLevel && catalogDoc ? planCompanions(manifest, catalogDoc, wlSettings.declined) : [];
  if (candidates.length === 0 && companions.length === 0) return result;

  const storage = await statStorage(deps.dataDir);
  let projectedUsedBytes = storage.totalBytes !== null && storage.freeBytes !== null ? storage.totalBytes - storage.freeBytes : null;

  /** True (and the projection grows) when `bytes` still fit under the disk threshold. */
  const fits = (bytes: number): boolean => {
    if (storage.totalBytes !== null && projectedUsedBytes !== null) {
      if ((projectedUsedBytes + bytes) / storage.totalBytes > DISK_FULL_THRESHOLD) return false;
      projectedUsedBytes += bytes;
    }
    return true;
  };

  for (const install of candidates) {
    if (isCancelled()) break;
    // Variant-aware: a nowcast job in flight for `bsh_currents` must not
    // block its sibling forecast+24h/+48h variants of the SAME source, which
    // are separate files with their own stale status.
    if (deps.downloads.hasInFlight(install.catalogSourceId, selectorOf(install))) {
      result.skippedInFlight.push(install.id);
      continue;
    }
    if (!fits(install.size_bytes)) {
      result.skippedDiskFull.push(install.id);
      continue;
    }
    try {
      deps.downloads.start(install.catalogSourceId, selectorOf(install));
      result.started.push(install.id);
    } catch {
      // Source removed from the catalog since install, or some other
      // start()-time validation failure — skip it, don't abort the rest of
      // the sweep over one bad candidate.
    }
  }

  for (const item of companions) {
    if (isCancelled()) break;
    const id = plannedInstallId(item, catalogDoc!);
    if (deps.downloads.hasInFlight(item.sourceId, item.selector)) {
      result.skippedInFlight.push(id);
      continue;
    }
    if (!fits(companionSizeEstimate(item, manifest.installs, catalogDoc!))) {
      result.skippedDiskFull.push(id);
      continue;
    }
    try {
      deps.downloads.start(item.sourceId, item.selector, { origin: item.origin });
      result.started.push(id);
    } catch {
      // Gone from the catalog since planning: skip it like any other bad candidate.
    }
  }

  return result;
}
