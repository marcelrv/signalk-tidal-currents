// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Water-level companions (8d): with `includeWaterLevel` on, the S-104 water
 * level of every installed currents region is downloaded next to it, removed
 * with it, and its datum-separation grid (when the level needs one) is kept
 * while any water-level install lists it.
 *
 * Everything that decides is pure (`companionEligibility`, `planCompanions`,
 * `planCascade`) and takes the manifest and the catalog document as plain
 * arguments, so it costs nothing until a caller asks. The glue below (start
 * the planned jobs, react to a finished job) reads the manifest only when
 * there is something to decide. Matching is by the catalog's explicit links
 * only (`currents_source_id` + `currents_region_id`); nothing is guessed.
 */

import * as fs from 'fs';
import * as path from 'path';

import { CatalogClient } from './catalog.js';
import { CatalogDocument, CatalogSource, DatumConversion, StaticCatalogFile, TemplateCatalogFile, isTemplateFile } from './catalogTypes.js';
import { DownloadEngine, DownloadJob, FileSelector, templateInstallId } from './downloads.js';
import { InstallManifest, InstallOrigin, ManifestInstall, readManifest, writeManifestAtomic } from './manifest.js';
import { DiskBudget, createDiskBudget } from './storage.js';
import { ConversionCandidate, WATERLEVEL_DIR, resolveServedDatum } from './waterLevelDatum.js';

export interface CompanionEligibility {
  eligible: boolean;
  /** The file's own datum and method (resolved by the catalog validator). */
  datum: string;
  method: string;
  /** S-100 vertical datum code the served data will carry (the converted one when `via` is set); null when not eligible. */
  s100VerticalDatum: number | null;
  /** Set when the file is eligible only through a separation grid. */
  via?: { toDatum: string; gridSourceId: string; gridFilename: string };
  /** Why it is not eligible. */
  reason?: string;
}

export interface CompanionItem {
  sourceId: string;
  selector: FileSelector;
  origin: Exclude<InstallOrigin, 'user'>;
  /** The installs that make this one needed: the currents installs of a companion, the water-level install of a grid. */
  forInstallIds: string[];
}

export { templateInstallId };

/** Install id of one separation grid (installed per file). */
export function separationInstallId(sourceId: string, filename: string): string {
  return `${sourceId}:${filename}`;
}

/** The would-be install id of the template file a `POST /downloads` selector picks, or null when it does not pick exactly one. */
export function selectedTemplateInstallId(source: CatalogSource, selector: FileSelector): string | null {
  // No region: the engine takes the only template file of the source (and refuses when there are several).
  const matches = source.files
    .filter(isTemplateFile)
    .filter(
      (f) =>
        (selector.region_id === undefined || f.region_id === selector.region_id) &&
        (!selector.type || f.type === selector.type) &&
        (selector.variant === undefined || f.variant === selector.variant),
    );
  return matches.length === 1 ? templateInstallId(source.id, matches[0]) : null;
}

function findGrid(doc: CatalogDocument, entry: DatumConversion, file: TemplateCatalogFile, datum: string): StaticCatalogFile | undefined {
  if (entry.region_id !== file.region_id) return undefined;
  const source = doc.sources.find((s) => s.id === entry.source_id && s.type === 'grib2-datum-separation');
  return source?.files.find(
    (f): f is StaticCatalogFile =>
      !isTemplateFile(f) && f.region_id === entry.region_id && f.from_datum === datum && f.to_datum === entry.to_datum,
  );
}

/**
 * Can this water-level file be served as S-104, directly or through a
 * separation grid of the same catalog? Pure. A datum is never defaulted: the
 * validator resolved it (file, else source) or dropped the file. The first
 * conversion that works wins, chart datum preferred.
 */
