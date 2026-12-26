// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * signalk-tidal-currents — Signal K server plugin.
 *
 * Predicts tidal currents from two kinds of sources and makes them
 * available two ways:
 *
 *  Sources:
 *  - OpenCPN/XTide legacy ASCII harmonic files (HARMONIC + HARMONIC.IDX):
 *    station-based harmonic prediction.
 *  - GRIB2 files with gridded current fields (u/v, discipline 10 category
 *    1): positional bilinear + time interpolation, no stations involved.
 *
 *  Outputs:
 *  - Signal K v1 data model: publishes `environment.current` deltas
 *    (setTrue in radians, drift in m/s) predicted at the vessel position.
 *  - v2-style REST API at /signalk/v2/api/currents (also mirrored at the
 *    v1 plugin path /plugins/signalk-tidal-currents): station search,
 *    station and position timelines, and a point vector lookup.
 */

import { createRequire } from 'module';
import * as fs from 'fs';
import * as path from 'path';

import { registerRoutes, registerS100Routes, resolveVector, resolvedStationName, ApiState, RouterLike } from './api.js';
import { CURRENTS_API_PROPERTY, createCurrentsApi } from './currentsApi.js';
import { createChangeHub } from './changeEvents.js';
import type { S100ChangeReason } from './changeEvents.js';
import { S100_API_PROPERTY, createS100Api } from './currentsS100Api.js';
import { AUTO_DOWNLOAD_CHOICES, AutoDownloadController, createAutoDownloadScheduler } from './autoDownload.js';
import { createCatalogClient } from './catalog.js';
import type { CatalogDocument } from './catalogTypes.js';
import { DownloadEngine, cancelAllJobs, createDownloadEngine } from './downloads.js';
import { GRIB_EXT_RE, createGribSource, gribSlotCount } from './gribcurrents.js';
import { HarmonicsData, findHarmonicFiles, loadHarmonicsDir } from './harmonics.js';
import { createSseAdmission } from './sseAdmission.js';
import { ManagerReadRouterLike, ManagerRouterLike, ManagerState, registerManagerRoutes } from './managerApi.js';
import { ManifestInstall, currentsInstalls, readManifest } from './manifest.js';
import { createDiskBudget } from './storage.js';
import { installStillNeeded, onDownloadDone, reconcileDatumDeps, startPlannedCompanions } from './waterLevelCompanions.js';
import {
  DEFAULT_PRIORITY,
  DatasetRankEntry,
  SourceType,
  isValidPriorityOrder,
  loadPriorityOverride,
  resolveDatasetStack,
  savePriorityOverrideAtomic,
} from './priority.js';
import { UTCEF_EXT_RE, createUtcefSource, listDataFilesRecursive } from './utcef.js';
import { WATERLEVEL_DIR } from './waterLevelDatum.js';
import { createWaterLevelHolder } from './waterLevelHolder.js';

const PLUGIN_ID = 'signalk-tidal-currents';
// dist/index.js -> ../package.json (package.json is always shipped by npm).
const PLUGIN_VERSION: string = createRequire(import.meta.url)('../package.json').version;
const DEG2RAD = Math.PI / 180;

/** Inferred default catalog hosting URL — the signalk-router-data repo that actually generates and commits it weekly. The spec itself names no canonical URL, so this is a configurable default, not a hardcoded requirement. */
const DEFAULT_CATALOG_URL = 'https://raw.githubusercontent.com/marcelrv/signalk-router-data/main/tide-current-index.json';

interface Config {
  dataDir: string;
  preferGrib: boolean;
  publishDelta: boolean;
  updateSeconds: number;
  maxStationDistanceKm: number;
  catalogUrl: string;
  catalogRefreshHours: number;
  sourcePriority: SourceType[];
}

const DEFAULTS: Config = {
  dataDir: '',
  preferGrib: true,
  publishDelta: true,
  updateSeconds: 60,
  maxStationDistanceKm: 15,
  catalogUrl: DEFAULT_CATALOG_URL,
  catalogRefreshHours: 24,
  sourcePriority: DEFAULT_PRIORITY,
};

// Deliberately loose server typing: the plugin only touches a small,
// long-stable subset of the ServerAPI surface.
// Plugin's own storage root (Signal K's standard per-plugin data dir) — the
// single Data Directory everything lives under: harmonics, GRIB2, UTCEF
// (each in their own subfolder, purely the download engine's own tidiness
// convention — not required by anything that reads them), plus the
// manager's own bookkeeping (catalog cache, install manifest, priority
// override) at the root alongside them.
/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Manifest installs that have the fields the readers rely on (the file is hand-editable: a null or half-written entry is skipped, not a 500).
 * The `type` value is deliberately not checked against the known catalog types: an install of a type this version does not know
 * (e.g. a newer non-current GRIB product) keeps its files referenced, so they are never offered as `orphan:grib:` current sources.
 */
function wellFormedInstalls(manifestPath: string): ManifestInstall[] {
  return readManifest(manifestPath).installs.filter(
    (i) =>
      !!i &&
      typeof i.id === 'string' &&
      typeof i.type === 'string' &&
      i.type.length > 0 &&
      Array.isArray(i.files) &&
      i.files.every((f) => typeof f === 'string' && f.length > 0),
  );
}

function defaultDataDir(app: any): string {
  return app.getDataDirPath ? app.getDataDirPath() : '.';
}

/** Shared by the delta-publish loop and ManagerState.getVesselPosition — the one place that reads/validates navigation.position off the server API. */
function readVesselPosition(app: any): { lat: number; lon: number } | null {
  try {
    const pos = app.getSelfPath('navigation.position');
    const p = pos?.value ?? pos;
    if (typeof p?.latitude !== 'number' || typeof p?.longitude !== 'number') return null;
    return { lat: p.latitude, lon: p.longitude };
  } catch {
    return null;
  }
}

/** Stand-in for `ManagerState.autoDownload` before start() / after stop(), so a request then can't kick off a sweep against a stopped engine. */
const AUTO_DOWNLOAD_NOT_STARTED: AutoDownloadController = {
  status: () => ({
    intervalHours: 0,
    lastSweep: null,
    includeWaterLevel: false,
    declined: [],
    choices: AUTO_DOWNLOAD_CHOICES,
    nextCheckAt: null,
    running: false,
  }),
  setInterval: () => {
    throw new Error('plugin not started');
  },
  update: () => {
    throw new Error('plugin not started');
  },
  waterLevel: () => ({ includeWaterLevel: false, declined: [] }),
  // Nothing can be saved while stopped: a delete that must decline then answers 503 instead of deleting.
  decline: () => false,
  undecline: () => false,
  tick: async () => {},
  stop: () => {},
};

