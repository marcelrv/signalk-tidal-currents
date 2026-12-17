// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * REST API for the Tidal Currents Manager webapp (PRD §7). Registered
 * alongside (not instead of) the existing prediction API in `api.ts`. The
 * manager routes live only on the `/plugins/signalk-tidal-currents` path
 * (where `router.access('readonly')` applies); the prediction API stays on
 * both that and `/signalk/v2/api/currents`.
 */

import * as fs from 'fs';
import * as path from 'path';

import { ApiState } from './api.js';
import { AutoDownloadController, AutoDownloadInterval, isValidInterval } from './autoDownload.js';
import { CatalogClient, CatalogState } from './catalog.js';
import { CatalogDocument, CatalogFile, CatalogSource, CatalogSourceType, isTemplateFile } from './catalogTypes.js';
import { computeInstallStatus } from './datasetStatus.js';
import { DownloadEngine, DownloadJob, FileSelector, selectInstall } from './downloads.js';
import { InstallOrigin, currentsInstalls, readManifest, removeInstall, upsertInstall, writeManifestAtomic } from './manifest.js';
import { DEFAULT_PRIORITY, SourceType, isValidDatasetStack, isValidPriorityOrder, resolveDatasetStack } from './priority.js';
import { DiskBudget, StorageStats, cleanupCandidates, statStorage } from './storage.js';
import { listDataFilesRecursive } from './utcef.js';
import { CompanionEligibility, catalogFileOf, companionEligibility, planCascade, waterLevelUsesGrid } from './waterLevelCompanions.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';

/** Orphan-scan classification tag — same three labels the download engine's own subfolder convention uses, kept only for the `orphan:<tag>:<path>` id shape and the UI's type icon; not used to resolve a path (there's only one configured directory now). */
export type OrphanTag = 'harmonic' | 'grib' | 'utcef' | 'waterlevel';

interface MReq {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body?: unknown;
  /** Set by signalk-server's security layer; absent when security is off. */
  skPrincipal?: { permissions?: string };
}

/** Optional hooks for `registerManagerRoutes`. */
export interface ManagerRouteOptions {
  /** True when the server enforces security. Without it (tests) a missing principal is treated as "security off". */
  securityEnabled?: () => boolean;
}

/** Concurrent SSE streams allowed for non-admin viewers (shared by both feeds) — beyond it they get a 503 and the webapp falls back to polling. */
export const MAX_PUBLIC_SSE_CLIENTS = 32;

/** Upper bound on how long non-admin /datasets, /storage and /priority reads reuse one computed result (the scans are synchronous — anonymous visitors must not be able to trigger them at will). Any change made through the plugin invalidates the shared copy at once; the TTL only bounds staleness for files dropped into the data directory by hand. */
export const PUBLIC_SCAN_TTL_MS = 30_000;

/** What non-admins see instead of a job's / the catalog's error text, which can carry filesystem paths or the configured catalog URL. */
export const PUBLIC_DOWNLOAD_ERROR = 'download failed';
export const PUBLIC_CATALOG_ERROR = 'catalog sync failed';
interface MRes {
  json(body: unknown): void;
  status(code: number): MRes;
}
export interface ManagerRouterLike {
  // Handlers return void: the host router ignores a returned promise, so an
  // async handler must catch its own failures and answer (see sendRead).
  get(path: string, handler: (req: MReq, res: MRes) => void): void;
  post(path: string, handler: (req: MReq, res: MRes) => void): void;
  put(path: string, handler: (req: MReq, res: MRes) => void): void;
  delete(path: string, handler: (req: MReq, res: MRes) => void): void;
}

/**
 * A wider view of the response object, used ONLY by the SSE download-progress
 * route. `MRes` above is a narrow TS view over the SAME real Express `res`
 * signalk-server hands to every route handler (registerWithRouter/the v2
 * `app.get` shim mount real Express objects, not a runtime shim) — so this
 * is just a locally-scoped wider type for one handler, not a new mechanism.
 */
interface SseRes {
  writeHead(status: number, headers: Record<string, string>): void;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', cb: () => void): void;
}

export interface ManagerState {
  catalog: CatalogClient;
  downloads: DownloadEngine;
  manifestPath: string;
  /** The plugin's single configured Data Directory — every install's `files` are relative to this. */
  dataDir: string;
  getPriority(): SourceType[];
  setPriority(order: SourceType[]): void;
  /** Persisted per-dataset stack (PRD §5.3 Phase 3) — raw install ids as saved, NOT the resolved full stack. */
  getDatasetStack(): string[];
  setDatasetStack(ids: string[]): void;
  /** Shared with the existing prediction ApiState so /datasets can reuse already-parsed metadata (titles, UTCEF license fields) instead of re-parsing files. */
  apiState: ApiState;
  /** Server-side vessel position for Smart Cleanup's distance math (PRD §5.4 Phase 2) — null when no position fix is available. */
  getVesselPosition(): { lat: number; lon: number } | null;
  /** Auto-download schedule (issue #1) — the single interval setting plus the last sweep's outcome. */
  autoDownload: AutoDownloadController;
  /** One disk budget for every automatic download start (sweep, catch-up, follow-ups); set by the plugin next to the engine. */
  diskBudget?: DiskBudget;
  /**
   * Called after a dataset's files were removed here. The plugin drops its
   * GRIB/UTCEF reload throttles and the memoized dataset rank, and reloads (or
   * clears) the legacy harmonic data when its file pair changed, so the next
   * request no longer sees the removed data (download completion takes the
   * same path through the engine's onAnyDone). Optional: tests omit it.
   */
  onDataChanged?(): void;
}