export function companionEligibility(wlSource: CatalogSource, file: TemplateCatalogFile, doc: CatalogDocument): CompanionEligibility {
  const datum = file.vertical_datum ?? wlSource.vertical_datum ?? '';
  const method = file.datum_method ?? wlSource.datum_method ?? '';
  const candidates: ConversionCandidate<{ sourceId: string; filename: string }>[] = [];
  for (const entry of file.datum_conversions ?? []) {
    const grid = findGrid(doc, entry, file, datum);
    if (grid)
      candidates.push({ toDatum: entry.to_datum, method: grid.datum_method, grid: { sourceId: entry.source_id, filename: grid.filename } });
  }
  const served = resolveServedDatum(datum, method, candidates);
  if (!served.eligible) return { eligible: false, datum, method, s100VerticalDatum: served.s100VerticalDatum, reason: served.reason };
  return {
    eligible: true,
    datum,
    method,
    s100VerticalDatum: served.s100VerticalDatum,
    ...(served.via
      ? { via: { toDatum: served.via.toDatum, gridSourceId: served.via.grid.sourceId, gridFilename: served.via.grid.filename } }
      : {}),
  };
}

/** The catalog water-level source and file an installed water-level install was made from. */
export function catalogFileOf(doc: CatalogDocument, install: ManifestInstall): { source: CatalogSource; file: TemplateCatalogFile } | null {
  const source = doc.sources.find((s) => s.id === install.catalogSourceId && s.type === 'grib2-waterlevel');
  const file = source?.files
    .filter(isTemplateFile)
    .find((f) => f.region_id === install.regionId && f.type === install.fileType && f.variant === install.variant);
  return source && file ? { source, file } : null;
}

/** The manifest as far as it is really on disk: a datum grid whose file is gone counts as not installed (it needs repairing). */
export function presentManifest(manifest: InstallManifest, dataDir: string): InstallManifest {
  return {
    ...manifest,
    // A grid the user opted out of (autoUpdate false) counts as present whatever its file: no repair brings it back.
    installs: manifest.installs.filter(
      (i) => i.type !== 'grib2-datum-separation' || i.autoUpdate === false || i.files.every((f) => fs.existsSync(path.join(dataDir, f))),
    ),
  };
}

/**
 * What to start so every installed currents region has its eligible water
 * level, and every installed water-level file (any origin) has its grid. Pure.
 * The forecast, nowcast and day variants of one region give ONE water-level
 * file. A water-level file always comes before its grid in the list (the
 * engine runs jobs in order, so `datumDeps` can be recorded first).
 */
export function planCompanions(manifest: InstallManifest, doc: CatalogDocument, declined: readonly string[]): CompanionItem[] {
  const installed = new Set(manifest.installs.map((i) => i.id));
  const declinedSet = new Set(declined);
  const items: CompanionItem[] = [];
  const planned = new Map<string, CompanionItem>();
  const add = (id: string, item: CompanionItem, forId: string) => {
    const existing = planned.get(id);
    if (existing) {
      if (!existing.forInstallIds.includes(forId)) existing.forInstallIds.push(forId);
      return;
    }
    planned.set(id, item);
    items.push(item);
  };
  const addGrid = (via: NonNullable<CompanionEligibility['via']>, forId: string) => {
    const gridId = separationInstallId(via.gridSourceId, via.gridFilename);
    if (installed.has(gridId)) return;
    add(
      gridId,
      { sourceId: via.gridSourceId, selector: { filename: via.gridFilename }, origin: 'dependency', forInstallIds: [forId] },
      forId,
    );
  };

  const wlSources = doc.sources.filter((s) => s.type === 'grib2-waterlevel');
  for (const cur of manifest.installs) {
    if (cur.type !== 'grib2' || !cur.regionId) continue;
    for (const wl of wlSources) {
      if (wl.currents_source_id !== cur.catalogSourceId) continue;
      for (const file of wl.files.filter(isTemplateFile)) {
        if (file.currents_region_id !== cur.regionId) continue;
        const id = templateInstallId(wl.id, file);
        if (installed.has(id) || declinedSet.has(id)) continue;
        const e = companionEligibility(wl, file, doc);
        if (!e.eligible) continue;
        add(
          id,
          {
            sourceId: wl.id,
            selector: { region_id: file.region_id, type: file.type, variant: file.variant },
            origin: 'companion',
            forInstallIds: [cur.id],
          },
          cur.id,
        );
        if (e.via) addGrid(e.via, id);
      }
    }
  }
  planMissingGridsInto(manifest, doc, addGrid);
  return items;
}

