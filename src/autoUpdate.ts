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
import { CatalogDocument, StaticCatalogFile, isTemplateFile } from './catalogTypes.js';
import { computeInstallStatus } from './datasetStatus.js';
import { DownloadEngine, FileSelector } from './downloads.js';
import { ManifestInstall, readManifest } from './manifest.js';
import { DiskBudget, createDiskBudget } from './storage.js';
import {
  CompanionItem,
  companionSizeEstimate,
  plannedInstallId,
  planCompanions,
  planMissingGrids,
  reconcileDatumDeps,
} from './waterLevelCompanions.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';

export interface AutoUpdateDeps {
  catalog: CatalogClient;
  downloads: DownloadEngine;
  manifestPath: string;
  /** The plugin's single configured Data Directory. */
  dataDir: string;
  /** Live water-level settings (the scheduler passes its own); absent = the switch is off. Read once per sweep, before the disk scan, to plan companions. */
  /** The plugin-wide disk budget (shared with the companion start paths); absent = a private one for this sweep. */
  diskBudget?: DiskBudget;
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

/** A grid is refreshed to the file the catalog lists now (its size may differ from the installed copy); anything else keeps the install's size. */
function refreshSize(install: ManifestInstall, doc: CatalogDocument | null): number {
  if (install.type !== 'grib2-datum-separation' || install.filename === undefined) return install.size_bytes;
  const file = doc?.sources
    .find((s) => s.id === install.catalogSourceId)
    ?.files.find((f): f is StaticCatalogFile => !isTemplateFile(f) && f.filename === install.filename);
  return file && Number.isFinite(file.size_bytes) ? file.size_bytes : install.size_bytes;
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
  // Everything below belongs to the instance that started the sweep: `deps` is the live state, whose engine and
  // data dir change on a restart. Both are captured here and checked before every start.
  const engine = deps.downloads;
  const dataDir = deps.dataDir;
  const stale = () => isCancelled() || deps.downloads !== engine || deps.dataDir !== dataDir;
  const catalogDoc = deps.catalog.get().document;
  // A water level whose conversion moved to a grid that is already installed lists that grid (cheap: only with a waterlevel/ folder).
  if (catalogDoc && fs.existsSync(path.join(dataDir, WATERLEVEL_DIR))) reconcileDatumDeps(deps, catalogDoc);
  const manifest = readManifest(deps.manifestPath);
  const result: AutoUpdateResult = { started: [], skippedInFlight: [], skippedDiskFull: [] };

  const candidates = manifest.installs.filter((install) => {
    if (install.autoUpdate === false) return false; // opted out
    const source = catalogDoc?.sources.find((s) => s.id === install.catalogSourceId);
    const status = computeInstallStatus(install, source, filesExist(install, deps.dataDir));
    // A datum grid whose file is gone (status error) is refreshed too: the water level using it cannot convert without it.
    return status.status === 'update-available' || (status.status === 'error' && install.type === 'grib2-datum-separation');
  });
  // Water-level companions (8d) are planned only while the switch is on: one
  // boolean read, no extra work otherwise. They go through the same disk and
  // in-flight checks as a refresh.
  const wlSettings = deps.waterLevel?.();
  // Missing grids of water-level files that already exist are repaired either way (nothing to plan without any).
  const companions: CompanionItem[] = !catalogDoc
    ? []
    : wlSettings?.includeWaterLevel
      ? planCompanions(manifest, catalogDoc, wlSettings.declined)
      : planMissingGrids(manifest, catalogDoc);
  if (candidates.length === 0 && companions.length === 0) return result;

  const gate = await (deps.diskBudget ?? createDiskBudget(dataDir)).open();
  const fits = (bytes: number) => gate.fits(bytes);

  for (const install of candidates) {
    if (stale()) break;
    // The install may have been deleted, or opted out, while earlier jobs were started.
    const current = readManifest(deps.manifestPath).installs.find((i) => i.id === install.id);
    if (!current || current.autoUpdate === false) continue;
    // Variant-aware: a nowcast job in flight for `bsh_currents` must not
    // block its sibling forecast+24h/+48h variants of the SAME source, which
    // are separate files with their own stale status.
    if (engine.hasInFlight(install.catalogSourceId, selectorOf(install))) {
      result.skippedInFlight.push(install.id);
      continue;
    }
    const need = refreshSize(install, catalogDoc);
    if (!fits(need)) {
      result.skippedDiskFull.push(install.id);
      continue;
    }
    try {
      const job = engine.start(install.catalogSourceId, selectorOf(install), { refresh: true });
      gate.hold(job.id, need);
      result.started.push(install.id);
    } catch {
      // Source removed from the catalog since install, or some other
      // start()-time validation failure — skip it, don't abort the rest of
      // the sweep over one bad candidate.
    }
  }

  const startedIds = new Set(result.started);
  for (const item of companions) {
    if (stale()) break;
    // The switch may have gone off while the disk was scanned or earlier starts ran: then only the repair of
    // grids for water levels that already exist goes on (it never depended on the switch).
    const live = deps.waterLevel?.();
    const switchedOff = wlSettings?.includeWaterLevel === true && !live?.includeWaterLevel;
    const id = plannedInstallId(item, catalogDoc!);
    // Installed state, declined state and the parents, all live: the plan predates the disk scan and earlier starts.
    const liveIds = new Set(readManifest(deps.manifestPath).installs.map((i) => i.id));
    if (liveIds.has(id)) continue;
    if (item.origin === 'companion' && (switchedOff || live?.declined.includes(id))) continue;
    if (item.origin === 'companion' && !item.forInstallIds.some((f) => liveIds.has(f))) continue;
    // A grid is only useful next to its water-level file: skip it when that
    // file was skipped or failed to start in this pass (it is planned again
    // with the file). A file already in flight starts its own grid when done.
    if (item.origin === 'dependency' && !item.forInstallIds.some((f) => liveIds.has(f) || (!switchedOff && startedIds.has(f)))) continue;
    if (engine.hasInFlight(item.sourceId, item.selector)) {
      result.skippedInFlight.push(id);
      continue;
    }
    if (!fits(companionSizeEstimate(item, manifest.installs, catalogDoc!))) {
      result.skippedDiskFull.push(id);
      continue;
    }
    try {
      const job = engine.start(item.sourceId, item.selector, { origin: item.origin });
      gate.hold(job.id, companionSizeEstimate(item, manifest.installs, catalogDoc!));
      result.started.push(id);
      startedIds.add(id);
    } catch {
      // Gone from the catalog since planning: skip it like any other bad candidate.
    }
  }

  return result;
}