/** Defense against path traversal: the resolved path must land inside the managed Data Directory. */
function isWithinManagedDir(fullPath: string, dataDir: string): boolean {
  const resolved = path.resolve(fullPath);
  const base = path.resolve(dataDir);
  return resolved === base || resolved.startsWith(base + path.sep);
}

interface DatasetEntry {
  id: string;
  catalogSourceId: string | null;
  type: CatalogSourceType;
  name: string;
  files: string[];
  sizeBytes: number;
  downloadedAt: string | null;
  cycle?: string;
  /** Present for template (forecast/nowcast) installs — needed to re-select the same region on a future update (e.g. "Update All"). */
  regionId?: string;
  /** Present for template installs — a region can carry both a forecast and a nowcast file, so region_id alone doesn't uniquely re-select the same one. */
  fileType?: 'forecast' | 'nowcast';
  /** Present for template installs where region_id + fileType still doesn't uniquely identify the file (e.g. BSH's +24h/+48h/+72h forecast-day files). */
  variant?: string;
  status: 'active' | 'update-available' | 'error';
  /** Present only for expiry-method (grib2 forecast) installs — the countdown fields for PRD §5.5's "expires in 14h" display. */
  updateCheckMethod?: 'sha256' | 'expiry';
  expiresAt?: string;
  remainingHours?: number;
  maxAgeHours?: number;
  /** Included in auto-download (false = opted out) — always false for orphans, which aren't manifest-tracked so there's nothing to re-download against. */
  autoUpdate: boolean;
  /** Who owns the install (manifest installs only; absent in the manifest = the user's own). */
  origin?: InstallOrigin;
  /** Water-level installs: install ids of the separation grids they use. */
  datumDeps?: string[];
  /** Per-file installs (a datum grid): the catalog file, which a refresh re-selects. */
  filename?: string;
  /** Datum grids: a water-level install still needs it (listed in its datumDeps, or the catalog resolves it there). Same rule as the delete refusal. */
  inUse?: boolean;
  /** Water-level installs: the currents source and region the catalog links this file to. */
  companionOf?: { sourceId: string; regionId: string };
  contributor?: string;
  sourceUrl?: string;
  // UTCEF-only attribution surface (PRD §5.7) — parsed from the file's own metadata, see utcef.ts.
  license?: string;
  licenseUrl?: string;
  citationRequired?: string;
  copyright?: string;
}

/** What the webapp sees of a water-level file: the verdict, never the grid ids. */
function publicS104(e: CompanionEligibility) {
  return {
    eligible: e.eligible,
    datum: e.datum,
    method: e.method,
    s100VerticalDatum: e.s100VerticalDatum,
    ...(e.via ? { via: { toDatum: e.via.toDatum } } : {}),
    ...(e.reason !== undefined ? { reason: e.reason } : {}),
  };
}

const catalogViews = new WeakMap<CatalogDocument, CatalogDocument>();

/**
 * The catalog as `GET /catalog` serves it: separation sources are an
 * implementation detail of the planner and are removed (and with them the
 * `datum_conversions` that name them), and every water-level file carries its
 * `s104` verdict. A catalog without those two types is returned as it is.
 * Memoized per document: a document never changes after validation.
 */
function catalogView(state: CatalogState): CatalogState {
  const doc = state.document;
  if (!doc || !doc.sources.some((s) => s.type === 'grib2-waterlevel' || s.type === 'grib2-datum-separation')) return state;
  let view = catalogViews.get(doc);
  if (!view) {
    const sources = doc.sources
      .filter((s) => s.type !== 'grib2-datum-separation')
      .map((s) =>
        s.type !== 'grib2-waterlevel'
          ? s
          : {
              ...s,
              files: s.files.map((f) => {
                if (!isTemplateFile(f)) return f;
                const { datum_conversions: _hidden, ...rest } = f;
                return { ...rest, s104: publicS104(companionEligibility(s, f, doc)) } as CatalogFile;
              }),
            },
      );
    view = { ...doc, sources, source_count: sources.length };
    catalogViews.set(doc, view);
  }
  return { ...state, document: view };
}

function installedDatasets(mgr: ManagerState): DatasetEntry[] {
  const manifest = readManifest(mgr.manifestPath);
  const catalogDoc = mgr.catalog.get().document;
  const utcefData = mgr.apiState.utcef?.get();

  return manifest.installs.map((install) => {
    const filesExist = install.files.every((f) => fs.existsSync(path.join(mgr.dataDir, f)));
    const source = catalogDoc?.sources.find((s) => s.id === install.catalogSourceId);

    const { status, ...expiry } = computeInstallStatus(install, source, filesExist);

    const entry: DatasetEntry = {
      id: install.id,
      catalogSourceId: install.catalogSourceId,
      type: install.type,
      name: source?.name ?? install.catalogSourceId,
      files: install.files,
      sizeBytes: install.size_bytes,
      downloadedAt: install.downloaded_at,
      cycle: install.cycle,
      regionId: install.regionId,
      fileType: install.fileType,
      variant: install.variant,
      status,
      ...expiry,
      autoUpdate: install.autoUpdate !== false,
      origin: install.origin ?? 'user',
      contributor: source?.contributor,
      sourceUrl: source?.url,
    };
    if (install.datumDeps) entry.datumDeps = install.datumDeps;
    if (install.filename) entry.filename = install.filename;
    if (install.type === 'grib2-datum-separation') {
      entry.inUse = manifest.installs.some((u) => u.type === 'grib2-waterlevel' && waterLevelUsesGrid(u, install.id, catalogDoc));
    }
    if (install.type === 'grib2-waterlevel' && catalogDoc) {
      const link = catalogFileOf(catalogDoc, install);
      if (link?.source.currents_source_id && link.file.currents_region_id) {
        entry.companionOf = { sourceId: link.source.currents_source_id, regionId: link.file.currents_region_id };
      }
    }
    if (install.type === 'utcef' && utcefData) {
      entry.license = utcefData.license;
      entry.licenseUrl = utcefData.licenseUrl;
      entry.citationRequired = utcefData.citationRequired;
      entry.copyright = utcefData.copyright;
    }
    return entry;
  });
}