/**
 * The grids that EXISTING water-level installs (any origin) still lack. Pure,
 * and independent of the water-level switch: a water level the user has must
 * be usable, so a skipped or failed grid is repaired even with the switch off.
 */
export function planMissingGrids(manifest: InstallManifest, doc: CatalogDocument): CompanionItem[] {
  const items: CompanionItem[] = [];
  planMissingGridsInto(manifest, doc, (via, forId) => {
    const gridId = separationInstallId(via.gridSourceId, via.gridFilename);
    if (manifest.installs.some((i) => i.id === gridId)) return;
    const existing = items.find((i) => i.sourceId === via.gridSourceId && i.selector.filename === via.gridFilename);
    if (existing) {
      if (!existing.forInstallIds.includes(forId)) existing.forInstallIds.push(forId);
      return;
    }
    items.push({ sourceId: via.gridSourceId, selector: { filename: via.gridFilename }, origin: 'dependency', forInstallIds: [forId] });
  });
  return items;
}

function planMissingGridsInto(
  manifest: InstallManifest,
  doc: CatalogDocument,
  addGrid: (via: NonNullable<CompanionEligibility['via']>, forId: string) => void,
): void {
  for (const w of manifest.installs) {
    if (w.type !== 'grib2-waterlevel') continue;
    const found = catalogFileOf(doc, w);
    if (!found) continue;
    const e = companionEligibility(found.source, found.file, doc);
    if (e.via) addGrid(e.via, w.id);
  }
}

export interface CascadePlan {
  /** Install ids to remove in addition to the deleted one, in this order. */
  remove: string[];
  /** Install ids to add to `declined` (a companion the user deleted by hand). */
  decline: string[];
}

/**
 * What else goes when `deletedId` is deleted. Pure; `manifest` still holds the
 * deleted install. The catalog `doc` is needed for the link between a currents
 * region and its water level: without it (or where the catalog no longer has
 * the link) a companion is KEPT, never guessed.
 *  - the last currents install of a region takes its `companion` water level;
 *    a water-level install the user made themselves is never removed here;
 *  - a `companion` the user deletes by hand is declined, so the sweep does not
 *    bring it back;
 *  - a `dependency` grid goes when no remaining water-level install lists it.
 */
export function planCascade(manifest: InstallManifest, deletedId: string, doc: CatalogDocument | null = null): CascadePlan {
  const deleted = manifest.installs.find((i) => i.id === deletedId);
  const plan: CascadePlan = { remove: [], decline: [] };
  if (!deleted) return plan;
  const remaining = manifest.installs.filter((i) => i.id !== deletedId);

  if (deleted.type === 'grib2' && deleted.regionId !== undefined && doc) {
    const regionStillInstalled = remaining.some(
      (i) => i.type === 'grib2' && i.catalogSourceId === deleted.catalogSourceId && i.regionId === deleted.regionId,
    );
    if (!regionStillInstalled) {
      for (const w of remaining) {
        if (w.type !== 'grib2-waterlevel' || w.origin !== 'companion') continue;
        const found = catalogFileOf(doc, w);
        if (!found) continue; // the catalog lost the link: keep it
        if (found.source.currents_source_id === deleted.catalogSourceId && found.file.currents_region_id === deleted.regionId) {
          plan.remove.push(w.id);
        }
      }
    }
  }
  if (deleted.type === 'grib2-waterlevel') {
    // Deleted by hand while its currents region is still installed: decline it, whoever installed it,
    // or the next plan would download it again as a companion.
    // The link recorded at install time is used first: it needs no catalog (offline, never refreshed).
    const found = doc ? catalogFileOf(doc, deleted) : null;
    const link =
      deleted.currentsLink ??
      (found && found.source.currents_source_id && found.file.currents_region_id
        ? { sourceId: found.source.currents_source_id, regionId: found.file.currents_region_id }
        : null);
    const regionInstalled =
      link !== null && remaining.some((i) => i.type === 'grib2' && i.catalogSourceId === link.sourceId && i.regionId === link.regionId);
    if (deleted.origin === 'companion' || regionInstalled) plan.decline.push(deleted.id);
  }

  const gone = new Set([deletedId, ...plan.remove]);
  // A grid is in use when a remaining water-level install lists it OR resolves
  // to it in today's catalog (the catalog may have changed since it was recorded).
  const users = manifest.installs.filter((i) => i.type === 'grib2-waterlevel' && !gone.has(i.id));
  for (const g of remaining) {
    if (g.type !== 'grib2-datum-separation' || g.origin !== 'dependency' || gone.has(g.id)) continue;
    if (!users.some((u) => waterLevelUsesGrid(u, g.id, doc))) plan.remove.push(g.id);
  }
  return plan;
}