function pluginConstructor(app: any) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let catalogRefreshTimer: ReturnType<typeof setInterval> | null = null;
  let autoDownload: AutoDownloadController | null = null;
  let unsubscribeAnyDone: (() => void) | null = null;
  let unsubscribeCatalogRefreshed: (() => void) | null = null;
  let activeEngine: DownloadEngine | null = null;
  const state: ApiState = { data: null, error: 'not started' };
  let mountedV2 = false;
  let deltaPublished = false;
  // In-process API for other plugins (src/currentsApi.ts). One stable handle
  // per plugin instance that reads `state` live and rejects while stopped, so
  // it is emitted ONCE (the server caps PropertyValues at 1000 per name) and
  // stays valid across config saves.
  let running = false;
  const currentsApi = createCurrentsApi(state, () => running);
  let currentsApiEmitted = false;
  // Separate in-process handle for the S-100 side (src/currentsS100Api.ts, property `tidalCurrentsS100`):
  // same lifecycle as `currentsApi`. Creating it is one tiny frozen object; the S-100 code behind it loads on
  // the first `coverage()` call.
  // Change events (subproject 7): the hub is a listener Set + notify; with no listener every notify below is one size check.
  const changeHub = createChangeHub(state, () => running);
  const s100Api = createS100Api(state, () => running, changeHub);
  let s100ApiEmitted = false;

  // A stable object reference (like `state` above), mutated in place by
  // start() rather than reassigned — registerWithRouter/the v2 mount shim
  // may run before or after start() depending on server lifecycle, and route
  // handlers read these fields at REQUEST time, so this works either way.
  const mgr: ManagerState = {
    catalog: {
      get: () => ({ status: 'empty', document: null, fetchedAt: null, error: 'plugin not started', sourceUrl: '', warnings: [] }),
      refresh: async () => mgr.catalog.get(),
      isStale: () => false,
    },
    downloads: {
      start: () => {
        throw new Error('plugin not started');
      },
      get: () => undefined,
      list: () => [],
      cancel: () => {},
      onUpdate: () => () => {},
      onAnyDone: () => () => {},
      hasInFlight: () => false,
    },
    manifestPath: '',
    dataDir: '',
    getPriority: () => DEFAULT_PRIORITY,
    setPriority: () => {
      /* not started yet */
    },
    getDatasetStack: () => [],
    setDatasetStack: () => {
      /* not started yet */
    },
    apiState: state,
    getVesselPosition: () => readVesselPosition(app),
    autoDownload: AUTO_DOWNLOAD_NOT_STARTED,
  };

  const plugin: any = {
    id: PLUGIN_ID,
    name: 'Tidal Currents',
    description: 'Tidal current predictions from OpenCPN/XTide harmonic files and GRIB2 current fields',

    schema() {
      // Prefilled with the actual resolved default path (not an empty
      // sentinel) so the admin UI form shows it and a user can just click
      // Save without having to know or type a path.
      const defaultDir = defaultDataDir(app);
      return {
        type: 'object',
        properties: {
          dataDir: {
            type: 'string',
            title: 'Data Directory',
            description:
              'Single directory for all tidal-current data: a HARMONIC + HARMONIC.IDX pair, GRIB2 ' +
              'files (*.grb2, *.grib2, *.grb, *.grib), and UTCEF files (*.utcef, *.utcef.gz) are all ' +
              'found anywhere under this directory, searched recursively. The Tidal Currents Manager ' +
              'webapp organizes its own downloads into harmonic/grib/utcef subfolders (further split ' +
              'by region for GRIB2/UTCEF) purely for browsability — nothing requires that structure, ' +
              'so files you drop in yourself (e.g. from Saildocs, or an existing OpenCPN tcdata ' +
              'folder copied/symlinked in) work in any layout. New/updated files are picked up ' +
              'automatically within a minute, no restart needed.',
            default: defaultDir,
          },
          preferGrib: {
            type: 'boolean',
            title: 'Prefer GRIB over stations',
            description:
              'When both a GRIB grid and a harmonic station cover the position, use the GRIB ' +
              'forecast; stations remain the fallback outside GRIB coverage or beyond its time range. ' +
              '(Legacy — superseded by Source Priority below when set.)',
            default: DEFAULTS.preferGrib,
          },
          sourcePriority: {
            type: 'array',
            title: 'Source Priority',
            description:
              'Order to try the 3 source TYPES in when several cover a position (Phase 1: applies ' +
              'per data type, not per dataset). This is a fallback control surface — the Tidal ' +
              "Currents Manager webapp's reorder list is the primary way to change it, and any " +
              'change made there is saved independently of this form.',
            items: { type: 'string', enum: ['grib2', 'utcef', 'harmonic'] },
            default: DEFAULTS.sourcePriority,
          },
          publishDelta: {
            type: 'boolean',
            title: 'Publish environment.current',
            description: 'Publish the predicted set/drift at the vessel position as Signal K deltas',
            default: DEFAULTS.publishDelta,
          },
          updateSeconds: {
            type: 'number',
            title: 'Delta Update Period (s)',
            default: DEFAULTS.updateSeconds,
            minimum: 10,
          },
          maxStationDistanceKm: {
            type: 'number',
            title: 'Max Station Distance (km)',
            description:
              'Only use a station (UTCEF or harmonic) when a vector-capable one is within this range — ' +
              'for environment.current, the REST API and the map overlay alike; capped at 50 km ' +
              '(GRIB coverage is not distance-limited)',
            default: DEFAULTS.maxStationDistanceKm,
            minimum: 1,
          },
          catalogUrl: {
            type: 'string',
            title: 'Tide/Current Catalog URL',
            description:
              'Source of the downloadable-dataset catalog used by the Tidal Currents Manager webapp ' +
              '(schema 1.0.0, see signalk-router-data). Cached locally so the webapp keeps working ' +
              'offline after the first successful fetch.',
            default: DEFAULTS.catalogUrl,
          },
          catalogRefreshHours: {
            type: 'number',
            title: 'Catalog Refresh Interval (hours)',
            description: 'Re-fetch the catalog at most this often; a failed refresh keeps serving the last cached copy.',
            default: DEFAULTS.catalogRefreshHours,
            minimum: 1,
          },
        },
      };
    },

    start(options: Partial<Config>) {
      const config: Config = { ...DEFAULTS, ...options };
      const dataDir = config.dataDir && config.dataDir.trim() !== '' ? config.dataDir : defaultDataDir(app);

      // Create the directory (default or user-specified) if missing, so
      // saving the config is enough — no manual mkdir before dropping in a
      // HARMONIC pair, GRIB2, or UTCEF files. Mode 0o777 (not 0o666): a
      // directory needs its execute/search bit for others to traverse into
      // it or open files inside by path, not just the read/write bits —
      // omitting x would make the directory unusable to any other account
      // despite "permissions" nominally being set. Runs on every start(),
      // not just first creation, so a directory that ended up
      // owned/restricted by a different account (e.g. a server run as root
      // vs. a non-root Docker user) self-heals instead of failing with
      // EACCES on next use. mkdirSync's mode is subject to the process
      // umask, so chmod afterwards to force it exactly. On Windows, POSIX
      // mode bits mostly don't apply (chmod there only toggles the
      // read-only attribute) — harmless no-op, not an error.
      try {
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o777 });
        fs.chmodSync(dataDir, 0o777);
      } catch (e) {
        console.warn(`[${PLUGIN_ID}] could not create/chmod directory ${dataDir}: ${e}`);
      }

      state.grib = createGribSource(dataDir, undefined, () => changeHub.notify('reload'));
      state.utcef = createUtcefSource(dataDir, undefined, () => changeHub.notify('reload'));
      state.preferGrib = config.preferGrib;
      // One station reach for REST, /grid and the deltas (capped at 50 km in stationReachKm).
      state.maxStationKm = config.maxStationDistanceKm;

      // Tidal Currents Manager (PRD docs/PRD-tidal-currents-manager.md, Phase
      // 1): catalog fetch/cache, download engine, and source-type priority.
      // priority.json (written by the webapp's reorder list) takes
      // precedence over the plain config form's sourcePriority, which is
      // just the initial/admin-form fallback.
      const priorityOverride = loadPriorityOverride(dataDir);
      let currentPriority: SourceType[] =
        priorityOverride.order ?? (isValidPriorityOrder(config.sourcePriority) ? config.sourcePriority : DEFAULT_PRIORITY);
      // Per-dataset stack (PRD §5.3 Phase 3) — persisted install ids, top wins.
      let currentDatasets: string[] = priorityOverride.datasets;
      state.sourcePriority = currentPriority;

      const catalogClient = createCatalogClient({
        url: config.catalogUrl && config.catalogUrl.trim() !== '' ? config.catalogUrl : DEFAULT_CATALOG_URL,
        cacheFile: path.join(dataDir, 'catalog-cache.json'),
        pluginVersion: PLUGIN_VERSION,
      });
      const manifestPath = path.join(dataDir, 'install-manifest.json');
      const downloadEngine = createDownloadEngine({
        dataDir,
        manifestPath,
        catalog: catalogClient,
        catalogUrl: config.catalogUrl && config.catalogUrl.trim() !== '' ? config.catalogUrl : DEFAULT_CATALOG_URL,
        // A water-level job that outlived what it was for must not leave an install behind.
        keepInstall: (install, manifest) => installStillNeeded(manifest, catalogClient.get().document, install),
      });
      mgr.catalog = catalogClient;
      mgr.downloads = downloadEngine;
      activeEngine = downloadEngine;
      mgr.diskBudget = createDiskBudget(dataDir, downloadEngine);
      mgr.manifestPath = manifestPath;
      // Water level for S-100: nothing is loaded here, the holder imports its loader on the first request that needs it.
      state.waterLevel = createWaterLevelHolder(
        dataDir,
        manifestPath,
        undefined,
        undefined,
        () => changeHub.notify('reload'),
        () => state.utcef?.get()?.heightGrids ?? [],
      );

      mgr.dataDir = dataDir;
      // Version info for the /coverage ETags: read from the manifest at request time (no cache, nothing read at start).
      // An install whose file list no longer equals the one the served rank was built from (a manifest edit the 5 s rank
      // check has not seen yet) is left without a version: its sha256 would describe files other than the ones served.
      // Water-level installs are never in rankCache, so they always get no version; /coverage reads versions only for
      // current sources today: revisit if water-level sources start using datasetVersions.
      state.datasetVersions = () => {
        const ranked = new Map(rankCache.map((e) => [e.id, e.files]));
        const sameFiles = (a: readonly string[], b: readonly string[] | undefined): boolean =>
          !!b && new Set(a).size === new Set(b).size && a.every((f) => b.includes(f));
        return new Map(
          wellFormedInstalls(manifestPath).map((i) => [
            i.id,
            sameFiles(i.files, ranked.get(i.id))
              ? {
                  ...(i.cycle !== undefined ? { cycle: i.cycle } : {}),
                  ...(i.downloaded_at !== undefined ? { downloadedAt: i.downloaded_at } : {}),
                  ...(i.sha256 !== undefined ? { sha256: i.sha256 } : {}),
                }
              : {},
          ]),
        );
      };

      // Memoized per-dataset rank for resolveVector (PRD §5.3 Phase 3). It
      // runs per timeline SAMPLE, so the manifest/dirs can't be re-read per
      // call: re-check at most every 5 s, rebuild only on actual change.
      // Manually-dropped (orphan) grib/utcef files join the rank as pseudo-
      // datasets in the type-ordered tail — otherwise ANY manifest install
      // (even a far-away harmonic station set) would outrank a nearby file
      // the user dropped in by hand, purely because orphans aren't in the
      // manifest. The legacy harmonic pair needs no pseudo-entry: harmonic
      // entries probe the whole legacy source, and the type-rank fallback
      // pass covers it regardless.
      let rankCache: DatasetRankEntry[] = [];
      let rankStamp = '';
      let rankCheckedAt = -Infinity;
      const invalidateRank = () => {
        rankCheckedAt = -Infinity;
        rankStamp = '';
      };
      state.datasetRank = () => {
        const now = Date.now();
        if (now - rankCheckedAt >= 5_000) {
          rankCheckedAt = now;
          let stamp = 'absent';
          try {
            const st = fs.statSync(manifestPath);
            stamp = `${st.size}:${st.mtimeMs}`;
          } catch {
            // no manifest yet — keep the sentinel stamp
          }
          const gribFiles = listDataFilesRecursive(dataDir, GRIB_EXT_RE, 4, [WATERLEVEL_DIR]);
          const utcefFiles = listDataFilesRecursive(dataDir, UTCEF_EXT_RE);
          stamp += `|${gribFiles.join(',')}|${utcefFiles.join(',')}|${currentDatasets.join(',')}|${currentPriority.join(',')}`;
          if (stamp !== rankStamp) {
            rankStamp = stamp;
            const allInstalls = wellFormedInstalls(manifestPath);
            const referenced = new Set(allInstalls.flatMap((i) => i.files));
            const installs = currentsInstalls(allInstalls);
            const orphans = [
              ...gribFiles.filter((f) => !referenced.has(f)).map((f) => ({ id: `orphan:grib:${f}`, type: 'grib2' as const, files: [f] })),
              ...utcefFiles.filter((f) => !referenced.has(f)).map((f) => ({ id: `orphan:utcef:${f}`, type: 'utcef' as const, files: [f] })),
            ];
            // Installs before orphans: resolveDatasetStack's type sort is
            // stable, so within a type, manifest installs keep outranking
            // unmanaged files.
            rankCache = resolveDatasetStack(currentDatasets, currentPriority, [...installs, ...orphans]);
          }
        }
        return rankCache;
      };

      // A GRIB2/UTCEF source only re-stats its directory at most once every
      // checkIntervalMs (60s), and the rank above at most every 5 s — fine
      // for "dropped a file in by hand", but a catalog-driven download
      // completing (via this same engine) or a dataset removed through the
      // manager could sit unserved (or keep being served) for up to a
      // minute, with a stale rank on top, and the plugin status text never
      // reflected new data at all until the next restart. Force an immediate
      // recheck of all three + a status refresh the moment ANY job succeeds
      // or a dataset is deleted.
      const onDataChanged = (reason: S100ChangeReason = 'download') => {
        if (!running) return; // a job finishing after stop() must not reload data or touch the status of a stopped plugin
        changeHub.notify(reason);
        // Legacy harmonics have no reload throttle of their own: make state.data match the files on disk
        // (a deleted pair clears it, a downloaded one loads it), but only when the pair changed.
        if (harmonicStamp() !== loadedStamp) attemptLoad();
        state.grib?.invalidate();
        state.utcef?.invalidate();
        state.waterLevel?.invalidate();
        invalidateRank();
        updateStatus();
      };
      // S-100 change events: before each snapshot (only when somebody listens) the loaders are brought up to date with the
      // disk, since the snapshot's current ETags come from live file stats while the loaders re-stat at most once a minute
      // (water level: the snapshot refreshes the holder itself, and its ETags hash the load signatures).
      // Note: a broken harmonic pair, or a GRIB/UTCEF directory with an unstable file (pendingRetry), is re-parsed on each run
      // while somebody listens (at most one run per debounce window; an unstable UTCEF file triggers the next run itself until it settles); accepted.
      state.refreshSources = () => {
        if (harmonicStamp() !== loadedStamp) attemptLoad();
        state.grib?.invalidate();
        state.grib?.get();
        state.utcef?.invalidate();
        state.utcef?.get();
        invalidateRank(); // a file the reloads just found gets its stack id and priority in this snapshot, not after the 5 s rank memo
      };
      // The manifest's CONTENT (small), not its size and mtime: a coarse-mtime filesystem can hide a same-size rewrite.
      const manifestStamp = (): string => {
        try {
          return fs.readFileSync(manifestPath, 'utf8');
        } catch {
          return 'none';
        }
      };
      unsubscribeAnyDone?.();
      unsubscribeAnyDone = downloadEngine.onAnyDone((job) => {
        if (job.state !== 'done') return;
        onDataChanged('download');
        // Water-level companions (8d): reads one boolean and the job's type
        // when the switch is off, nothing else.
        const manifestBefore = manifestStamp();
        // The follow-up may rewrite the manifest (a datum grid recorded in `datumDeps`), which changes which grid a
        // water-level source is served through and so its etag, after the debounce of the line above. Only when it did
        // (also when it failed halfway): compared by its content.
        const afterFollowUp = () => {
          if (!running || manifestStamp() === manifestBefore) return;
          state.waterLevel?.invalidate();
          changeHub.notify('download');
        };
        onDownloadDone(
          mgr,
          job,
          () => mgr.autoDownload.waterLevel(),
          (id) => mgr.autoDownload.undecline(id),
        )
          .then(afterFollowUp, (e) => {
            afterFollowUp();
            throw e;
          })
          .catch((e) => console.warn(`[${PLUGIN_ID}] water-level follow-up failed: ${e}`));
      });
      mgr.onDataChanged = onDataChanged;
      // A catalog refresh can set or withdraw a datum_validated flag; with auto-download Off no sweep would pick that up.
      // The cached catalog is reconciled at start too: a refresh that finished while the plugin was stopped saved it unreconciled.
      const reconcileWith = (doc: CatalogDocument | null) => {
        if (!running || !doc || !fs.existsSync(path.join(dataDir, WATERLEVEL_DIR))) return;
        reconcileDatumDeps({ manifestPath, dataDir, onDataChanged }, doc);
      };
      unsubscribeCatalogRefreshed?.();
      unsubscribeCatalogRefreshed = catalogClient.onRefreshed?.((s) => reconcileWith(s.document)) ?? null;

      mgr.getPriority = () => currentPriority;
      mgr.setPriority = (order) => {
        currentPriority = order;
        state.sourcePriority = order;
        savePriorityOverrideAtomic(dataDir, order, currentDatasets);
        invalidateRank();
        changeHub.notify('priority');
      };
      mgr.getDatasetStack = () => currentDatasets;
      mgr.setDatasetStack = (ids) => {
        currentDatasets = ids;
        savePriorityOverrideAtomic(dataDir, currentPriority, ids);
        invalidateRank();
        changeHub.notify('priority');
      };

      // Fire-and-forget: refresh the catalog if there's no cached copy yet,
      // the cached one is older than catalogRefreshHours, or it was written
      // by a different plugin version (an upgrade may accept more source
      // types). Never blocks start() — the webapp renders "Last catalog
      // sync: X ago" from whatever's cached in the meantime (PRD §5.5 / §9
      // offline criterion).
      const staleAfterMs = Math.max(1, config.catalogRefreshHours) * 3600_000;
      if (catalogClient.isStale(staleAfterMs)) {
        catalogClient.refresh().catch((e) => {
          console.warn(`[${PLUGIN_ID}] catalog refresh failed: ${e}`);
        });
      }
      // Recurring refresh: the check above only fires once, at start() — a
      // plugin instance commonly runs for weeks unattended on a boat, so
      // without this the catalog (and therefore sha256-based update
      // detection, and auto-update below) would only ever see new data
      // after a server restart.
      catalogRefreshTimer = setInterval(() => {
        catalogClient.refresh().catch((e) => {
          console.warn(`[${PLUGIN_ID}] catalog refresh failed: ${e}`);
        });
      }, staleAfterMs);

      // Auto-download (issue #1): a scheduled "Update All". Its interval is
      // set from the webapp (auto-download.json), not this plugin config; the
      // scheduler checks every few minutes whether a sweep is due, plus once
      // shortly after start().
      autoDownload?.stop();
      autoDownload = createAutoDownloadScheduler(mgr, {
        log: (msg) => console.log(`[${PLUGIN_ID}] ${msg}`),
        catchUp: (declined, stillOn) => startPlannedCompanions(mgr, declined, stillOn).then(() => undefined),
      });
      mgr.autoDownload = autoDownload;

      const updateStatus = () => {
        const parts: string[] = [];
        if (state.data) {
          const currents = state.data.stations.filter((s) => s.isCurrent).length;
          parts.push(`${state.data.stations.length} stations (${currents} current)`);
        }
        const g = state.grib?.get();
        if (g && g.series.length > 0) {
          parts.push(`${g.files.length} GRIB file(s), ${g.series.length} grid(s), ${gribSlotCount(g)} forecast times`);
        }
        const u = state.utcef?.get();
        if (u && u.currentStations.length > 0) {
          parts.push(`${u.currentStations.length} UTCEF current station(s)`);
        }
        if (u?.heightGrids) parts.push(`${u.heightGrids.length} tidal height grid(s)`);
        if (parts.length > 0) {
          app.setPluginStatus(`Loaded ${parts.join(' + ')}`);
        } else {
          app.setPluginError(
            `No current data: ${state.error ?? 'no harmonics pair'}, no GRIB2 files, and no UTCEF ` + `files found under ${dataDir}`,
          );
        }
      };

      /** Which harmonic pair `state.data` was loaded from (path + size + mtime), so a data change reloads only when it differs. */
      const harmonicStamp = (): string => {
        const pair = findHarmonicFiles(dataDir);
        if (!pair) return 'none';
        return [pair.harmonic, pair.idx]
          .map((f) => {
            try {
              const st = fs.statSync(f);
              return `${f}:${st.size}:${st.mtimeMs}`;
            } catch {
              return `${f}:gone`;
            }
          })
          .join('|');
      };
      let loadedStamp = 'none';
      const attemptLoad = (): boolean => {
        const stamp = harmonicStamp();
        try {
          const data: HarmonicsData = loadHarmonicsDir(dataDir);
          // A file replaced between the stamp and the read (and maybe restored since) would leave stale data under a matching stamp.
          loadedStamp = harmonicStamp() === stamp ? stamp : '';
          state.data = data;
          state.error = null;
          updateStatus();
          return true;
        } catch (e) {
          // A pair that is confirmed missing is a settled state. A load that failed with the files present (a
          // temporary read error, or a broken pair) clears the stamp, so the next data change always retries - even
          // when the pair it then selects is the one that was loaded before the failure.
          loadedStamp = stamp === 'none' ? stamp : '';
          state.data = null;
          state.error = e instanceof Error ? e.message : String(e);
          updateStatus();
          return false;
        }
      };

      attemptLoad(); // routes stay mounted below and report 503 if this failed

      // Mount the v2-style domain API (same routes as the v1 plugin path)
      // directly on the underlying express app via a prefix shim — avoids a
      // runtime dependency on express itself. Mounted regardless of whether
      // the initial load succeeded, same as the v1 path (registerWithRouter).
      if (!mountedV2 && typeof app.get === 'function') {
        try {
          const V2_BASE = '/signalk/v2/api/currents';
          const prefixed: RouterLike = {
            get: (p, h) => app.get(p === '/' ? V2_BASE : V2_BASE + p, h),
          };
          // Prediction API only — the Tidal Currents Manager routes live
          // solely on the /plugins path (see registerWithRouter), where
          // signalk-server enforces per-route admin/readonly permissions.
          registerRoutes(prefixed, state);
          mountedV2 = true;
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] could not mount /signalk/v2/api/currents: ${e}`);
        }
      }

      if (config.publishDelta) {
        const publish = () => {
          try {
            const pos = readVesselPosition(app);
            if (!pos) return;
            const resolved = resolveVector(state, pos.lat, pos.lon, Date.now());
            if (!resolved || resolved.sample.direction === null) return;
            const origin =
              resolved.source === 'grib'
                ? 'GRIB2 forecast grid'
                : `${resolved.source === 'utcef' ? 'UTCEF' : 'station'}: ${resolvedStationName(resolved)}, ${resolved.distanceKm} km`;
            deltaPublished = true;
            app.handleMessage(PLUGIN_ID, {
              updates: [
                {
                  values: [
                    {
                      path: 'environment.current',
                      value: {
                        setTrue: resolved.sample.direction * DEG2RAD,
                        drift: Math.abs(resolved.sample.speedKn) * 0.514444,
                      },
                    },
                  ],
                  meta: [
                    {
                      path: 'environment.current',
                      value: {
                        description: `Predicted tidal current (${origin})`,
                      },
                    },
                  ],
                },
              ],
            });
          } catch {
            // vessel position not available yet — try again next tick
          }
        };
        publish();
        timer = setInterval(publish, Math.max(10, config.updateSeconds) * 1000);
      }

      // Last, so the handle never serves a start() that threw halfway (the
      // server then shows the plugin as failed). The emit follows `running`:
      // an onPropertyValues callback runs synchronously and may call at once.
      running = true;
      changeHub.onStart(); // a new instance id; listeners (if any) get the 'restart' event
      try {
        reconcileWith(catalogClient.get().document);
      } catch (e) {
        console.warn(`[${PLUGIN_ID}] datum flag reconcile at start failed: ${e}`);
      }
      if (!currentsApiEmitted && typeof app.emitPropertyValue === 'function') {
        try {
          app.emitPropertyValue(CURRENTS_API_PROPERTY, currentsApi);
          currentsApiEmitted = true;
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] could not emit ${CURRENTS_API_PROPERTY}: ${e}`);
        }
      }
      if (!s100ApiEmitted && typeof app.emitPropertyValue === 'function') {
        try {
          app.emitPropertyValue(S100_API_PROPERTY, s100Api);
          s100ApiEmitted = true;
        } catch (e) {
          console.warn(`[${PLUGIN_ID}] could not emit ${S100_API_PROPERTY}: ${e}`);
        }
      }
    },

    stop() {
      running = false;
      changeHub.onStop(); // drops pending work, ends the /s100/events connections; in-process listeners stay registered
      unsubscribeAnyDone?.();
      unsubscribeAnyDone = null;
      unsubscribeCatalogRefreshed?.();
      unsubscribeCatalogRefreshed = null;
      // The old engine must not keep running: a job finishing after a restart would commit without the
      // completion handler (datumDeps, grid request, undecline) that was just removed.
      if (activeEngine) cancelAllJobs(activeEngine);
      activeEngine = null;
      // A manager delete after stop must not refresh the status over 'Stopped'.
      mgr.onDataChanged = undefined;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (catalogRefreshTimer) {
        clearInterval(catalogRefreshTimer);
        catalogRefreshTimer = null;
      }
      if (autoDownload) {
        autoDownload.stop();
        autoDownload = null;
        mgr.autoDownload = AUTO_DOWNLOAD_NOT_STARTED;
      }
      if (deltaPublished) {
        app.handleMessage(PLUGIN_ID, {
          updates: [
            {
              values: [
                {
                  path: 'environment.current',
                  value: { setTrue: null, drift: null },
                },
              ],
            },
          ],
        });
        deltaPublished = false;
      }
      state.data = null;
      state.grib = null;
      state.utcef = null;
      state.error = 'stopped';
      state.datasetVersions = undefined;
      state.refreshSources = undefined;
      state.waterLevel = null;
      app.setPluginStatus('Stopped');
    },

    /**
     * Mounts the v1 plugin path: /plugins/signalk-tidal-currents/… — admin-only
     * by default. signalk-server ≥ 2.35 lets a plugin mark individual routes
     * readable by read-only users via router.access('readonly'); the
     * prediction API and the manager's read-only view use it so the manager
     * webapp can browse on a locked-down server (e.g. a public demo with
     * allow_readonly). Older servers: everything stays admin-only.
     */
    registerWithRouter(router: RouterLike & ManagerRouterLike & { access?: (level: 'readonly') => RouterLike & ManagerReadRouterLike }) {
      const reads: RouterLike & ManagerReadRouterLike = typeof router.access === 'function' ? router.access('readonly') : router;
      registerRoutes(reads, state);
      // S-100 (/coverage): this router only, never the /signalk/v2/api/currents mount (it has no access gate).
      // True unless the server runs the dummy (security disabled) strategy, so a request lacking a principal fails closed — never admin — with security on.
      // One SSE admission (one counter) serves the manager's /downloads/events feeds and /s100/events.
      const securityEnabled = () => {
        const sec = app.securityStrategy;
        return !!sec && !(typeof sec.isDummy === 'function' && sec.isDummy());
      };
      const sseAdmission = createSseAdmission(securityEnabled);
      registerS100Routes(reads, state, () => running, { hub: changeHub, admission: sseAdmission });
      registerManagerRoutes(router, mgr, reads, {
        sseAdmission,
        securityEnabled,
      });
    },

    getOpenApi: () => openApiSpec,
  };

  return plugin;
}