/** True while a queued/active job belongs to a water-level or datum-separation source. */
function waterLevelJobInFlight(mgr: ManagerState): boolean {
  const sources = mgr.catalog.get().document?.sources ?? [];
  return mgr.downloads.list().some((j) => {
    if (j.state !== 'queued' && j.state !== 'active') return false;
    const type = j.sourceType ?? sources.find((s) => s.id === j.catalogSourceId)?.type;
    return type === 'grib2-waterlevel' || type === 'grib2-datum-separation';
  });
}

/**
 * Legacy/manually-dropped files not tracked by the manifest (e.g. the
 * auto-downloaded OpenCPN pair). All three patterns scan the SAME single
 * Data Directory, recursively — there's no per-type directory to scope to
 * anymore, and a manually-dropped file works from any subpath, not just the
 * download engine's own `harmonic`/`grib`/`utcef` convention.
 */
/**
 * Why a `orphan:waterlevel:` delete must not go ahead, or null. The UI list can
 * be stale: the path may have become an installed file, a job may be writing
 * it, and it must be a GRIB file (never a `.part` of a running job). The real
 * location is compared too, so a symlink inside waterlevel/ cannot reach out.
 */
function waterLevelOrphanRefusal(mgr: ManagerState, filename: string, target: string): { status: number; error: string } | null {
  if (!/\.(grb2|grib2|grb|grib)$/i.test(filename)) return { status: 409, error: 'refused: not a GRIB file' };
  const installs = readManifest(mgr.manifestPath).installs;
  if (installs.some((i) => i.files.includes(filename))) {
    return { status: 409, error: 'refused: this file is an installed dataset now, delete it from the installed list' };
  }
  if (waterLevelJobInFlight(mgr)) return { status: 409, error: 'refused: a water-level download is running, try again when it is done' };
  const topDir = filename.split('/')[0] ?? WATERLEVEL_DIR;
  const wlDir = path.join(mgr.dataDir, topDir);
  try {
    const wl = fs.realpathSync(wlDir);
    const root = fs.realpathSync(mgr.dataDir);
    const parent = fs.realpathSync(path.dirname(target));
    if (!isWithinManagedDir(parent, wl) || !isWithinManagedDir(wl, root)) {
      return { status: 400, error: 'refused: path outside the water-level directory' };
    }
  } catch (e) {
    // A missing folder or parent: nothing to delete, the idempotent path answers ok. Anything else cannot be verified.
    // On Windows, realpathSync under a regular file (e.g. waterlevel/notes.grb2/sub) throws ENOENT rather than ENOTDIR,
    // so walk up to the deepest existing ancestor to distinguish a missing directory from a non-directory/symlink ancestor.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { status: 409, error: 'refused: could not verify the location of this file' };
    }
    let cur = path.dirname(target);
    const resolvedRoot = path.resolve(mgr.dataDir);
    while (cur !== resolvedRoot && cur !== path.dirname(cur)) {
      try {
        const st = fs.lstatSync(cur);
        if (!st.isDirectory()) {
          return { status: 409, error: 'refused: could not verify the location of this file' };
        }
        const wl = fs.realpathSync(wlDir);
        const root = fs.realpathSync(mgr.dataDir);
        const realCur = fs.realpathSync(cur);
        if (!isWithinManagedDir(realCur, wl) || !isWithinManagedDir(wl, root)) {
          return { status: 400, error: 'refused: path outside the water-level directory' };
        }
        break;
      } catch (ancErr) {
        if ((ancErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          return { status: 409, error: 'refused: could not verify the location of this file' };
        }
        cur = path.dirname(cur);
      }
    }
    return null;
  }
  // The same file under another spelling (a case-folding file system, a link) is the tracked one: compare identity.
  let identity: fs.Stats;
  try {
    identity = fs.statSync(target);
  } catch {
    return null; // not there: nothing to protect
  }
  for (const i of installs) {
    for (const f of i.files) {
      try {
        const st = fs.statSync(path.join(mgr.dataDir, f));
        if (st.ino === identity.ino && st.dev === identity.dev) {
          return { status: 409, error: 'refused: this file is an installed dataset now, delete it from the installed list' };
        }
      } catch {
        /* a tracked file that is gone cannot be this one */
      }
    }
  }
  return null;
}

/** Deletes one tracked file; null = gone (a missing file or folder counts), else an error code. The real parent must stay inside the real type folder (first path segment: grib/, waterlevel/, ...), the rule downloads write by. That folder may itself be a link to other storage; a nested link leading out of it is refused. */
function unlinkManaged(dataDir: string, target: string): string | null {
  try {
    const typeDir = path.relative(dataDir, target).split(path.sep)[0];
    const parent = fs.realpathSync(path.dirname(target));
    const root = fs.realpathSync(path.join(dataDir, typeDir));
    if (parent !== root && !parent.startsWith(root + path.sep)) return 'EOUTSIDE';
    fs.unlinkSync(target);
    return null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? null : (code ?? 'error');
  }
}