// ── glue ──

export interface CompanionDeps {
  catalog: CatalogClient;
  downloads: DownloadEngine;
  manifestPath: string;
  /** For the shared 90% disk check. */
  dataDir: string;
  /** The plugin-wide disk budget; absent = a private one per call. */
  diskBudget?: DiskBudget;
  /** Live settings, re-read just before each start (a stale plan must not restart what the user just declined). */
  autoDownload?: { waterLevel(): { declined: string[] } };
}

/**
 * Is a NEW companion/dependency install still wanted? The download engine asks
 * just before recording one (`keepInstall`); `manifest` does not hold it yet.
 * A companion needs a currents install of its region (where the catalog has no
 * such link it is kept, never guessed); a grid needs a water-level install that
 * lists it in `datumDeps` or whose catalog conversion resolves to it. This is
 * what stops a job that was running while its region (or water level) was
 * deleted from leaving an install behind.
 */
export function installStillNeeded(manifest: InstallManifest, doc: CatalogDocument | null, install: ManifestInstall): boolean {
  if (install.origin === 'companion' && install.type === 'grib2-waterlevel') {
    const found = doc ? catalogFileOf(doc, install) : null;
    if (!found) return true;
    return manifest.installs.some(
      (i) => i.type === 'grib2' && i.catalogSourceId === found.source.currents_source_id && i.regionId === found.file.currents_region_id,
    );
  }
  if (install.origin === 'dependency' && install.type === 'grib2-datum-separation') {
    return manifest.installs.some((w) => w.type === 'grib2-waterlevel' && waterLevelUsesGrid(w, install.id, doc));
  }
  return true;
}

/** Does this water-level install list the grid, or resolve to it through the catalog? */
export function waterLevelUsesGrid(w: ManifestInstall, gridId: string, doc: CatalogDocument | null): boolean {
  if (w.datumDeps?.includes(gridId)) return true;
  const found = doc ? catalogFileOf(doc, w) : null;
  const via = found ? companionEligibility(found.source, found.file, doc!).via : undefined;
  return via !== undefined && separationInstallId(via.gridSourceId, via.gridFilename) === gridId;
}

/**
 * Starts the planned jobs that are not already queued or running and fit the
 * disk threshold (the sweep's own rule); returns the ids of the installs they
 * will make. A job the catalog no longer allows is skipped. A grid is started
 * only when its water-level install exists or was started here.
 */