/** What was agreed with the charts provider (tidal-currents#19); carried on every S-100 operation as `x-decisions`. */
const S100_DECISIONS = [
  'Transport: the charts provider reads the in-process PropertyValue `tidalCurrentsS100` (`{ apiVersion, coverage(), s111(), s104(), onChange() }`), which returns the same answers as these routes. HTTP stays for other clients and tests.',
  'Files: grid and station data are separate files (one dataCodingFormat per file), as /coverage `files[]` splits them. The provider keys datasets by FILE NAME: every file answer must carry a distinct file name (see `Content-Disposition` on /s111 and /s104; `fileName` in the in-process answer).',
  "Time axes: instances with different time steps (GRIB 1 h, UTCEF 30 min) in one file, and an instance that is FILL at a step where another has data, are fine for the provider's reader.",
  'Bounds: a file whose box crosses +-180 states ISO 19115 bounds, west > east within -180..180 (as /coverage reports them). @dirkwa/s-100 1.4.1 writes that, root bounds included.',
];

const S100_BBOX_PARAM = {
  name: 'bbox',
  in: 'query',
  required: true,
  schema: { type: 'string' },
  description:
    '"west,south,east,north" in degrees, longitudes -180..180. west > east is a box crossing +-180 (e.g. "170,-10,-170,10"), except that +-180 are one meridian: "180,-10,-170,10" is the plain box from -180 and "170,-10,-180,10" the plain box to 180 (neither crosses). ' +
    'west == east is refused, and so is "180,-10,-180,10"; the whole world is "-180,-90,180,90". Give it once: a repeated bbox is a 400.',
};