/** Size to reserve for a manual download, from the same selection the engine makes: the catalog size of its static files; for a template the previous install's size, else the linked currents install's, else 0. */
function manualReserveBytes(mgr: ManagerState, source: CatalogSource, selector: FileSelector): number {
  const picked = selectInstall(source, selector);
  if (!picked.template) {
    return picked.statics.reduce((sum, f) => sum + (Number.isFinite(f.size_bytes) ? f.size_bytes : 0), 0);
  }
  const installs = readManifest(mgr.manifestPath).installs;
  const previous = installs.find((i) => i.id === picked.installId);
  if (previous) return previous.size_bytes;
  if (source.type === 'grib2-waterlevel') {
    return (
      installs.find(
        (i) => i.type === 'grib2' && i.catalogSourceId === source.currents_source_id && i.regionId === picked.template!.currents_region_id,
      )?.size_bytes ?? 0
    );
  }
  return 0;
}

function orphanDatasets(mgr: ManagerState): DatasetEntry[] {
  const manifest = readManifest(mgr.manifestPath);
  const referenced = new Set(manifest.installs.flatMap((i) => i.files));
  const results: DatasetEntry[] = [];

  const scan = (tag: OrphanTag, pattern: RegExp, type: CatalogSourceType) => {
    let names: string[];
    try {
      // The GRIB (currents) pattern never lists `waterlevel/`: those files are not currents orphans.
      names = listDataFilesRecursive(mgr.dataDir, pattern, 4, tag === 'grib' ? [WATERLEVEL_DIR] : []);
    } catch {
      return;
    }
    for (const f of names) {
      if (referenced.has(f)) continue;
      let sizeBytes: number;
      try {
        sizeBytes = fs.statSync(path.join(mgr.dataDir, f)).size;
      } catch {
        continue;
      }
      results.push({
        id: `orphan:${tag}:${f}`,
        catalogSourceId: null,
        type,
        name: f,
        files: [f],
        sizeBytes,
        downloadedAt: null,
        status: 'active',
        autoUpdate: false,
      });
    }
  };
  scan('harmonic', /^HARMONIC(\.IDX)?$|^HARMONICS_NO_US(\.IDX)?$/i, 'harmonic');
  scan('grib', /\.(grb2|grib2|grb|grib)$/i, 'grib2');
  scan('utcef', /\.utcef(\.gz)?$/i, 'utcef');

  // Water-level files nothing tracks (a failed delete, a copy by hand). Not
  // part of the currents scan above, and matches the same case-insensitive
  // top-level folder rule as listDataFilesRecursive so a hand-created
  // `WaterLevel/` folder on a case-sensitive FS does not vanish. While a
  // water-level or grid job runs, its finished files are on disk before the
  // manifest names them, so nothing is listed then.
  let wlDirs: string[] = [];
  try {
    wlDirs = fs
      .readdirSync(mgr.dataDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.toLowerCase() === WATERLEVEL_DIR)
      .map((e) => e.name);
  } catch {
    wlDirs = [];
  }
  if (wlDirs.length > 0 && !waterLevelJobInFlight(mgr)) {
    for (const dirName of wlDirs) {
      const wlDir = path.join(mgr.dataDir, dirName);
      for (const rel of listDataFilesRecursive(wlDir, /\.(grb2|grib2|grb|grib)$/i)) {
        const f = `${dirName}/${rel}`;
        if (referenced.has(f)) continue;
        let sizeBytes: number;
        try {
          sizeBytes = fs.statSync(path.join(mgr.dataDir, f)).size;
        } catch {
          continue;
        }
        results.push({
          id: `orphan:waterlevel:${f}`,
          catalogSourceId: null,
          type: rel.toLowerCase().startsWith('datum/') ? 'grib2-datum-separation' : 'grib2-waterlevel',
          name: f,
          files: [f],
          sizeBytes,
          downloadedAt: null,
          status: 'active',
          autoUpdate: false,
        });
      }
    }
  }
  return results;
}

/** The GET-only router the public read routes are registered on — see `registerManagerRoutes`. */
export type ManagerReadRouterLike = Pick<ManagerRouterLike, 'get'>;

/**
 * Mount the Tidal Currents Manager routes. Mutations (and admin-only reads
 * such as /cleanup-candidates) go on `router`; the read-only manager view
 * (catalog, datasets, storage, downloads, priority) is registered EXPLICITLY
 * on `reads`. registerWithRouter passes signalk-server's
 * `router.access('readonly')` there, so those GETs are readable by
 * read-only users (incl. anonymous visitors under `allow_readonly`, e.g. a
 * public demo) while everything on `router` stays admin-only. A new route is
 * public only if it is registered on `reads` — never by HTTP method alone.
 */