export async function startCompanionItems(
  deps: CompanionDeps,
  items: CompanionItem[],
  doc: CatalogDocument,
  stillWanted: () => boolean = () => true,
): Promise<string[]> {
  // This work belongs to the plugin instance that planned it: `deps` is the live state object, whose engine and
  // data dir are swapped on a restart, so both are captured before the disk scan and checked before each start.
  const engine = deps.downloads;
  const dataDir = deps.dataDir;
  const todo = items.filter((i) => !engine.hasInFlight(i.sourceId, i.selector));
  if (todo.length === 0) return [];
  const gate = await (deps.diskBudget ?? createDiskBudget(dataDir)).open();
  const started: string[] = [];
  for (const item of todo) {
    // The switch may have been turned off, or the plugin restarted, while the disk was scanned.
    if (!stillWanted() || deps.downloads !== engine || deps.dataDir !== dataDir) break;
    if (engine.hasInFlight(item.sourceId, item.selector)) continue; // something else started it while the disk was scanned
    // Installed and declined state are read live: the plan (and the disk scan) may predate a delete.
    const installs = presentManifest(readManifest(deps.manifestPath), dataDir).installs;
    const known = new Set(installs.map((i) => i.id));
    const plannedId = plannedInstallId(item, doc);
    if (known.has(plannedId)) continue;
    if (item.origin === 'companion' && deps.autoDownload?.waterLevel().declined.includes(plannedId)) continue;
    // At least one parent must still exist now: a currents install for a companion, a water-level
    // install (or one started earlier in this pass) for a grid.
    if (item.origin === 'companion' && !item.forInstallIds.some((f) => known.has(f))) continue;
    if (item.origin === 'dependency' && !item.forInstallIds.some((f) => known.has(f) || started.includes(f))) continue;
    const estimate = companionSizeEstimate(item, installs, doc);
    if (!gate.fits(estimate)) continue;
    try {
      const job = engine.start(item.sourceId, item.selector, { origin: item.origin });
      gate.hold(job.id, estimate);
      started.push(plannedInstallId(item, doc));
    } catch {
      // Gone from the catalog since planning: not worth failing the rest.
    }
  }
  return started;
}

/**
 * Size to reserve for a planned companion: a water-level file has no declared
 * size, so the currents install it accompanies is the stand-in (the currents
 * file of the same region is the larger one); a grid carries its catalog size.
 */
export function companionSizeEstimate(item: CompanionItem, installs: ManifestInstall[], doc: CatalogDocument): number {
  if (item.selector.filename !== undefined) {
    const file = doc.sources
      .find((s) => s.id === item.sourceId)
      ?.files.find((f) => !isTemplateFile(f) && f.filename === item.selector.filename);
    return file && !isTemplateFile(file) ? file.size_bytes : 0;
  }
  return Math.max(0, ...item.forInstallIds.map((id) => installs.find((i) => i.id === id)?.size_bytes ?? 0));
}

/** The install id a planned item will produce. */
export function plannedInstallId(item: CompanionItem, doc: CatalogDocument): string {
  if (item.selector.filename !== undefined) return separationInstallId(item.sourceId, item.selector.filename);
  const source = doc.sources.find((s) => s.id === item.sourceId);
  return (source && selectedTemplateInstallId(source, item.selector)) ?? item.sourceId;
}

/** Plans and starts the missing companions (one-off catch-up, and after a currents download). Returns the started install ids. */
export async function startPlannedCompanions(
  deps: CompanionDeps,
  declined: readonly string[],
  stillWanted: () => boolean = () => true,
): Promise<string[]> {
  const doc = deps.catalog.get().document;
  if (!doc) return [];
  const manifest = presentManifest(readManifest(deps.manifestPath), deps.dataDir);
  return startCompanionItems(deps, planCompanions(manifest, doc, declined), doc, stillWanted);
}

/**
 * Repairs the datum grids that water-level installs lack (never downloaded, skipped for disk, file gone),
 * whatever the water-level switch says: a water level the user has must be usable. Plans nothing, and
 * starts nothing, when there is no water-level install.
 */
/**
 * Reconciles manifest datum metadata against the latest catalog:
 * - A water level whose catalog conversion now points at another already-installed grid updates `datumDeps`.
 * - A separation-grid install whose filename and sha256 match the catalog syncs `datumValidated` without re-downloading.
 * - A water-level install syncs `datumValidated` with its catalog file (the flag covers the method, not one cycle's file).
 * Writes only when something changes.
 */