const S100_ERROR_RESPONSE = (description: string) => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});

const S100_SOURCE_PARAM = (description: string) => ({
  name: 'source',
  in: 'query',
  schema: { type: 'string', default: 'merged' },
  description,
});

/**
 * The S-100 part of the API as a standalone OpenAPI document (`npm run openapi:dump` writes it to
 * docs/s100-openapi.json for tidal-currents#19) and, merged, of the plugin's `getOpenApi`.
 * Importing this runs nothing: it is a plain object. `/coverage`, `/s111` and `/s104` are implemented.
 */
const s100OpenApi = {
  openapi: '3.0.0',
  info: {
    title: 'Tidal Currents S-100 API',
    version: '0.1.0',
    description:
      'S-111 surface currents and S-104 water level from the Tidal Currents plugin. `/coverage`, `/s111`, `/s104` and the change feed `/s100/events` are implemented ' +
      '(plugin router only, and in process on `tidalCurrentsS100`). Vertical datum mapping is provisional (router-data#29).',
  },
  'x-decisions': S100_DECISIONS,
  // The standalone document is served on its own, so its paths are relative to the plugin router.
  servers: [{ url: '/plugins/signalk-tidal-currents' }],
  paths: {
    '/coverage': {
      get: {
        summary: 'What S-100 data can be served for a box',
        'x-status': 'implemented',
        'x-decisions': S100_DECISIONS,
        description:
          'Metadata only: nothing is sampled. One `sources[]` entry per dataset that has data inside the box (a dataset with nothing in the box ' +
          "is not listed), in the user priority order (`rank` is the position), with the dataset's full extent, native resolution, time range and " +
          'steps (ISO 8601 durations), depth, `nodesInBox`, version and ETag. A grid dataset whose slots have different depths is listed once per ' +
          'depth (same `id`, own `depth`, `time` (only the slots of that depth) and `nodesInBox`, filed in the matching `files[]` group): select a depth ' +
          "with the `depth` parameter of /s111; `depth` is required only when more than one depth would contribute values to the /s111 response (a depth whose values are all shadowed, or all land/NaN in the response, does not count: only depths that contribute values count; with an explicit `source=` there is no ownership step, all of that dataset's values in the window count; the window and its bracketing slots, the last at or before start and the first at or after end, are considered, across all datasets); otherwise that single depth is returned. Only the shallowest complete level per valid time of a file " +
          'is loaded, so a deeper entry lacks the times at which a shallower level exists (known limitation). ' +
          '`files[]` says how the sources split into files: S-111 by layout (grid, stations) and depth, S-104 by vertical datum; ' +
          'a source that cannot be served (`s104Eligible: false`) is in no file. Data coding format: 2 = regular grid, 1 = fixed stations. ' +
          "Manager actions (download, delete, priority change) show at once. A file replaced outside the manager is picked up when the loader re-reads it (the GRIB/UTCEF sources re-stat their directory about every 60 s), and in that window a source ETag may change before the body does. The ETag contract is the body `etag`; the route sets no HTTP ETag or conditional handling itself, but the host's HTTP layer (Express) may add its own weak HTTP ETag and answer 304 to If-None-Match, which clients should not rely on. " +
          'Also available in process: `coverage(bbox, { quantity })` on the separate `tidalCurrentsS100` PropertyValue (`apiVersion` 1), with the same JSON. ' +
          'Registered on `/plugins/signalk-tidal-currents` only, not on `/signalk/v2/api/currents`. ' +
          'With data loaded, a box without sources answers 200 with empty `files` and `sources`.\n\n' +
          'Water level (S-104): the plugin lists the water-level files of its `waterlevel/` folder (downloaded by the manager, or dropped there) and the height grids of UTCEF 1.2.0 files, loaded on the first request that asks for ' +
          'water level; nothing is loaded when there is neither. A height grid is an astronomical source (`kind` harmonicPrediction, `dataDynamicity` 2): valid at any time, so `time.start` / `time.end` are null, ' +
          'with its datum from the file itself; its id can equal that of the currents of the same install (tell them apart by `quantity`). One entry per grid geometry and served datum. Each GRIB FILE has its own vertical datum, ' +
          'taken from the install manifest, else from the `_wl_<tag>` of its name (router-data rule R1); none, an unknown tag, or the two disagreeing = unknown, never defaulted ' +
          '(listed, not eligible, with the reason). Vertical datum vocabulary (router-data#45), ' +
          'with the S-100 code each maps to (PROVISIONAL, router-data#29): `msl` = 3, `lat` = 23, `mllw` = 12, `bscd2000` = 44, `lwd` = 24 (localDatum, a generic code: the name `lwd` says it is Low Water Datum, a height that differs between the lakes, and the source says which lake); `model_native`, `chs_cd`, ' +
          '`igld85` have no code yet (null, not eligible); `lwd` is never converted to another datum. ' +
          '`datum_method`: `raw`, `model_mdt`, `model_mean`, `provider_field`, `official_grid`, `tide_model_grid`, `gauge_offsets`. A file is S-104 eligible when its datum has a code, is not `model_native` and the method ' +
          'is not `raw`; otherwise through a datum-separation grid of the same region with the identical grid (`level_to = level_from + separation`, chart datum preferred): ' +
          "`datum` / `datumMethod` stay the file's own, `servedDatum` / `via` / `s100VerticalDatum` describe what is served. `datumValidated` is true when " +
          "the served datum passed tide-gauge validation: through the separation grid's own flag, which counts only when the installed grid's sha256 matches the catalog (router-data#56), or, for a file served on its own " +
          "chart datum, the catalog's `datum_validated` on that file (router-data#55); else false. `nodesInBox` counts the box's nodes with a value (in the first slot that has one; for a not-eligible series, in any slot); a series with none is not listed. " +
          'A water-level source id is the manifest install id (suffixed `@<datum>:<grid>` when one install yields several series), or `wl:<file>` for a hand-dropped file. A water-level load that fails is logged and left out: the currents answer is unaffected.',
        parameters: [
          S100_BBOX_PARAM,
          {
            name: 'quantity',
            in: 'query',
            schema: { type: 'string', enum: ['current', 'waterLevel'] },
            description: 'Only this quantity. Absent: both.',
          },
        ],
        responses: {
          '200': {
            description: 'Coverage of the box.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/CoverageResponse' } } },
          },
          '304': {
            description:
              'No body. Not produced by the plugin: it can only come from the host HTTP layer (the Express weak ETag) answering If-None-Match. Clients must not rely on it; the body `etag` is the contract.',
          },
          '400': S100_ERROR_RESPONSE(
            'Bad or repeated bbox, or a quantity other than current / waterLevel. Only answered once data the request can use is loaded (current data, or water level for the default and `quantity=waterLevel`; an invalid quantity never counts water level): while none is, the same request gets 503.',
          ),
          '500': S100_ERROR_RESPONSE('The coverage could not be computed. Fixed message `coverage unavailable`: no internal detail.'),
          '503': S100_ERROR_RESPONSE(
            'The plugin is stopped, or no data is loaded at all (no GRIB, UTCEF or harmonic current data and, unless `quantity=current`, no water-level data either: water level alone answers the default and `quantity=waterLevel` with 200). Takes precedence over parameter validation: an invalid bbox or quantity gets 503 while no data the request can use is loaded, and 400 once it is. Water level counts only for the default and `quantity=waterLevel`, so with water level alone an invalid quantity gets 503. Fixed messages: no internal detail.',
          ),
        },
      },
    },
    '/s100/events': {
      get: {
        summary: 'Server-sent events: what changed in the S-100 data (change feed)',
        'x-status': 'implemented',
        description:
          'The same events as `onChange(listener)` on the in-process `tidalCurrentsS100` handle. An event is a DIFF of what /coverage lists ' +
          '(box independent): per entry `added`, `updated` (its `etag` changed), `removed`, or `reranked` (same `etag`, the priority order moved), ' +
          'each with the area it affects (`bbox`, west > east crosses +-180, null = everything). Triggers: a download, a delete, a priority or stack change and a file ' +
          'dropped in by hand, coalesced into one event (500 ms after the last trigger, at most 2 s); an event is never empty, except the `restart` event, which may list no entry (it tells you the new `instance`). `rank` is the position in the full, box-independent listing (not the in-box rank of /coverage), and moving one entry can mark every entry whose relative place moved as `reranked`. The listing is built without counting nodes, so a dataset, depth or water-level series with no valued node in any box can appear as an extra `added` entry that /coverage never lists (harmless). A hand change in `waterlevel/` is noticed only when a change event run (any trigger) or an S-100 request checks the folder (no timer polls it). Framing: `:connected`, then `event: ready` ' +
          '(`{instance, seq}`, sent once the plugin holds its baseline: whatever changes after it arrives as an event; while the baseline keeps failing a client gets only `:connected` and heartbeats until it succeeds), then `event: change` with `id: <seq>` and the event as `data`; `:hb` every 15 s; `event: stopped` when the plugin stops, then the ' +
          'stream ends. Consumer flow: wait for `ready`, THEN read /coverage; on each event (a) re-read /coverage for every query box you hold that intersects a change `bbox` (catches `added` datasets that intersect no cached file, and changes that landed during the first read) and (b) revalidate (If-None-Match) your cached files whose box intersects it, one request per box or file in flight, repeated if another event for that box arrives meanwhile. No replay: after a reconnect, or when `instance` differs from the one you know, or `seq` skips, read /coverage again and revalidate every cached file with `If-None-Match` and its stored file ETag, using the original request (a 200 replaces it, a 404 drops it): a priority or stack reorder changes merged files without changing any source `etag`. ' +
          'On a plugin start with a listener the first event has reasons `["restart"]` and lists everything current as `added`. Same access rules and ' +
          'viewer cap as /downloads/events (non-admin viewers: at most 32 streams shared with it, then 503). Plugin router only (not on `/signalk/v2/api/currents`).',
        responses: {
          '200': { description: 'OK', content: { 'text/event-stream': { schema: { $ref: '#/components/schemas/S100ChangeEvent' } } } },
          '503': S100_ERROR_RESPONSE('The plugin is stopped, or too many live viewers (non-admin cap).'),
        },
      },
    },
    '/s111': {
      get: {
        summary: 'S-111 surface currents file',
        'x-status': 'implemented',
        'x-decisions': S100_DECISIONS,
        description:
          'One HDF5 file for a box and a window: layout=grid (default) holds the gridded sources ' +
          '(GRIB), on their own nodes, cut to the box, no resampling: one instance per source, grid geometry and contiguous column run (a grid ' +
          'split at +-180 gives two), each carrying the source id; layout=stations holds the station sources ' +
          '(UTCEF, legacy stations with a flood/ebb axis), one instance per dataset. `/coverage` says which of the two a caller needs. ' +
          'A value is written only where the instance source answers (as /vector decides), else FILL. Speed knots, direction degrees true toward. ' +
          "One depth per file: the request is refused when more than one depth contributes values to the response (a depth whose values are all shadowed, or all land/NaN in the response, does not count: only depths that contribute values count; with an explicit `source=` there is no ownership step, all of that dataset's values in the window count; " +
          'the count spans all datasets in the response), unless `depth` selects one. Pass `depth` when two depths would contribute. ' +
          'Known limitation: a GRIB file with several depth levels loads only the shallowest complete level per valid time, so a deeper level at a time where a ' +
          'shallower one exists is not served (`/coverage` lists the deeper entry without that time).\n\n' +
          'The ETag is WEAK and the answer carries a file name distinct per request (`Content-Disposition`), because the charts provider keys datasets by file name. ' +
          'GET generates the file (one generation at a time, up to 4 more requests wait, requests with the same ETag share one run; a full queue is a 503 with `Retry-After`). ' +
          'HEAD runs the same checks and answers the headers of the 200 without generating (no `Content-Length`). A client that disconnects while waiting leaves the queue, and the last one to leave aborts the generation. ' +
          'Registered on `/plugins/signalk-tidal-currents` only, not on `/signalk/v2/api/currents`. ' +
          'Also available in process: `s111(bbox, opts)` on the separate `tidalCurrentsS100` PropertyValue (`apiVersion` 1), with the same answers from the same code: ' +
          'the options are the query parameters above plus `ifNoneMatch` (an If-None-Match value) and `signal` (an AbortSignal); it resolves with ' +
          '`{ notModified: true, etag, fileName }` on a match, otherwise `{ notModified: false, etag, fileName, size, source, layout, dataCodingFormat, depth, pipeTo(writable), chunks(), bytes(), destroy() }`. ' +
          'The body is consumed once, by `pipeTo`, `chunks` (views on one reused 64 KB buffer, valid until the next chunk is requested) or `bytes`; `destroy()` releases an unread file (an unread one is dropped after 60 s). ' +
          'An aborted `signal` rejects with an `AbortError` and ends an unfinished body with one (a half file never looks whole). Every request failure rejects with a `CurrentsApiError` carrying the HTTP status and body of the table below; consuming the body after it resolved can reject with a plain `Error` (for example the unread file was dropped after the 60 s stall time).',
        parameters: [
          S100_BBOX_PARAM,
          {
            name: 'start',
            in: 'query',
            schema: { type: 'string', format: 'date-time' },
            description:
              'First time, an ISO 8601 date-time with Z or an offset (calendar-checked: 2026-02-30 is a 400). In a URL a `+hh:mm` offset must be encoded as `%2B` (a bare `+` reads as a space and is a 400); or use Z. Default: the current UTC hour. With layout=stations it must be a whole second. Give it once: a repeated parameter is a 400.',
          },
          {
            name: 'end',
            in: 'query',
            schema: { type: 'string', format: 'date-time' },
            description: 'Last time, inclusive, same format as `start`. Default: start + 96 h. Not before start.',
          },
          {
            name: 'step',
            in: 'query',
            schema: { type: 'string', example: 'PT30M', default: 'PT30M' },
            description:
              'layout=stations only (a 400 with layout=grid, which uses the source own valid times): step between times as an ISO 8601 duration of whole seconds (e.g. PT30M, PT1H; default PT30M). ' +
              'Copy one from /coverage `time.defaultStep` or `time.steps`.',
          },
          {
            name: 'res',
            in: 'query',
            schema: { type: 'integer', minimum: 1, default: 1 },
            description:
              'layout=grid only (a 400 with layout=stations): opt-in thinning by a whole node stride (every res-th node of the source grid from its index 0). Never resamples.',
          },
          S100_SOURCE_PARAM(
            '"merged" (default, reserved: no dataset has this id): priority ownership as /vector decides it, nodes owned by another source are FILL. ' +
              'Or a current source `id` from /coverage (quantity current), as the layout accepts it: layout=grid the id of a GRIB dataset (install id, ' +
              '`orphan:grib:<file>` or `grib:<file>`), layout=stations the id of a UTCEF or harmonic dataset (install id, `orphan:utcef:<file>`, `utcef:<file>` or ' +
              '`legacy:harmonic`); file = dataset-relative path. That dataset alone, wherever it has values (higher-priority sources are not consulted). ' +
              'A grid dataset listed once per depth is one id: select a depth with `depth`.',
          ),
          {
            name: 'depth',
            in: 'query',
            required: false,
            schema: { type: 'number', minimum: 0 },
            description:
              'layout=grid only (a 400 with layout=stations). Depth in metres below the surface (0 = surface; a plain decimal such as 2.5: no sign and no exponent notation, 1e-7 is a 400), optional: select the depth of a /coverage entry. Only the slots of ' +
              'that depth are used, for the window and its bracketing times. Required (otherwise the request is refused) when more than one depth would ' +
              "contribute values to the response; a depth whose values are all shadowed, or all land/NaN in the response, does not count (only depths that contribute values count), with an explicit `source=` there is no ownership step (all of that dataset's values in the window count), and the count spans all datasets in the response. " +
              'Only the levels the loader kept are served: per valid time and grid the shallowest complete level, so a deeper level at a time where a ' +
              'shallower one exists cannot be selected.',
          },
          {
            name: 'layout',
            in: 'query',
            schema: { type: 'string', enum: ['grid', 'stations'], default: 'grid' },
            description: 'grid: dataCodingFormat 2; stations: dataCodingFormat 1.',
          },
        ],
        responses: {
          '200': {
            description:
              'An S-111 HDF5 file (IHO S-100 Part 10c). HEAD answers the same status and headers without a body and without `Content-Length`.',
            headers: {
              ETag: {
                description:
                  'WEAK ETag `W/"s111-<hex>"`. HDF5 stamps its object headers with 1-second times, so two generations of identical data are not byte-identical: ' +
                  'a strong ETag would be wrong, a weak one says "the same data". It covers the loaded data of every dataset that can claim in the box (merged) or of the selected dataset ' +
                  '(ids, manifest versions, the size and mtime of the files as the loader read them), the source priority, the station reach, the plugin and writer (`@dirkwa/s-100`) versions ' +
                  'and the normalised query. Changes right after a download, delete or priority change. `If-None-Match` is compared weakly (a list, `*` and a missing `W/` all work).',
                schema: { type: 'string' },
              },
              'Content-Disposition': {
                description:
                  '`attachment; filename="111TCSK_<GRID|STATIONS>_<depth>_<SOURCE>_<HASH>.h5"`, S-100 dataset naming (product number, producer code `TCSK`, then upper case `A-Z 0-9 _`; depth is `SURFACE`, `DAUTO` or `D<metres>` with `P` for the decimal point). The name is DISTINCT per layout, depth, source, box, res / step and an EXPLICIT window, ' +
                  'so the files of one /coverage `files[]` split never share a name (the charts provider keys datasets by file name). ' +
                  'A defaulted `start` or `end` is left out of the name, so it stays the same from hour to hour and the provider replaces the dataset. ' +
                  'The 304 and the 200 carry the same name; the in-process answer carries it as `fileName`.',
                schema: { type: 'string' },
              },
              'Content-Type': { description: '`application/x-hdf5`.', schema: { type: 'string' } },
              'Content-Length': { description: 'Bytes of the file (GET only).', schema: { type: 'integer' } },
              'Cache-Control': {
                description:
                  '`no-cache, no-transform`: revalidate with the ETag; `no-transform` keeps compression middleware off the HDF5 body (also on 304 and HEAD).',
                schema: { type: 'string' },
              },
            },
            content: { 'application/x-hdf5': { schema: { type: 'string', format: 'binary' } } },
          },
          '304': {
            headers: {
              ETag: { description: 'The same weak ETag as the 200.', schema: { type: 'string' } },
              'Content-Disposition': {
                description: 'The same `attachment; filename="..."` as the 200 (the 304 carries no body).',
                schema: { type: 'string' },
              },
              'Cache-Control': { description: '`no-cache, no-transform`.', schema: { type: 'string' } },
            },
            description:
              'If-None-Match matched the ETag (weak comparison); no body, nothing generated. Carries ETag and Cache-Control. `If-None-Match: *` (only as the whole field value; `*` inside a list never matches) answers 304 whenever an answer could exist: a plan-only pre-check (no sampling, nothing written) runs first, so an empty plan is a 404 and an over-budget request skips the shortcut and ends in the normal 413. Emptiness that depends on cell ownership is only found by sampling, so such a request can still get the 304 (or HEAD 200).',
          },
          '400': S100_ERROR_RESPONSE(
            'Bad or repeated bbox, start, end, step, res, depth, source or layout; `step` with layout=grid, `res` or `depth` with layout=stations; or the box and window mix current depths and no `depth` selects one (more than one depth contributes values after ownership).',
          ),
          '404': S100_ERROR_RESPONSE(
            'A valid request that holds no values: the box and window have no data of the requested layout (e.g. land only), or the selected source has no data there. Nothing is generated; widen the box or window, or pick another source.',
          ),
          '413': {
            description:
              'More values (nodes x steps) than the budget, or more than the step cap in one instance. Nothing was sampled. `suggestion` says what would fit and is only offered when a probe found a value in it; `bound` is the same keys where the request fits the budget but the retry was not verified as usable (it would hold no values, or mix depths).',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/BudgetError' } } },
          },
          '500': S100_ERROR_RESPONSE(
            'The file could not be produced. Fixed message `s111 unavailable`: no internal detail (the cause is logged).',
          ),
          '501': S100_ERROR_RESPONSE(
            'The S-100 writer (optional dependency @dirkwa/s-100) is missing or unusable, or Node is older than 22.18.',
          ),
          '503': {
            description:
              'The plugin is stopped, no current data is loaded, or the generation queue is full (one generation runs, 4 wait, and at most 32 requests share one entry): then `Retry-After` and `retryAfterSec` say when to retry.',
            headers: { 'Retry-After': { description: 'Seconds (queue full only).', schema: { type: 'integer' } } },
            content: {
              'application/json': {
                schema: { anyOf: [{ $ref: '#/components/schemas/Error' }, { $ref: '#/components/schemas/QueueFullError' }] },
              },
            },
          },
        },
      },
    },
    '/s104': {
      get: {
        summary: 'S-104 water level file',
        'x-status': 'implemented',
        'x-decisions': S100_DECISIONS,
        description:
          "One HDF5 file of water level (heights in metres above the file's vertical datum) for a box and a window. Grid only, on the water-level " +
          "sources' own nodes cut to the box, no resampling: one instance per source, grid geometry and contiguous column run (a grid split at " +
          '+-180 gives two), each carrying the source id; forecast values are the stored values of the source slots (already in the served datum, after a ' +
          'separation grid where `/coverage` says `via`), never interpolated, FILL where a node has no value. The times of a forecast instance are its own ' +
          'valid times inside [start, end] plus the two bracketing ones. An astronomical source (`dataDynamicity` 2: tide only, no weather, no `issued`) is predicted for any time, at whole ' +
          'multiples of `step` since 1970-01-01T00:00Z inside [start, end] plus the two bracketing ones.\n\n' +
          'ONE vertical datum per file, never mixed (the root attribute `verticalDatum` is the S-100 code, as /coverage `files[].verticalDatum`). ' +
          'In an LWD file (24) over two lakes each source is on the Low Water Datum of its own lake. ' +
          'merged (default) picks the highest-priority datum group that has at least one value in the box AND the window; the groups are ordered by ' +
          'the served datum (lat, then bscd2000, then mllw, then lwd, then msl, other datums after, ties by code), derived, never configured: a fine MSL grid does not outrank ' +
          'a LAT chart-datum grid. `verticalDatum` picks a group instead. Inside the group the first series (forecasts before astronomical, direct before converted, finest grid, id) ' +
          'that has a value at a node and time owns it, lower ones are FILL there (an explicit `source=` skips this). A `404` is a valid request with ' +
          'no value in the box or window (the message says when water level without a served datum is present in the box: see /coverage ' +
          '`notEligibleReason`); a source that cannot be answered at all is a `400`.\n\n' +
          'The ETag is WEAK and the answer carries a file name distinct per request (`Content-Disposition`), as for /s111. ' +
          'GET generates the file through the SAME queue and buffer pool as /s111 (one generation at a time across both routes, up to 4 more ' +
          'requests wait, requests with the same ETag share one run; a full queue is a 503 with `Retry-After`). HEAD runs the same checks and answers ' +
          'the headers of the 200 without generating (no `Content-Length`). Registered on `/plugins/signalk-tidal-currents` only. ' +
          'The in-process answer carries `datumValidated: true` only when every contributing source passed tide-gauge validation (as /coverage). ' +
          'Also available in process: `s104(bbox, opts)` on the separate `tidalCurrentsS100` PropertyValue (`apiVersion` 1), with the same answers from the same code: ' +
          'the options are `start`, `end`, `step`, `source`, `verticalDatum` and `res` plus `ifNoneMatch` and `signal`; it resolves with ' +
          '`{ notModified: true, etag, fileName }` on a match, otherwise `{ notModified: false, etag, fileName, size, source, layout: "grid", dataCodingFormat: 2, verticalDatum, servedDatum, datumValidated, pipeTo(writable), chunks(), bytes(), destroy() }` ' +
          '(the body is consumed once, as for `s111`). Every request failure rejects with a `CurrentsApiError` carrying the HTTP status and body of the table below. An aborted `signal` rejects with an `AbortError` (not a `CurrentsApiError`) and ends an unfinished body with an `AbortError`.',
        parameters: [
          S100_BBOX_PARAM,
          {
            name: 'start',
            in: 'query',
            schema: { type: 'string', format: 'date-time' },
            description:
              'First time, an ISO 8601 date-time with Z or an offset (calendar-checked). In a URL a `+hh:mm` offset must be encoded as `%2B`. Default: the current UTC hour. Give it once: a repeated parameter is a 400.',
          },
          {
            name: 'end',
            in: 'query',
            schema: { type: 'string', format: 'date-time' },
            description: 'Last time, inclusive, same format as `start`. Default: start + 96 h. Not before start.',
          },
          {
            name: 'step',
            in: 'query',
            schema: { type: 'string', format: 'duration', default: 'PT30M' },
            description:
              'Time step of the astronomical sources, an ISO 8601 duration of whole seconds, at most a day (e.g. PT30M, PT1H). Forecasts keep their own times: merged applies it to the astronomical sources only, and with a forecast as explicit `source` it is a 400.',
          },
          {
            name: 'res',
            in: 'query',
            schema: { type: 'integer', minimum: 1, default: 1 },
            description: 'Opt-in thinning by a whole node stride (every res-th node of the source grid from its index 0). Never resamples.',
          },
          S100_SOURCE_PARAM(
            '"merged" (default, reserved): the highest-priority datum group that has a value in the box and window, with ownership inside the group only by series that have a value in the box and window (a series without one never blanks a lower one). ' +
              'Or the `id` of a water-level source from /coverage (an entry with quantity waterLevel and `s104Eligible` true): that source alone, wherever it has values. ' +
              'A 400 for an unknown id, for the id of a current source (use /s111), for a source that is not eligible (the body is its `notEligibleReason`), ' +
              'for a source whose served datum differs from `verticalDatum`, and for a forecast when `step` is given. A 404 when it has no value in the box and window.',
          ),
          {
            name: 'verticalDatum',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 0 },
            description:
              'The S-100 vertical datum code of the file (`/coverage` `files[].verticalDatum`, e.g. 23 LAT, 44 BSCD2000, 12 MLLW, 24 LWD, 3 MSL): picks that datum group, to get a file for a datum that is not the highest priority. ' +
              'Without it merged takes the highest-priority group that has a value. A non-negative integer (a 400 otherwise); a group with no value in the box and window (or no such group) is a 404. ' +
              'With an explicit `source` it must equal the code that source is served as, else 400.',
          },
          {
            name: 'layout',
            in: 'query',
            schema: { type: 'string', enum: ['grid'], default: 'grid' },
            description: 'Grid only: `stations` is a 400 (no station-based water level).',
          },
        ],
        responses: {
          '200': {
            description:
              'An S-104 HDF5 file (IHO S-100 Part 10c) of ONE vertical datum. HEAD answers the same status and headers without a body and without `Content-Length`.',
            headers: {
              ETag: {
                description:
                  'WEAK ETag `W/"s104-<hex>"` (HDF5 stamps 1-second times, so equal data is not byte-identical). It covers the plugin and writer (`@dirkwa/s-100`) versions, the chosen datum group, ' +
                  'the order of the groups and of the series in it, the `/coverage` ETag of every EXAMINED series (the chosen datum group plus the groups ranked before it: so the size and mtime of their water-level files and separation grid as the loader read them) ' +
                  'and the normalised query. Changes when the water-level data reloads (file signatures taken at load time): a folder change is seen at the next check, at most every 60 s, or at once after a download or delete through the plugin. `If-None-Match` is compared weakly.',
                schema: { type: 'string' },
              },
              'Content-Disposition': {
                description:
                  '`attachment; filename="104TCSK_GRID_<DATUM>_<SOURCE>_<HASH>.h5"`, S-100 dataset naming (product number, producer code `TCSK`, then upper case `A-Z 0-9 _`). The name is DISTINCT per served datum, source, box, `verticalDatum`, `res`, an explicit `step` and an EXPLICIT window; a defaulted `start` or `end` is left out, so it is stable from hour to hour. ' +
                  'The 304 and the 200 carry the same name; the in-process answer carries it as `fileName`.',
                schema: { type: 'string' },
              },
              'Content-Type': { description: '`application/x-hdf5`.', schema: { type: 'string' } },
              'Content-Length': { description: 'Bytes of the file (GET only).', schema: { type: 'integer' } },
              'Cache-Control': {
                description: '`no-cache, no-transform`: revalidate with the ETag (also on 304 and HEAD).',
                schema: { type: 'string' },
              },
            },
            content: { 'application/x-hdf5': { schema: { type: 'string', format: 'binary' } } },
          },
          '304': {
            headers: {
              ETag: { description: 'The same weak ETag as the 200.', schema: { type: 'string' } },
              'Content-Disposition': {
                description: 'The same `attachment; filename="..."` as the 200 (the 304 carries no body).',
                schema: { type: 'string' },
              },
              'Cache-Control': { description: '`no-cache, no-transform`.', schema: { type: 'string' } },
            },
            description:
              'If-None-Match matched the ETag (weak comparison); no body, nothing generated. Carries ETag and Cache-Control. A plan-only pre-check runs first (an empty plan is a 404, an over-budget request goes to the normal 413).',
          },
          '400': S100_ERROR_RESPONSE(
            'Bad or repeated bbox, start, end, step, res, source, layout or verticalDatum; `depth` (it belongs to /s111); `step` with a forecast as `source`; `layout=stations`; an unknown source, the id of a current source, a source that is not eligible (`notEligibleReason`), or a `source` served as another datum than `verticalDatum`.',
          ),
          '404': S100_ERROR_RESPONSE(
            'A valid request that holds no value: no eligible water level in the box and window (for the requested `verticalDatum`, if given), or the selected source has none there. Nothing is generated.',
          ),
          '413': {
            description:
              'More values (nodes x steps) than the budget, or more than the step cap in one instance. Nothing was sampled. `suggestion` (keys `res` and `end` only) says what would fit and is only offered when a probe found a value in it; `bound` holds the keys whose retry fits the budget but would hold no values.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/BudgetError' } } },
          },
          '500': S100_ERROR_RESPONSE(
            'The water level could not be loaded or the file could not be produced. Fixed message `s104 unavailable`: no internal detail (the cause is logged).',
          ),
          '501': S100_ERROR_RESPONSE(
            'The S-100 writer (optional dependency @dirkwa/s-100) is missing or unusable, or Node is older than 22.18.',
          ),
          '503': {
            description:
              'The plugin is stopped, no water-level data is loaded (`no water-level data loaded`, whatever the current data), or the generation queue is full (shared with /s111): then `Retry-After` and `retryAfterSec` say when to retry.',
            headers: { 'Retry-After': { description: 'Seconds (queue full only).', schema: { type: 'integer' } } },
            content: {
              'application/json': {
                schema: { anyOf: [{ $ref: '#/components/schemas/Error' }, { $ref: '#/components/schemas/QueueFullError' }] },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: { error: { type: 'string' } },
      },
      S100ChangeEvent: {
        type: 'object',
        description: 'One change event (the `data` of `event: change`; the argument of `onChange` listeners).',
        required: ['seq', 'instance', 'at', 'reasons', 'changes'],
        properties: {
          seq: { type: 'integer', description: '+1 per emitted event, per plugin instance.' },
          instance: { type: 'string', description: 'Random id per plugin start(); a different value means resync everything.' },
          at: { type: 'string', format: 'date-time' },
          reasons: {
            type: 'array',
            description: 'The union of the triggers coalesced into this event.',
            items: { type: 'string', enum: ['download', 'delete', 'priority', 'reload', 'restart'] },
          },
          changes: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'quantity', 'depth', 'change', 'etag', 'rank', 'bbox'],
              properties: {
                id: { type: 'string', description: 'The /coverage sources[].id.' },
                quantity: { type: 'string', enum: ['current', 'waterLevel'], description: '`waterLevel` entries rank after the currents.' },
                depth: { $ref: '#/components/schemas/CoverageDepth' },
                change: { type: 'string', enum: ['added', 'updated', 'removed', 'reranked'] },
                etag: { type: 'string', nullable: true, description: "The entry's /coverage sources[].etag now; null when removed." },
                rank: { type: 'integer', nullable: true, description: 'Position now in the priority order; null when removed.' },
                bbox: {
                  type: 'object',
                  nullable: true,
                  description:
                    'Affected area: old + new on update, old on remove, new on add and rerank; west > east crosses +-180; null = everything.',
                  required: ['west', 'south', 'east', 'north'],
                  properties: { west: { type: 'number' }, south: { type: 'number' }, east: { type: 'number' }, north: { type: 'number' } },
                },
              },
            },
          },
        },
      },
      BudgetError: {
        type: 'object',
        description: 'Body of a 413 (S100BudgetError): what would fit.',
        required: ['error', 'values', 'budget', 'suggestion'],
        properties: {
          error: { type: 'string' },
          values: { type: 'integer', description: 'Values (nodes x steps) the request needs.' },
          budget: { type: 'integer', description: 'Values one answer may hold (/coverage budget.values).' },
          steps: { type: 'integer', description: 'Largest step count of one instance, set when it is over the step cap.' },
          suggestion: {
            type: 'object',
            description:
              'What would fit, in the units of the query parameters (the HTTP body of a 413: `{ error, values, budget, suggestion }`). ' +
              'The keys are the names of the query parameters, so a value can be copied straight into the retry. The endpoint maps the in-process ' +
              '`S100Suggestion` fields: `stride` -> `res`, `end` (epoch ms) -> `end` (date-time), `stepMs` -> `step` (ISO 8601 duration). ' +
              'Absent keys: nothing smaller of that kind fits.',
            properties: {
              res: {
                type: 'integer',
                description: 'Integer node stride to copy into the `res` parameter: the smallest power-of-two stride that fits.',
              },
              end: { type: 'string', format: 'date-time', description: 'Latest end that fits (start unchanged).' },
              step: {
                type: 'string',
                description: 'layout=stations: smallest power-of-two multiple of the step that fits, ISO 8601 duration (e.g. PT1H).',
              },
            },
          },
          bound: {
            type: 'object',
            description:
              'Optional, the same keys as `suggestion` (`res`, `end`, `step`): the request does not fit the budget, a retry with these values would fit it, but a probe did not verify it as a usable retry: ' +
              'it would answer 404 (no values, e.g. only land), 400 (mixed depths without a `depth`) or 413 (still refused). `suggestion` is only offered when a probe found a value. Absent keys: nothing smaller of that kind fits.',
            properties: {
              res: { type: 'integer' },
              end: { type: 'string', format: 'date-time' },
              step: { type: 'string', description: 'ISO 8601 duration.' },
            },
          },
        },
      },
      QueueFullError: {
        type: 'object',
        description: 'Body of the 503 when the generation queue is full (also `Retry-After` header).',
        required: ['error', 'retryAfterSec'],
        properties: {
          error: { type: 'string' },
          retryAfterSec: { type: 'integer', description: 'Seconds to wait before retrying.' },
        },
      },
      CoverageBbox: {
        type: 'object',
        required: ['west', 'south', 'east', 'north', 'crosses'],
        properties: {
          west: { type: 'number' },
          south: { type: 'number' },
          east: { type: 'number' },
          north: { type: 'number' },
          crosses: {
            type: 'boolean',
            description:
              'The box runs east across +-180 (west > east); false for a plain box, including a west edge of 180 (read as -180) or an east edge of -180 (read as 180).',
          },
        },
      },
      CoverageExtent: {
        type: 'object',
        description: 'Longitudes -180..180; a dataset crossing +-180 has west > east.',
        required: ['west', 'south', 'east', 'north'],
        properties: { west: { type: 'number' }, south: { type: 'number' }, east: { type: 'number' }, north: { type: 'number' } },
      },
      CoverageDepth: {
        type: 'object',
        nullable: true,
        description: 'Metres below datum 3 (MSL) of a subsurface current. null: surface values.',
        required: ['kind', 'depth', 'verticalDatum'],
        properties: {
          kind: { type: 'string', enum: ['heightOrDepth'] },
          depth: { type: 'number' },
          verticalDatum: { type: 'integer', enum: [3] },
        },
      },
      CoverageTime: {
        type: 'object',
        description:
          'GRIB: start, end and count from the distinct valid times of the entry; steps = the distinct intervals between ' +
          'consecutive valid times of the entry (e.g. ["PT1H","PT3H"]), so all of them describe one time axis. Harmonic: start = end = null (any time), steps and defaultStep PT30M.',
        required: ['start', 'end', 'steps'],
        properties: {
          start: { type: 'string', format: 'date-time', nullable: true },
          end: { type: 'string', format: 'date-time', nullable: true },
          steps: { type: 'array', items: { type: 'string', description: 'ISO 8601 duration' } },
          count: { type: 'integer', description: 'Distinct valid times (GRIB).' },
          defaultStep: { type: 'string', description: 'ISO 8601 duration; harmonic sources.' },
        },
      },
      CoverageSource: {
        type: 'object',
        required: [
          'id',
          'rank',
          'kind',
          'quantity',
          'dataDynamicity',
          'layout',
          'dataCodingFormat',
          'extent',
          'resolution',
          'time',
          'nodesInBox',
          'lastUpdated',
          'etag',
        ],
        properties: {
          id: {
            type: 'string',
            description:
              'The dataset id (catalog ids never start with `grib:`, `utcef:`, `orphan:` or `legacy:` and are never `merged`: that is the selector vocabulary). A current source id is usable as `source=` of /s111; a waterLevel source id (s104Eligible true) as `source=` of /s104. A manifest install id, `orphan:grib:<file>`, `orphan:utcef:<file>`, ' +
              '`grib:<file>` or `utcef:<file>` (files no stack entry owns; file = dataset-relative path), or `legacy:harmonic` (legacy ' +
              'harmonic stations when the stack has no harmonic entry or its first harmonic entry has a reserved id). /s111 accepts the GRIB ids with layout=grid and the UTCEF / harmonic ids with layout=stations. A grid dataset with several depths appears once per depth with the same id.',
          },
          rank: {
            type: 'integer',
            description: '0-based position in sources[] (priority order); per entry, also where an id repeats (one entry per depth).',
          },
          kind: { type: 'string', enum: ['gribForecast', 'harmonicPrediction'] },
          quantity: { type: 'string', enum: ['current', 'waterLevel'] },
          dataDynamicity: { type: 'integer', enum: [5, 2], description: '5 = forecast, 2 = astronomical prediction.' },
          layout: { type: 'string', enum: ['grid', 'stations'] },
          dataCodingFormat: { type: 'integer', enum: [2, 1], description: '2 = regular grid, 1 = fixed stations.' },
          extent: { $ref: '#/components/schemas/CoverageExtent' },
          resolution: {
            type: 'object',
            nullable: true,
            description: 'Cell size in degrees (finest series); null for stations (UTCEF metadata.grid comes with router-data#29).',
            required: ['dLon', 'dLat'],
            properties: { dLon: { type: 'number' }, dLat: { type: 'number' } },
          },
          depth: { $ref: '#/components/schemas/CoverageDepth' },
          time: { $ref: '#/components/schemas/CoverageTime' },
          nodesInBox: {
            type: 'integer',
            description: 'Grids: nodes inside the box at stride 1, counted as the sampler plans them. Stations: stations inside the box.',
          },
          version: {
            type: 'object',
            description: 'From the install manifest; absent for files dropped in by hand.',
            properties: {
              cycle: { type: 'string' },
              downloadedAt: { type: 'string' },
              sha256: { type: 'string' },
            },
          },
          lastUpdated: {
            type: 'string',
            format: 'date-time',
            nullable: true,
            description:
              'When the data was updated: current sources take the manifest download time, else the newest file modification time; ' +
              'water-level sources the newest file modification time. It is not the model run: see `issued`.',
          },
          issued: {
            type: 'string',
            format: 'date-time',
            description:
              'Water level: the model run of the data, from the GRIB2 section 1 reference time when its significance is 0 (analysis) or ' +
              '1 (start of forecast); the oldest run when the steps come from several. Read from the data, so a copied file keeps it. ' +
              'Absent when unknown. Read it with `dataDynamicity`: 2 = astronomical prediction; 5 without `issued` = a forecast whose ' +
              'run time is unknown.',
          },
          etag: {
            type: 'string',
            description:
              'Quoted strong ETag of this entry: dataset id, manifest version, file sizes and mtimes, and extent, resolution, depth and time ' +
              'as served. Does not depend on the box (nodesInBox is not part of it).',
          },
          datum: {
            type: 'string',
            nullable: true,
            description: 'Water level: catalog datum string, e.g. msl, lat, mllw, lwd, bscd2000, model_native (null = unknown).',
          },
          datumMethod: {
            type: 'string',
            nullable: true,
            description: 'Water level: raw, model_mdt, model_mean, provider_field, official_grid, tide_model_grid.',
          },
          servedDatum: {
            type: 'string',
            nullable: true,
            description:
              "Water level: the datum of the values /s104 would serve. Equal to `datum` unless `via` is set; null when the file's own datum is unknown.",
          },
          via: {
            type: 'object',
            required: ['toDatum', 'grid'],
            description:
              'Water level, only when the level is served through a datum-separation grid (`level_to = level_from + separation`, applied only while both grids are identical).',
            properties: {
              toDatum: { type: 'string', description: 'The datum the separation grid lands on (= `servedDatum`).' },
              grid: { type: 'string', description: "The separation grid file, a path under the plugin's `waterlevel/` folder." },
            },
          },
          datumValidated: {
            type: 'boolean',
            description:
              'Water level: true when the served datum passed tide-gauge validation (catalog `datum_validated`: of the separation grid whose sha256 matches the catalog, router-data#56, or of the file served on its own chart datum, router-data#55), else false.',
          },
          s100VerticalDatum: {
            type: 'integer',
            nullable: true,
            description:
              'Water level: S-100 code of the SERVED level (3 MSL, 23 LAT, 12 MLLW, 44 BSCD2000, 24 LWD); PROVISIONAL (router-data#29).',
          },
          s104Eligible: { type: 'boolean', description: 'Water level: can /s104 serve it.' },
          notEligibleReason: { type: 'string' },
        },
      },
      CoverageFile: {
        description: 'A file /s111 or /s104 would answer with. S-111 files are split by layout and depth, S-104 files by vertical datum.',
        oneOf: [
          {
            type: 'object',
            required: ['product', 'layout', 'dataCodingFormat', 'depth', 'sources'],
            properties: {
              product: { type: 'string', enum: ['S-111'] },
              layout: { type: 'string', enum: ['grid', 'stations'] },
              dataCodingFormat: { type: 'integer', enum: [2, 1] },
              depth: { $ref: '#/components/schemas/CoverageDepth' },
              sources: { type: 'array', items: { type: 'string' }, description: 'Source ids, priority order.' },
            },
          },
          {
            type: 'object',
            required: ['product', 'layout', 'dataCodingFormat', 'verticalDatum', 'sources'],
            properties: {
              product: { type: 'string', enum: ['S-104'] },
              layout: { type: 'string', enum: ['grid'] },
              dataCodingFormat: { type: 'integer', enum: [2] },
              verticalDatum: { type: 'integer', description: 'S-100 vertical datum code.' },
              sources: { type: 'array', items: { type: 'string' }, description: 'Source ids, priority order.' },
            },
          },
        ],
      },
      CoverageResponse: {
        type: 'object',
        required: ['bbox', 'etag', 'budget', 'files', 'sources'],
        properties: {
          bbox: { $ref: '#/components/schemas/CoverageBbox' },
          etag: {
            type: 'string',
            description:
              'Quoted strong ETag of this answer: every source entry (with its ETag and nodesInBox), the source-type order, the station reach, the box, ' +
              'the quantity, the budget and a schema version. Whenever the body changes, it changes.',
          },
          budget: {
            type: 'object',
            description: 'Limits of one /s111 or /s104 answer.',
            required: ['values', 'maxSteps'],
            properties: {
              values: { type: 'integer', description: 'Nodes x steps, summed over the instances of one file.' },
              maxSteps: { type: 'integer', description: 'Time steps in one instance.' },
            },
          },
          files: { type: 'array', items: { $ref: '#/components/schemas/CoverageFile' } },
          sources: { type: 'array', items: { $ref: '#/components/schemas/CoverageSource' } },
        },
      },
    },
  },
};