export function registerManagerRoutes(
  router: ManagerRouterLike,
  mgr: ManagerState,
  reads: ManagerReadRouterLike = router,
  opts: ManagerRouteOptions = {},
): void {
  /**
   * Admin iff security is off or the principal is admin. With security on,
   * every request reaching a plugin route carries a principal (anonymous
   * `allow_readonly` visitors get 'readonly'); a MISSING one must not fail
   * open to admin, so it is only trusted when security is known to be off.
   */
  const isAdminRequest = (req: MReq) => {
    if (opts.securityEnabled ? !opts.securityEnabled() : !req.skPrincipal) return true;
    return req.skPrincipal?.permissions === 'admin';
  };
  /**
   * Returns the per-request view of a download job. Read-only visitors must
   * not learn the server's filesystem layout or the operator's config. Error
   * texts can carry both (an fs error names the absolute path, a fetch error
   * the URL derived from the configured catalog URL), so non-admins get a
   * fixed generic text instead — no string rewriting to get wrong. Admins
   * see everything verbatim.
   */
  const jobFor =
    (req: MReq) =>
    <T extends { error?: string }>(job: T): T =>
      job.error && !isAdminRequest(req) ? { ...job, error: PUBLIC_DOWNLOAD_ERROR } : job;

  // --- Shared results for non-admin reads -------------------------------
  // `gen` changes whenever the data behind /datasets, /storage or /priority
  // may have changed through the plugin: a download finishing, a mutation
  // route below, or start()/restart swapping in a new engine, catalog client
  // or data directory (registration can run before start(), so the
  // completion hook follows whichever engine is current at request time).
  let gen = 0;
  const invalidatePublic = () => {
    gen++;
  };
  let hookedEngine: DownloadEngine | null = null;
  let unhookEngine: () => void = () => {};
  let lastStamp: unknown[] = [];
  /**
   * The current generation of the shared non-admin reads. Hooks the
   * completion listener onto whichever download engine is current (dropping
   * the one on a replaced engine), and bumps `gen` when the engine, catalog
   * client, data directory, manifest path or catalog sync time changed.
   */
  const currentGen = () => {
    if (mgr.downloads !== hookedEngine) {
      unhookEngine();
      hookedEngine = mgr.downloads;
      unhookEngine = hookedEngine.onAnyDone(invalidatePublic);
    }
    const stamp = [mgr.downloads, mgr.catalog, mgr.dataDir, mgr.manifestPath, mgr.catalog.get().fetchedAt];
    if (stamp.length !== lastStamp.length || stamp.some((v, i) => v !== lastStamp[i])) {
      lastStamp = stamp;
      gen++;
    }
    return gen;
  };
  /**
   * A read with one shared result for non-admins. `shared()` serves it:
   * recomputed when `gen` moved or after PUBLIC_SCAN_TTL_MS, overlapping
   * requests share the in-flight promise, a failure is not cached. `fresh()`
   * (admins) always computes, returns the full result and refreshes the
   * shared copy with its public view — tagged with the gen read BEFORE
   * computing, so a change landing mid-compute still invalidates it.
   * Both return promises, so a synchronous throw in `compute` is a rejection
   * that `sendRead` turns into a 500, never an unhandled one.
   */
  const sharedRead = <F, P = F>(compute: () => F | Promise<F>, toPublic: (full: F) => P = (full) => full as unknown as P) => {
    let entry: { at: number; gen: number; value: Promise<P> } | null = null;
    const run = () => new Promise<F>((resolve) => resolve(compute()));
    return {
      shared(): Promise<P> {
        const g = currentGen();
        if (!entry || entry.gen !== g || Date.now() - entry.at > PUBLIC_SCAN_TTL_MS) {
          const e = { at: Date.now(), gen: g, value: run().then(toPublic) };
          entry = e;
          e.value.catch(() => {
            if (entry === e) entry = null;
          });
        }
        return entry.value;
      },
      fresh(): Promise<F> {
        const g = currentGen();
        const full = run();
        full.then(
          (f) => {
            entry = { at: Date.now(), gen: g, value: Promise.resolve(toPublic(f)) };
          },
          () => undefined,
        );
        return full;
      },
    };
  };
  /** Serves `read` — the full fresh result to admins, the shared public view to everyone else. */
  const serveRead = <F, P>(req: MReq, res: MRes, read: { shared(): Promise<P>; fresh(): Promise<F> }): void => {
    void sendRead<F | P>(req, res, isAdminRequest(req) ? read.fresh() : read.shared()); // never rejects
  };
  /** Sends a shared/fresh read result; a failure becomes a 500 (generic text for non-admins) instead of an unhandled rejection. */
  const sendRead = async <T>(req: MReq, res: MRes, value: Promise<T>) => {
    try {
      res.json(await value);
    } catch (e) {
      res.status(500).json({ error: isAdminRequest(req) ? (e instanceof Error ? e.message : String(e)) : 'read failed' });
    }
  };

  let publicSseClients = 0;
  /** Admits an SSE subscriber; returns a release callback, or null (503 already sent) when non-admin viewers are at the cap. */
  const admitSse = (req: MReq, res: MRes): (() => void) | null => {
    if (isAdminRequest(req)) return () => {};
    if (publicSseClients >= MAX_PUBLIC_SSE_CLIENTS) {
      res.status(503).json({ error: 'too many live viewers — poll /downloads instead' });
      return null;
    }
    publicSseClients++;
    let released = false;
    return () => {
      if (!released) publicSseClients--;
      released = true;
    };
  };

  reads.get('/catalog', (req, res) => {
    const state = catalogView(mgr.catalog.get());
    if (isAdminRequest(req)) {
      res.json(state);
      return;
    }
    res.json({ ...state, sourceUrl: '', error: state.error ? PUBLIC_CATALOG_ERROR : null });
  });

  // The host router ignores a returned promise, so a rejection would hang the
  // request and surface as an unhandled rejection: answer 500 instead.
  router.post('/catalog/refresh', (_req, res) => {
    mgr.catalog
      .refresh()
      .then((refreshed) => {
        invalidatePublic(); // dataset names/status derive from the catalog document
        const state = catalogView(refreshed);
        if (state.error) {
          res.status(502).json(state);
          return;
        }
        res.json(state);
      })
      .catch((e: unknown) => {
        res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
      });
  });

  // The scan is synchronous (manifest read, per-file existsSync, recursive
  // walks) — non-admins share one result (see sharedRead).
  const datasetsRead = sharedRead(() => [...installedDatasets(mgr), ...orphanDatasets(mgr)]);
  reads.get('/datasets', (req, res) => serveRead(req, res, datasetsRead));

  router.delete('/datasets/:id', (req, res) => {
    const id = req.params.id;
    const manifest = readManifest(mgr.manifestPath);
    const install = manifest.installs.find((i) => i.id === id);
    if (install) {
      const targets = install.files.map((f) => path.join(mgr.dataDir, f));
      if (targets.some((t) => !isWithinManagedDir(t, mgr.dataDir))) {
        res.status(400).json({ error: 'refused: install references a path outside the managed directory' });
        return;
      }
      // A grid a remaining water-level install still needs is not deleted on its own (delete that water level first).
      if (install.type === 'grib2-datum-separation') {
        const doc0 = mgr.catalog.get().document;
        const user = manifest.installs.find((u) => u.type === 'grib2-waterlevel' && waterLevelUsesGrid(u, install.id, doc0));
        if (user) {
          res.status(409).json({ error: `refused: ${user.id} still needs this datum grid, remove that water level first` });
          return;
        }
      }
      // The decline is saved BEFORE anything is removed: a failed save must not leave a deleted
      // companion that the next sweep quietly reinstalls.
      const cascade = planCascade(manifest, id, mgr.catalog.get().document);
      const alreadyDeclined = new Set(mgr.autoDownload.waterLevel().declined);
      const newlyDeclined: string[] = [];
      for (const declinedId of cascade.decline) {
        if (!mgr.autoDownload.decline(declinedId)) {
          for (const d of newlyDeclined) mgr.autoDownload.undecline(d);
          res.status(503).json({ error: 'could not save the removal choice, nothing was deleted; try again' });
          return;
        }
        if (!alreadyDeclined.has(declinedId)) newlyDeclined.push(declinedId);
      }
      // A missing file or folder = already gone = deleted. Anything else leaves a file behind. The REAL
      // parent must be inside the managed directory, so a symlinked folder cannot lead a delete out of it.
      const unlinkAll = (files: string[]): string | null => {
        for (const t of files) {
          const failure = unlinkManaged(mgr.dataDir, t);
          if (failure) return failure;
        }
        return null;
      };
      const mainFailure = unlinkAll(targets);
      if (mainFailure) {
        // Keep the install tracked: untracking it would hide the files that are still there.
        for (const d of newlyDeclined) mgr.autoDownload.undecline(d);
        mgr.onDataChanged?.();
        invalidatePublic();
        res.status(500).json({ error: `could not delete ${install.id}: ${mainFailure}` });
        return;
      }
      // What else goes with it (a region's companion water level, grids nobody
      // uses any more) is decided on the manifest as it was, before the removal.
      let next = removeInstall(manifest, id);
      const removed: string[] = [];
      const failed: string[] = [];
      const doc = mgr.catalog.get().document;
      // Water levels first, grids after: a grid is judged against the installs that
      // REMAIN (a water level that would not go keeps the grid it lists, or resolves
      // to in today's catalog).
      const extras = cascade.remove.flatMap((extraId) => manifest.installs.filter((i) => i.id === extraId));
      const ordered = [
        ...extras.filter((e) => e.type !== 'grib2-datum-separation'),
        ...extras.filter((e) => e.type === 'grib2-datum-separation'),
      ];
      for (const extra of ordered) {
        if (extra.type === 'grib2-datum-separation') {
          const inUse = next.installs.some((u) => u.type === 'grib2-waterlevel' && waterLevelUsesGrid(u, extra.id, doc));
          if (inUse) continue;
        }
        const extraTargets = extra.files.map((f) => path.join(mgr.dataDir, f)).filter((t) => isWithinManagedDir(t, mgr.dataDir));
        if (extraTargets.length !== extra.files.length || unlinkAll(extraTargets)) {
          failed.push(extra.id); // never delete outside the managed directory; or a file would not go: keep it tracked
          continue;
        }
        next = removeInstall(next, extra.id);
        removed.push(extra.id);
      }
      writeManifestAtomic(mgr.manifestPath, next);
      mgr.onDataChanged?.();
      invalidatePublic();
      res.json({ ok: true, ...(removed.length > 0 ? { removed } : {}), ...(failed.length > 0 ? { failed } : {}) });
      return;
    }

    const orphanMatch = /^orphan:(harmonic|grib|utcef|waterlevel):(.+)$/.exec(id);
    if (orphanMatch) {
      const [, tag, filename] = orphanMatch; // one shared Data Directory: the tag only matters for water level, which is confined to waterlevel/
      // The filename comes from the URL param. Forward-slash subpaths are
      // legitimate (catalog downloads land in subdirs, and the orphan scan
      // reports them that way) — but reject backslashes, parent traversal,
      // and absolute paths before it ever reaches path.join.
      // isWithinManagedDir below re-checks the resolved result regardless.
      if (filename.includes('\\') || filename.startsWith('/') || filename.split('/').includes('..')) {
        res.status(400).json({ error: 'refused: invalid filename' });
        return;
      }
      // Only the canonical spelling is accepted: `waterlevel/./datum/g.grb2` or `a//b` must not slip past the checks below.
      if (path.posix.normalize(filename) !== filename) {
        res.status(400).json({ error: 'refused: non-canonical filename' });
        return;
      }
      const target = path.join(mgr.dataDir, filename);
      // What a path is decides the rules, not the tag: anything under waterlevel/ is water-level data
      // (the in-flight, installed and symlink safeguards apply), and a water-level tag never reaches other data.
      // Case-insensitive: on a case-folding file system `Waterlevel/` is the same folder.
      const underWaterLevel = filename.toLowerCase().startsWith(`${WATERLEVEL_DIR}/`);
      if (underWaterLevel !== (tag === 'waterlevel')) {
        res.status(400).json({
          error: underWaterLevel ? 'refused: tag does not match a water-level path' : 'refused: path outside the water-level directory',
        });
        return;
      }
      if (!isWithinManagedDir(target, mgr.dataDir)) {
        res.status(400).json({ error: 'refused: path outside the managed directory' });
        return;
      }
      if (underWaterLevel) {
        const refused = waterLevelOrphanRefusal(mgr, filename, target);
        if (refused) {
          res.status(refused.status).json({ error: refused.error });
          return;
        }
      }
      // Idempotent: a file already removed outside the plugin (the list the
      // UI shows can predate that) has reached the requested state — answer
      // ok so the caller refreshes instead of retrying a delete that can
      // never succeed. Other failures (permissions, a directory) are real.
      try {
        fs.unlinkSync(target);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          mgr.onDataChanged?.();
          invalidatePublic();
          res.status(500).json({ error: `could not delete ${filename}: ${(e as NodeJS.ErrnoException).code ?? 'error'}` });
          return;
        }
      }
      mgr.onDataChanged?.();
      invalidatePublic();
      res.json({ ok: true });
      return;
    }

    res.status(404).json({ error: `unknown dataset id: ${id}` });
  });

  // Per-dataset auto-download opt-out (`enabled: false`) / re-include
  // (`enabled: true`). Only meaningful for manifest-tracked installs — an
  // orphan has no catalogSourceId for `runAutoUpdateSweep` to re-download
  // against.
  router.put('/datasets/:id/auto-update', (req, res) => {
    const id = req.params.id;
    const body = (req.body ?? {}) as { enabled?: unknown };
    if (typeof body.enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled must be a boolean' });
      return;
    }
    const manifest = readManifest(mgr.manifestPath);
    const install = manifest.installs.find((i) => i.id === id);
    if (!install) {
      res.status(404).json({ error: `unknown dataset id: ${id}` });
      return;
    }
    const updated = { ...install, autoUpdate: body.enabled };
    writeManifestAtomic(mgr.manifestPath, upsertInstall(manifest, updated));
    invalidatePublic();
    res.json({ ok: true, autoUpdate: body.enabled });
  });

  // Auto-download (issue #1): ONE setting — the interval, 0 = Off. Readable
  // by the read-only view (the dataset ids in lastSweep are public through
  // /datasets anyway); only admins change it.
  reads.get('/settings/auto-download', (_req, res) => {
    res.json(mgr.autoDownload.status());
  });

  router.put('/settings/auto-download', (req, res) => {
    const body = (req.body ?? {}) as { intervalHours?: unknown; includeWaterLevel?: unknown };
    // At least one of the two; each is validated on its own.
    if (body.intervalHours === undefined && body.includeWaterLevel === undefined) {
      res.status(400).json({ error: 'intervalHours or includeWaterLevel is required' });
      return;
    }
    if (body.intervalHours !== undefined && !isValidInterval(body.intervalHours)) {
      res.status(400).json({ error: `intervalHours must be one of ${JSON.stringify(mgr.autoDownload.status().choices)}` });
      return;
    }
    if (body.includeWaterLevel !== undefined && typeof body.includeWaterLevel !== 'boolean') {
      res.status(400).json({ error: 'includeWaterLevel must be a boolean' });
      return;
    }
    try {
      const status =
        body.includeWaterLevel === undefined
          ? mgr.autoDownload.setInterval(body.intervalHours as AutoDownloadInterval)
          : mgr.autoDownload.update({
              intervalHours: body.intervalHours as AutoDownloadInterval | undefined,
              includeWaterLevel: body.includeWaterLevel,
            });
      invalidatePublic();
      res.json(status);
    } catch (e) {
      res.status(503).json({ error: String((e as Error).message ?? e) });
    }
  });

  // Non-admins share one scan (see sharedRead) and never see the absolute
  // data directory; admins scan fresh and refresh the shared copy.
  const publicView = ({ path: _dataDir, ...rest }: StorageStats) => rest;
  const storageRead = sharedRead(() => statStorage(mgr.dataDir), publicView);
  reads.get('/storage', (req, res) => serveRead(req, res, storageRead));

  router.get('/cleanup-candidates', (req, res) => {
    const parsed = parseFloat(String(req.query.maxDistanceNm));
    const maxDistanceNm = Number.isFinite(parsed) && parsed >= 0 ? parsed : 50; // plausible day-sail/cruising default, tunable via the query param
    const vesselPosition = mgr.getVesselPosition();
    const manifest = readManifest(mgr.manifestPath);
    const doc = mgr.catalog.get().document;
    // A grid a water-level install still needs is never offered (deleting it would break that water level).
    const candidates = cleanupCandidates(manifest, doc, vesselPosition, maxDistanceNm).filter(
      (c) =>
        c.type !== 'grib2-datum-separation' ||
        !manifest.installs.some((u) => u.type === 'grib2-waterlevel' && waterLevelUsesGrid(u, c.id, doc)),
    );
    res.json({ vesselPosition, maxDistanceNm, candidates });
  });

  router.post('/downloads', (req, res) => {
    const body = (req.body ?? {}) as {
      sourceId?: string;
      region_id?: string;
      type?: 'forecast' | 'nowcast';
      variant?: string;
      filename?: string;
      refresh?: unknown;
    };
    if (!body.sourceId) {
      res.status(400).json({ error: 'sourceId is required' });
      return;
    }
    const selector: FileSelector = { region_id: body.region_id, type: body.type, variant: body.variant, filename: body.filename };
    try {
      const source = mgr.catalog.get().document?.sources.find((s) => s.id === body.sourceId);
      // `refresh: true` = an Update of something installed: it keeps the
      // install's origin and never brings back a declined companion.
      const refresh = body.refresh === true;
      // Datum grids are never installed by hand: they come with a water-level file and are only refreshed.
      if (mgr.catalog.get().document?.sources.find((s) => s.id === body.sourceId)?.type === 'grib2-datum-separation') {
        if (!refresh) {
          res.status(400).json({ error: 'datum-separation grids are installed with their water-level file; only a refresh is accepted' });
          return;
        }
      }
      // A refresh needs the install it refreshes (any type): otherwise it would be discarded after downloading, or overwrite a file copied there by hand.
      if (refresh && source) {
        const target = selectInstall(source, selector).installId;
        if (!readManifest(mgr.manifestPath).installs.some((i) => i.id === target)) {
          res.status(404).json({ error: `nothing to refresh: ${target} is not installed` });
          return;
        }
      }
      const job = mgr.downloads.start(body.sourceId, selector, refresh ? { refresh: true } : { origin: 'user' });
      // A decline is cleared when this job succeeds (onDownloadDone), not now: a failed download must not lose it.
      // The bytes are reserved on the shared budget (never refused: a manual download is the user's call).
      if (source) mgr.diskBudget?.reserve(job.id, manualReserveBytes(mgr, source, selector));
      res.json(job);
    } catch (e) {
      res.status(404).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  reads.get('/downloads', (req, res) => {
    res.json(mgr.downloads.list().map(jobFor(req)));
  });

  // Global completion feed (fixes "Update"/"Update all" appearing to do
  // nothing when no per-job SSE/poll subscription happens to be mounted for
  // that exact job — e.g. Map view, or a filter hiding the row): one
  // long-lived stream, independent of any specific job id, that emits every
  // job the moment it reaches a terminal state via `onAnyDone` (already
  // fires regardless of whether anyone called `onUpdate` for that job).
  // Registered BEFORE `/downloads/:id` below so the literal path wins.
  reads.get('/downloads/events', (req, res) => {
    const admitted = admitSse(req, res);
    if (!admitted) return;
    const release: () => void = admitted; // non-null alias for the hoisted cleanup() below
    const publicJob = jobFor(req);
    const raw = res as unknown as SseRes;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    // Flush immediately — some proxies/compression middleware hold headers
    // AND body back until the first write, so without this a client sees
    // nothing at all (not even the response headers) until the next
    // heartbeat, up to 15s later, or the next job completion, whichever
    // comes first (the per-job SSE route below doesn't hit this because it
    // always has a real `send(job)` to write right after `writeHead`).
    raw.write(':connected\n\n');
    const heartbeat = setInterval(() => {
      if (!closed) raw.write(':hb\n\n');
    }, 15_000);

    const unsubscribe = mgr.downloads.onAnyDone((job) => {
      if (!closed) raw.write(`data: ${JSON.stringify(publicJob(job))}\n\n`);
    });

    function cleanup(): void {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      release();
      raw.end();
    }

    raw.on('close', cleanup);
  });

  reads.get('/downloads/:id', (req, res) => {
    const job = mgr.downloads.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: `unknown download job: ${req.params.id}` });
      return;
    }
    res.json(jobFor(req)(job));
  });

  // SSE progress (PRD §9 Phase 2) — an upgrade layered on top of the polling
  // route above, not a replacement: the frontend falls back to polling if
  // this fails/isn't available, and this route itself sends an immediate
  // snapshot on connect so a client that subscribes after the job already
  // progressed (or even finished) still gets a correct current state rather
  // than waiting for an event that may never come.
  reads.get('/downloads/:id/events', (req, res) => {
    const job = mgr.downloads.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: `unknown download job: ${req.params.id}` });
      return;
    }
    const admitted = admitSse(req, res);
    if (!admitted) return;
    const release: () => void = admitted; // non-null alias for the hoisted cleanup() below
    const publicJob = jobFor(req);
    const raw = res as unknown as SseRes;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    const send = (j: DownloadJob) => {
      if (closed) return;
      raw.write(`data: ${JSON.stringify(publicJob(j))}\n\n`);
    };
    send(job);

    // A job that is already terminal will never fire another update, so the
    // snapshot is the whole stream — close now instead of holding a public
    // SSE slot open forever.
    const terminal = job.state === 'done' || job.state === 'error';
    const heartbeat = terminal
      ? undefined
      : setInterval(() => {
          if (!closed) raw.write(':hb\n\n');
        }, 15_000);
    let unsubscribe: () => void = () => {};
    function cleanup(): void {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe();
      release();
      raw.end();
    }

    if (terminal) {
      cleanup();
      return;
    }

    unsubscribe = mgr.downloads.onUpdate(req.params.id, (updated) => {
      send(updated);
      if (updated.state === 'done' || updated.state === 'error') cleanup();
    });

    raw.on('close', cleanup);
  });

  // `datasets` is the RESOLVED full stack (persisted order first, then any
  // unranked installs appended in type-order) so the webapp can render the
  // whole Phase 3 priority stack directly without re-deriving the merge.
  const resolvedStack = () =>
    resolveDatasetStack(mgr.getDatasetStack(), mgr.getPriority(), currentsInstalls(readManifest(mgr.manifestPath).installs));

  const priorityRead = sharedRead(() => ({
    order: mgr.getPriority(),
    default: DEFAULT_PRIORITY,
    datasets: resolvedStack().map((e) => e.id),
  }));
  reads.get('/priority', (req, res) => serveRead(req, res, priorityRead));

  router.put('/priority', (req, res) => {
    const body = (req.body ?? {}) as { order?: unknown; datasets?: unknown };
    if (body.order === undefined && body.datasets === undefined) {
      res.status(400).json({ error: 'order and/or datasets is required' });
      return;
    }
    if (body.order !== undefined && !isValidPriorityOrder(body.order)) {
      res.status(400).json({ error: 'order must be a permutation of ["grib2","utcef","harmonic"]' });
      return;
    }
    if (body.datasets !== undefined && !isValidDatasetStack(body.datasets)) {
      res.status(400).json({ error: 'datasets must be an array of unique install ids' });
      return;
    }
    if (body.order !== undefined) mgr.setPriority(body.order as SourceType[]);
    if (body.datasets !== undefined) mgr.setDatasetStack(body.datasets as string[]);
    invalidatePublic();
    res.json({ order: mgr.getPriority(), default: DEFAULT_PRIORITY, datasets: resolvedStack().map((e) => e.id) });
  });
}