export function reconcileDatumDeps(
  deps: { manifestPath: string; dataDir: string; onDataChanged?(reason?: 'download' | 'delete'): void },
  doc: CatalogDocument,
): boolean {
  const raw = readManifest(deps.manifestPath);
  const present = new Set(presentManifest(raw, deps.dataDir).installs.map((i) => i.id));
  let changed = false;
  const installs = raw.installs.map((w) => {
    if (w.type === 'grib2-datum-separation') {
      if (!w.filename || !w.sha256) return w;
      const src = doc.sources.find((s) => s.id === w.catalogSourceId && s.type === 'grib2-datum-separation');
      const catFile = src?.files.find((f) => !isTemplateFile(f) && f.filename === w.filename && f.sha256 === w.sha256);
      if (!catFile || isTemplateFile(catFile)) return w;
      const want = catFile.datum_validated === true;
      if ((w.datumValidated === true) === want) return w;
      changed = true;
      if (want) return { ...w, datumValidated: true };
      const { datumValidated: _drop, ...rest } = w;
      return rest;
    }
    if (w.type !== 'grib2-waterlevel') return w;
    const found = catalogFileOf(doc, w);
    // Only for the datum and method the install was made with: a cycle on another datum gets the flag at its download.
    // A file the catalog no longer lists has nothing vouching for it: the flag goes.
    const want =
      found !== null &&
      found.file.datum_validated === true &&
      w.verticalDatum === found.file.vertical_datum &&
      w.datumMethod === found.file.datum_method;
    if (want !== (w.datumValidated === true)) {
      changed = true;
      if (want) w = { ...w, datumValidated: true };
      else {
        const { datumValidated: _drop, ...rest } = w;
        w = rest;
      }
    }
    const via = found ? companionEligibility(found.source, found.file, doc).via : undefined;
    if (!via) return w;
    const gridId = separationInstallId(via.gridSourceId, via.gridFilename);
    if (!present.has(gridId) || (w.datumDeps?.length === 1 && w.datumDeps[0] === gridId)) return w;
    changed = true;
    return { ...w, datumDeps: [gridId] };
  });
  if (changed) {
    writeManifestAtomic(deps.manifestPath, { ...raw, installs });
    deps.onDataChanged?.('download');
  }
  return changed;
}

async function repairMissingGrids(deps: CompanionDeps, doc: CatalogDocument): Promise<void> {
  // Zero cost for a user without water level: no waterlevel/ folder, no manifest read.
  if (!fs.existsSync(path.join(deps.dataDir, WATERLEVEL_DIR))) return;
  reconcileDatumDeps(deps, doc);
  const manifest = readManifest(deps.manifestPath);
  if (!manifest.installs.some((i) => i.type === 'grib2-waterlevel')) return;
  const items = planMissingGrids(presentManifest(manifest, deps.dataDir), doc);
  if (items.length > 0) await startCompanionItems(deps, items, doc);
}

/**
 * Reacts to a finished job (`onAnyDone`). Does nothing for a failed job.
 *  - A currents job: a deliberate install (`origin: 'user'`, never a refresh)
 *    clears that region's `declined` ids, also with the switch off. With the
 *    switch on it then starts the plan.
 *  - A water-level job records the grid it uses (`datumDeps`, also when the
 *    grid is already there) and starts the grid when it is missing, whatever
 *    the switch says. A deliberate (`origin: 'user'`) one clears its own
 *    decline now that it really is installed.
 *  - A finished grid is added to `datumDeps` of every installed water-level
 *    file that resolves to it (replacing ids that no longer resolve).
 *  - Whatever else finishes, the grids water-level installs still lack are
 *    planned (switch independent; nothing happens without a water-level install).
 */