/** The component schemas `/coverage` and `/s111` reference (transitively), as an independent copy. */
function coverageComponents(): { schemas: Record<string, unknown> } {
  const all = s100OpenApi.components.schemas as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        const m = k === '$ref' && typeof v === 'string' ? /^#\/components\/schemas\/(.+)$/.exec(v) : null;
        if (m) {
          if (!(m[1] in out)) {
            out[m[1]] = structuredClone(all[m[1]]);
            visit(all[m[1]]);
          }
        } else visit(v);
      }
    }
  };
  visit(s100OpenApi.paths['/coverage']);
  visit(s100OpenApi.paths['/s111']);
  visit(s100OpenApi.paths['/s100/events']);
  visit(s100OpenApi.paths['/s104']);
  return { schemas: out };
}

const openApiSpec = {
  openapi: '3.0.0',
  info: {
    title: 'Tidal Currents API',
    version: '0.2.0',
    description:
      'Tidal current predictions from OpenCPN/XTide harmonic files (station-based), GRIB2 ' +
      'current fields (gridded, positional), and UTCEF datasets (station-based 2D harmonic ' +
      'currents). Legacy station samples: signed speed along the flood/ebb axis (+ = flood). ' +
      'UTCEF and GRIB samples: speed is a magnitude. /coverage, /s111 and /s104 are the S-100 part (plugin router only).',
  },
  // Only what is mounted: /coverage, /s111, /s104 and the schemas they reference (copies, not shared with the standalone S-100 document).
  components: coverageComponents(),
  paths: {
    '/': { get: { summary: 'Dataset summary (harmonics + GRIB + UTCEF sources)', responses: { '200': { description: 'OK' } } } },
    '/stations': {
      get: {
        summary:
          'Current stations (harmonic + UTCEF). Nearest-N mode (latitude+longitude) OR viewport ' +
          'mode (bbox): in viewport mode maxPoints caps the count via stable spatial thinning — ' +
          'ask for fewer when zoomed out, more (or a smaller bbox) for full detail.',
        parameters: [
          { name: 'latitude', in: 'query', schema: { type: 'number' }, description: 'Nearest-N mode (with longitude)' },
          { name: 'longitude', in: 'query', schema: { type: 'number' }, description: 'Nearest-N mode (with latitude)' },
          {
            name: 'bbox',
            in: 'query',
            schema: { type: 'string' },
            description:
              'Viewport mode: "west,south,east,north". A box across 180° is written either way: "175,-20,-175,-10" (west > east, both within -180..180) or "175,-20,185,-10".',
          },
          {
            name: 'maxPoints',
            in: 'query',
            schema: { type: 'integer', default: 500, maximum: 5000 },
            description: 'Viewport mode: max stations returned (thinned, stable across pan/zoom). Legacy alias: limit.',
          },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 10 }, description: 'Nearest-N mode: how many to return' },
        ],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/grid': {
      get: {
        summary:
          'Current vectors over a bbox for a flow-field overlay: GRIB lattice samples merged with UTCEF ' +
          'stations. Every point is answered by the same resolver as /vector (same source priority), so it ' +
          'equals /vector at its coordinates. Every point carries `source` ("grib" | "utcef" | "station", plus `stationId` for stations). ' +
          'Legacy harmonic stations are skipped unless stations=1. ' +
          'maxPoints caps the count; GRIB lattice density depends only on the view size and grid resolution (power-of-two steps on the grid nodes), stations are thinned on a stable spatial ladder.',
        parameters: [
          {
            name: 'bbox',
            in: 'query',
            required: true,
            schema: { type: 'string' },
            description:
              '"west,south,east,north". A box across 180° is written either way: "175,-20,-175,-10" (west > east, both within -180..180) or "175,-20,185,-10".',
          },
          { name: 'time', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'maxPoints', in: 'query', schema: { type: 'integer', default: 400, maximum: 5000 } },
          {
            name: 'stations',
            in: 'query',
            schema: { type: 'boolean', default: false },
            description:
              'Opt in: legacy harmonic (vector-capable) stations take part in the source arbitration and are returned with source "station".',
          },
        ],
        responses: {
          '200': { description: 'OK' },
          '503': { description: 'Neither GRIB nor UTCEF current data loaded (nor harmonic data, with stations=1)' },
        },
      },
    },
    '/stations/{id}': {
      get: {
        summary: 'Station metadata',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' }, '404': { description: 'Unknown station' } },
      },
    },
    '/stations/{id}/timeline': {
      get: {
        summary: 'Set/drift timeline for a station',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'start', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'end', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'step', in: 'query', schema: { type: 'integer', default: 10, description: 'minutes' } },
        ],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/timeline': {
      get: {
        summary:
          'Set/drift timeline at a position — per-sample source selection between the GRIB grids ' +
          'and the nearest vector-capable station',
        parameters: [
          { name: 'latitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'longitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'start', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'end', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'step', in: 'query', schema: { type: 'integer', default: 10, description: 'minutes' } },
        ],
        responses: { '200': { description: 'OK' }, '404': { description: 'No source covers the position/window' } },
      },
    },
    '/vector': {
      get: {
        summary:
          'Set/drift vector at a position (GRIB grid preferred, nearest usable station as fallback; ' + 'response `source` says which)',
        parameters: [
          { name: 'latitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'longitude', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'time', in: 'query', schema: { type: 'string', format: 'date-time' } },
        ],
        responses: { '200': { description: 'OK' }, '404': { description: 'No coverage / no station in range' } },
      },
    },
    '/catalog': {
      get: { summary: 'Cached tide/current dataset catalog (Tidal Currents Manager)', responses: { '200': { description: 'OK' } } },
    },
    '/catalog/refresh': {
      post: {
        summary: 'Force a catalog re-fetch',
        responses: { '200': { description: 'OK' }, '502': { description: 'Fetch failed — cached copy returned alongside the error' } },
      },
    },
    '/datasets': {
      get: {
        summary: 'Installed dataset inventory (manifest installs + orphaned/legacy files)',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/datasets/{id}': {
      delete: {
        summary: 'Remove an installed or orphaned dataset',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Refused — outside the managed directories' },
          '404': { description: 'Unknown dataset id' },
        },
      },
    },
    '/storage': {
      get: { summary: 'Disk usage for the plugin data directories', responses: { '200': { description: 'OK' } } },
    },
    '/downloads': {
      get: { summary: 'All download jobs', responses: { '200': { description: 'OK' } } },
      post: {
        summary: 'Start a catalog-driven download',
        responses: { '200': { description: 'OK' }, '404': { description: 'Unknown catalog source' } },
      },
    },
    '/downloads/{id}': {
      get: {
        summary: 'Download job progress',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' }, '404': { description: 'Unknown job id' } },
      },
    },
    '/priority': {
      get: { summary: 'Current source-type priority order and per-dataset stack', responses: { '200': { description: 'OK' } } },
      put: {
        summary: 'Set the source-type priority order and/or the per-dataset stack',
        responses: { '200': { description: 'OK' }, '400': { description: 'Invalid order permutation or dataset id list' } },
      },
    },
    '/datasets/{id}/auto-update': {
      put: {
        summary: 'Include (enabled: true) or exclude (enabled: false) a manifest install from the automatic update sweep',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['enabled'],
                properties: { enabled: { type: 'boolean', description: 'false = excluded from the sweep, true = included.' } },
              },
            },
          },
        },
        responses: { '200': { description: 'OK' }, '400': { description: 'Invalid body' }, '404': { description: 'Unknown dataset id' } },
      },
    },
    '/settings/auto-download': {
      get: { summary: 'Auto-download interval and last sweep', responses: { '200': { description: 'OK' } } },
      put: {
        summary: 'Set the auto-download interval in hours (0 = off) and/or whether water-level datasets are included',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                description: 'At least one of the two fields.',
                anyOf: [{ required: ['intervalHours'] }, { required: ['includeWaterLevel'] }],
                properties: {
                  intervalHours: { type: 'integer', enum: [...AUTO_DOWNLOAD_CHOICES], description: 'Hours between sweeps; 0 = off.' },
                  includeWaterLevel: { type: 'boolean', description: 'Include water-level datasets in the automatic downloads.' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'OK' },
          '400': { description: 'Neither field given, or an invalid interval or includeWaterLevel' },
          '503': { description: 'The setting could not be saved' },
        },
      },
    },
    '/cleanup-candidates': {
      get: {
        summary:
          'Installed datasets far from the vessel that could be removed to free disk space (admin); { vesselPosition, maxDistanceNm, candidates }',
        parameters: [
          {
            name: 'maxDistanceNm',
            in: 'query',
            schema: { type: 'number', minimum: 0, default: 50 },
            description: 'Distance from the vessel beyond which a dataset is a candidate.',
          },
        ],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/downloads/events': {
      get: {
        summary: 'Server-sent events: every download job that reaches a terminal state',
        responses: { '200': { description: 'OK', content: { 'text/event-stream': { schema: { type: 'string' } } } } },
      },
    },
    '/downloads/{id}/events': {
      get: {
        summary: 'Server-sent events: progress of one download job',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'OK', content: { 'text/event-stream': { schema: { type: 'string' } } } },
          '404': { description: 'Unknown job id' },
        },
      },
    },
    '/coverage': structuredClone(s100OpenApi.paths['/coverage']),
    '/s111': structuredClone(s100OpenApi.paths['/s111']),
    '/s100/events': structuredClone(s100OpenApi.paths['/s100/events']),
    '/s104': structuredClone(s100OpenApi.paths['/s104']),
  },
};

// Both named and default exports — Signal K's importOrRequire() uses
// module.default for ESM plugins.
export { pluginConstructor, AUTO_DOWNLOAD_NOT_STARTED, s100OpenApi };
export default pluginConstructor;