export async function onDownloadDone(
  deps: CompanionDeps,
  job: DownloadJob,
  settings: () => { includeWaterLevel: boolean; declined: string[] },
  undecline: (id: string) => unknown,
): Promise<void> {
  if (job.state !== 'done') return;
  const doc = deps.catalog.get().document;
  const source = doc?.sources.find((s) => s.id === job.catalogSourceId);
  if (!doc || !source) return;

  if (source.type === 'grib2') {
    const { includeWaterLevel, declined } = settings();
    let remaining = declined;
    let manifest: InstallManifest | null = null;
    // Only a deliberate install brings a declined companion back; the
    // auto-download refresh of the same region must not. Nothing is read when nothing is declined.
    if (job.origin === 'user' && !job.refresh && declined.length > 0) {
      manifest = readManifest(deps.manifestPath);
      const done = manifest.installs.find((i) => i.id === job.resultInstallId);
      if (done?.regionId !== undefined) {
        for (const wl of doc.sources) {
          if (wl.type !== 'grib2-waterlevel' || wl.currents_source_id !== done.catalogSourceId) continue;
          for (const file of wl.files.filter(isTemplateFile)) {
            const id = templateInstallId(wl.id, file);
            // A failed save keeps it declined: the plan below must not bring it back either.
            if (file.currents_region_id === done.regionId && remaining.includes(id) && undecline(id) !== false) {
              remaining = remaining.filter((d) => d !== id);
            }
          }
        }
      }
    }
    if (!includeWaterLevel) {
      await repairMissingGrids(deps, doc);
      return;
    }
    manifest = presentManifest(manifest ?? readManifest(deps.manifestPath), deps.dataDir);
    await startCompanionItems(deps, planCompanions(manifest, doc, remaining), doc, () => settings().includeWaterLevel);
    return;
  }

  if (source.type === 'grib2-waterlevel') {
    const raw = readManifest(deps.manifestPath);
    const install = raw.installs.find((i) => i.id === job.resultInstallId);
    if (!install) return;
    if (job.origin === 'user' && !job.refresh && settings().declined.includes(install.id)) undecline(install.id);
    const manifest = presentManifest(raw, deps.dataDir);
    const found = catalogFileOf(doc, install);
    const via = found ? companionEligibility(found.source, found.file, doc).via : undefined;
    const wanted = via ? [separationInstallId(via.gridSourceId, via.gridFilename)] : undefined;
    if (JSON.stringify(wanted) !== JSON.stringify(install.datumDeps)) {
      const updated: ManifestInstall = { ...install };
      if (wanted) updated.datumDeps = wanted;
      else delete updated.datumDeps;
      writeManifestAtomic(deps.manifestPath, { ...raw, installs: raw.installs.map((i) => (i.id === install.id ? updated : i)) });
    }
    if (via && !manifest.installs.some((i) => i.id === wanted![0])) {
      const item: CompanionItem = {
        sourceId: via.gridSourceId,
        selector: { filename: via.gridFilename },
        origin: 'dependency',
        forInstallIds: [install.id],
      };
      await startCompanionItems(deps, [item], doc);
    }
    return;
  }

  if (source.type === 'grib2-datum-separation' && job.resultInstallId) {
    // A grid planned for an EXISTING water-level install: its datumDeps become exactly what the catalog
    // resolves to now (a renamed grid replaces the old id, which then is no longer in use).
    const gridId = job.resultInstallId;
    const manifest = readManifest(deps.manifestPath);
    let changed = false;
    const installs = manifest.installs.map((w) => {
      if (w.type !== 'grib2-waterlevel') return w;
      const link = catalogFileOf(doc, w);
      const via = link ? companionEligibility(link.source, link.file, doc).via : undefined;
      if (!via || separationInstallId(via.gridSourceId, via.gridFilename) !== gridId) return w;
      if (w.datumDeps?.length === 1 && w.datumDeps[0] === gridId) return w;
      changed = true;
      return { ...w, datumDeps: [gridId] };
    });
    if (changed) writeManifestAtomic(deps.manifestPath, { ...manifest, installs });
  }
  await repairMissingGrids(deps, doc);
}
