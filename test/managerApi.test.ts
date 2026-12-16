// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  MAX_PUBLIC_SSE_CLIENTS,
  PUBLIC_CATALOG_ERROR,
  PUBLIC_DOWNLOAD_ERROR,
  registerManagerRoutes,
  ManagerRouterLike,
  ManagerState,
} from '../dist/managerApi.js';
import { writeManifestAtomic, upsertInstall, readManifest, InstallManifest } from '../dist/manifest.js';
import { DEFAULT_PRIORITY } from '../dist/priority.js';
import { CatalogClient, CatalogState } from '../dist/catalog.js';
import { CatalogDocument, CatalogSource, validateCatalogDocument } from '../dist/catalogTypes.js';
import { DownloadEngine, DownloadJob } from '../dist/downloads.js';
import { fakeCatalog as fakeWaterLevelCatalog, rawCatalogFixture, waterLevelCatalog } from './waterlevel-fixture.js';

interface FakeRes {
  statusCode: number;
  body: unknown;
}

/** Minimal in-file RouterLike capture harness: records handlers, and a matching fake Req/Res pair. */
function makeHarness() {
  const handlers = new Map<string, (req: any, res: any) => void>();
  const router: ManagerRouterLike = {
    get: (p, h) => handlers.set(`GET ${p}`, h),
    post: (p, h) => handlers.set(`POST ${p}`, h),
    put: (p, h) => handlers.set(`PUT ${p}`, h),
    delete: (p, h) => handlers.set(`DELETE ${p}`, h),
  };
  function call(
    method: string,
    routePath: string,
    opts: { params?: Record<string, string>; body?: unknown; skPrincipal?: { permissions: string } } = {},
  ): Promise<FakeRes> {
    const h = handlers.get(`${method} ${routePath}`);
    if (!h) throw new Error(`no handler registered for ${method} ${routePath}`);
    const result: FakeRes = { statusCode: 200, body: undefined };
    // Handlers return void (the host router ignores promises), so wait for the
    // response itself, as a real client would.
    return new Promise<FakeRes>((resolve) => {
      const res = {
        status(code: number) {
          result.statusCode = code;
          return res;
        },
        json(body: unknown) {
          result.body = body;
          resolve(result);
        },
      };
      h({ params: opts.params ?? {}, query: {}, body: opts.body, skPrincipal: opts.skPrincipal }, res);
    });
  }
  return { router, call };
}

function tmpDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-currents-managerapi-'));
  for (const sub of ['harmonic', 'grib', 'utcef']) fs.mkdirSync(path.join(root, sub), { recursive: true });
  return { root, manifestPath: path.join(root, 'install-manifest.json') };
}

function fakeCatalogClient(sources: CatalogSource[] = [], opts: { refreshFails?: boolean } = {}): CatalogClient {
  const document: CatalogDocument | null = sources.length
    ? { catalog_schema_version: '1.0.0', version: 1, generated: new Date().toISOString(), source_count: sources.length, sources }
    : null;
  const state: CatalogState = document
    ? {
        status: 'cached',
        document,
        fetchedAt: new Date().toISOString(),
        error: null,
        sourceUrl: 'https://example.org/catalog.json',
        warnings: [],
      }
    : { status: 'empty', document: null, fetchedAt: null, error: null, sourceUrl: 'https://example.org/catalog.json', warnings: [] };
  return {
    get: () => state,
    isStale: () => false,
    refresh: async () => {
      if (opts.refreshFails) return { ...state, status: state.document ? 'cached' : 'error', error: 'network down' };
      return state;
    },
  };
}

function fakeDownloadEngine(): DownloadEngine {
  const jobs = new Map<string, DownloadJob>();
  return {
    start: (sourceId) => {
      const job: DownloadJob = { id: 'job-1', catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null };
      jobs.set(job.id, job);
      return job;
    },
    get: (id) => jobs.get(id),
    list: () => [...jobs.values()],
    cancel: () => {},
    onUpdate: () => () => {},
    onAnyDone: () => () => {},
    hasInFlight: () => false,
  };
}

function baseMgr(overrides: Partial<ManagerState> = {}): { mgr: ManagerState; dataDir: string; manifestPath: string } {
  const { root, manifestPath } = tmpDirs();
  let priority = [...DEFAULT_PRIORITY];
  let datasetStack: string[] = [];
  const mgr: ManagerState = {
    catalog: fakeCatalogClient(),
    downloads: fakeDownloadEngine(),
    manifestPath,
    dataDir: root,
    getPriority: () => priority,
    setPriority: (order) => {
      priority = order;
    },
    getDatasetStack: () => datasetStack,
    setDatasetStack: (ids) => {
      datasetStack = ids;
    },
    apiState: { data: null, error: null },
    getVesselPosition: () => null,
    autoDownload: {
      status: () => ({
        intervalHours: 0,
        lastSweep: null,
        includeWaterLevel: false,
        declined: [],
        choices: [0, 1, 6, 12, 24],
        nextCheckAt: null,
        running: false,
      }),
      setInterval: () => {
        throw new Error('not used');
      },
      update: () => {
        throw new Error('not used');
      },
      waterLevel: () => ({ includeWaterLevel: false, declined: [] }),
      decline: () => true,
      undecline: () => true,
      tick: async () => {},
      stop: () => {},
    },
    ...overrides,
  };
  return { mgr, dataDir: root, manifestPath };
}

test('GET /catalog returns the current catalog state shape', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/catalog');
  assert.equal(res.statusCode, 200);
  assert.equal((res.body as any).status, 'empty');
});

test('public read routes go on the `reads` router; mutations and admin-only reads stay on the main router', () => {
  const { mgr } = baseMgr();
  const recordingRouter = (out: string[]): ManagerRouterLike => ({
    get: (p) => {
      out.push(`GET ${p}`);
    },
    post: (p) => {
      out.push(`POST ${p}`);
    },
    put: (p) => {
      out.push(`PUT ${p}`);
    },
    delete: (p) => {
      out.push(`DELETE ${p}`);
    },
  });
  const admin: string[] = [];
  const pub: string[] = [];
  registerManagerRoutes(recordingRouter(admin), mgr, recordingRouter(pub));
  assert.deepEqual(pub.sort(), [
    'GET /catalog',
    'GET /datasets',
    'GET /downloads',
    'GET /downloads/:id',
    'GET /downloads/:id/events',
    'GET /downloads/events',
    'GET /priority',
    'GET /settings/auto-download',
    'GET /storage',
  ]);
  assert.deepEqual(admin.sort(), [
    'DELETE /datasets/:id',
    'GET /cleanup-candidates',
    'POST /catalog/refresh',
    'POST /downloads',
    'PUT /datasets/:id/auto-update',
    'PUT /priority',
    'PUT /settings/auto-download',
  ]);
});

test('GET /storage: non-admins share one cached scan; admins scan fresh and refresh it', async () => {
  const { mgr, dataDir } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const anon = { skPrincipal: { permissions: 'readonly' } };
  const before = ((await call('GET', '/storage', anon)).body as any).usedByPluginBytes;
  fs.writeFileSync(path.join(dataDir, 'grown.bin'), Buffer.alloc(4096));
  assert.equal(((await call('GET', '/storage', anon)).body as any).usedByPluginBytes, before, 'anon reuses the cached scan');
  const admin = ((await call('GET', '/storage', { skPrincipal: { permissions: 'admin' } })).body as any).usedByPluginBytes;
  assert.equal(admin, before + 4096, 'admin scans fresh');
  assert.equal(((await call('GET', '/storage', anon)).body as any).usedByPluginBytes, admin, "admin's scan refreshes the shared copy");
});

test('GET /storage hides the absolute data directory from non-admins only', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const anon = await call('GET', '/storage', { skPrincipal: { permissions: 'readonly' } });
  assert.equal((anon.body as any).path, undefined);
  const admin = await call('GET', '/storage', { skPrincipal: { permissions: 'admin' } });
  assert.equal(typeof (admin.body as any).path, 'string');
});

test('POST /catalog/refresh returns 502 with the cached copy on failure', async () => {
  const source: CatalogSource = {
    id: 's',
    source: 'test',
    type: 'grib2',
    name: 'S',
    description: '',
    contributor: 'C',
    url: 'https://x',
    tags: [],
    region: {
      name: 'r',
      bounding_box: { min_lat: 0, min_lon: 0, max_lat: 1, max_lon: 1 },
      boundary_geometry: { type: 'Polygon', coordinates: [] },
    },
    update_check: { method: 'sha256', last_checked: new Date().toISOString() },
    files: [],
  };
  const { mgr } = baseMgr({ catalog: fakeCatalogClient([source], { refreshFails: true }) });
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('POST', '/catalog/refresh');
  assert.equal(res.statusCode, 502);
  assert.equal((res.body as any).error, 'network down');
  assert.equal((res.body as any).document.sources.length, 1); // cached copy still present
});

test('GET /datasets merges manifest installs, orphan files, and UTCEF license metadata', async () => {
  const { mgr, dataDir, manifestPath } = baseMgr({
    apiState: {
      data: null,
      error: null,
      utcef: {
        get: () =>
          ({
            dir: path.join(dataDir, 'utcef'),
            files: ['nl.utcef'],
            currentStations: [],
            heightStationCount: 0,
            unsupportedFeatureCount: 0,
            warnings: [],
            license: 'CC-BY-4.0',
            licenseUrl: 'https://x/license',
            citationRequired: 'cite me',
            copyright: '(c) test',
          }) as any,
        error: null,
      },
    } as any,
  });
  fs.writeFileSync(path.join(dataDir, 'utcef', 'nl.utcef'), 'dummy');
  fs.writeFileSync(path.join(dataDir, 'harmonic', 'HARMONIC'), 'legacy'); // orphan — not in manifest
  const manifest: InstallManifest = { manifest_version: 1, installs: [] };
  writeManifestAtomic(
    manifestPath,
    upsertInstall(manifest, {
      id: 'nl-utcef',
      catalogSourceId: 'nl-utcef',
      type: 'utcef',
      files: ['utcef/nl.utcef'],
      size_bytes: 5,
      downloaded_at: new Date().toISOString(),
    }),
  );

  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/datasets');
  const body = res.body as any[];
  const installed = body.find((d) => d.id === 'nl-utcef');
  assert.ok(installed, JSON.stringify(body));
  assert.equal(installed.license, 'CC-BY-4.0');
  assert.equal(installed.citationRequired, 'cite me');
  const orphan = body.find((d) => d.id === 'orphan:harmonic:harmonic/HARMONIC');
  assert.ok(orphan, JSON.stringify(body));
  assert.equal(orphan.catalogSourceId, null);
});

test('GET /datasets finds a manually-dropped file in ANY folder structure under Data Directory, not just harmonic/grib/utcef', async () => {
  // The download engine's own harmonic/grib/utcef split (plus per-region
  // subfolders for GRIB2/UTCEF) is purely its own tidiness convention — nothing
  // requires a user's own files to follow it. A GRIB2 file dropped in some
  // unrelated nested folder (e.g. copied in from an old backup) must still
  // surface as an orphan dataset.
  const { mgr, dataDir } = baseMgr();
  const customDir = path.join(dataDir, 'my-own-backup', '2025-currents');
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(path.join(customDir, 'saildocs.grb2'), 'grib-bytes');

  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/datasets');
  const body = res.body as any[];
  const orphan = body.find((d) => d.id === 'orphan:grib:my-own-backup/2025-currents/saildocs.grb2');
  assert.ok(orphan, JSON.stringify(body));
  assert.equal(orphan.type, 'grib2');
});

test('GET /datasets exposes expiry countdown fields for an expiry-method install nearing its max age', async () => {
  const { mgr, dataDir, manifestPath } = baseMgr();
  const maxAgeHours = 24;
  const ageHours = 21.6; // 10% of maxAgeHours remaining
  const cycleMs = Date.now() - ageHours * 3600_000;
  const source: CatalogSource = {
    id: 'grib-forecast',
    source: 'noaa',
    type: 'grib2',
    name: 'Forecast',
    description: '',
    contributor: 'NOAA',
    url: 'https://x',
    tags: [],
    region: {
      name: 'r',
      bounding_box: { min_lat: 0, min_lon: 0, max_lat: 1, max_lon: 1 },
      boundary_geometry: { type: 'Polygon', coordinates: [] },
    },
    update_check: { method: 'expiry', last_checked: new Date().toISOString(), max_age_hours: maxAgeHours },
    files: [],
  };
  mgr.catalog = {
    get: () => ({
      status: 'cached',
      document: { catalog_schema_version: '1.0.0', version: 1, generated: '', source_count: 1, sources: [source] },
      fetchedAt: new Date().toISOString(),
      error: null,
      sourceUrl: '',
      warnings: [],
    }),
    refresh: async () => mgr.catalog.get(),
    isStale: () => false,
  };
  fs.writeFileSync(path.join(dataDir, 'grib', 'f.grb2'), 'x');
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'grib-forecast',
        catalogSourceId: 'grib-forecast',
        type: 'grib2',
        files: ['grib/f.grb2'],
        size_bytes: 1,
        downloaded_at: new Date().toISOString(),
        cycle: new Date(cycleMs).toISOString(),
      },
    ),
  );

  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/datasets');
  const entry = (res.body as any[]).find((d) => d.id === 'grib-forecast');
  assert.ok(entry, JSON.stringify(res.body));
  assert.equal(entry.status, 'active'); // not yet past max_age_hours
  assert.equal(entry.updateCheckMethod, 'expiry');
  assert.equal(entry.maxAgeHours, maxAgeHours);
  assert.ok(Math.abs(entry.remainingHours - 2.4) < 0.01, entry.remainingHours);
  assert.equal(entry.expiresAt, new Date(cycleMs + maxAgeHours * 3600_000).toISOString());
});

test('GET /datasets reports a negative remainingHours once past max_age_hours, status stays update-available', async () => {
  const { mgr, dataDir, manifestPath } = baseMgr();
  const maxAgeHours = 24;
  const cycleMs = Date.now() - 30 * 3600_000; // 6h past expiry
  const source: CatalogSource = {
    id: 'grib-forecast',
    source: 'noaa',
    type: 'grib2',
    name: 'Forecast',
    description: '',
    contributor: 'NOAA',
    url: 'https://x',
    tags: [],
    region: {
      name: 'r',
      bounding_box: { min_lat: 0, min_lon: 0, max_lat: 1, max_lon: 1 },
      boundary_geometry: { type: 'Polygon', coordinates: [] },
    },
    update_check: { method: 'expiry', last_checked: new Date().toISOString(), max_age_hours: maxAgeHours },
    files: [],
  };
  mgr.catalog = {
    get: () => ({
      status: 'cached',
      document: { catalog_schema_version: '1.0.0', version: 1, generated: '', source_count: 1, sources: [source] },
      fetchedAt: new Date().toISOString(),
      error: null,
      sourceUrl: '',
      warnings: [],
    }),
    refresh: async () => mgr.catalog.get(),
    isStale: () => false,
  };
  fs.writeFileSync(path.join(dataDir, 'grib', 'f.grb2'), 'x');
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'grib-forecast',
        catalogSourceId: 'grib-forecast',
        type: 'grib2',
        files: ['grib/f.grb2'],
        size_bytes: 1,
        downloaded_at: new Date().toISOString(),
        cycle: new Date(cycleMs).toISOString(),
      },
    ),
  );

  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/datasets');
  const entry = (res.body as any[]).find((d) => d.id === 'grib-forecast');
  assert.ok(entry, JSON.stringify(res.body));
  assert.equal(entry.status, 'update-available');
  assert.ok(entry.remainingHours < 0, entry.remainingHours);
});

test('DELETE /datasets/:id refuses an orphan id with a path-traversal filename', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('DELETE', '/datasets/:id', { params: { id: 'orphan:harmonic:../../../etc/passwd' } });
  assert.equal(res.statusCode, 400);
});

test('DELETE /datasets/:id on an orphan file already removed outside the plugin succeeds (idempotent)', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('DELETE', '/datasets/:id', { params: { id: 'orphan:utcef:utcef/gone.utcef' } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
});

test('DELETE /datasets/:id deletes a real install and its files, updates the manifest', async () => {
  const { mgr, dataDir, manifestPath } = baseMgr();
  fs.writeFileSync(path.join(dataDir, 'grib', 'f.grb2'), 'x');
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'grib-install',
        catalogSourceId: 'grib-install',
        type: 'grib2',
        files: ['grib/f.grb2'],
        size_bytes: 1,
        downloaded_at: new Date().toISOString(),
      },
    ),
  );
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('DELETE', '/datasets/:id', { params: { id: 'grib-install' } });
  assert.equal(res.statusCode, 200);
  assert.ok(!fs.existsSync(path.join(dataDir, 'grib', 'f.grb2')));
});

test('DELETE /datasets/:id calls onDataChanged for an install and an orphan, not for an unknown id', async () => {
  let changed = 0;
  const { mgr, dataDir, manifestPath } = baseMgr({ onDataChanged: () => changed++ });
  fs.writeFileSync(path.join(dataDir, 'grib', 'f.grb2'), 'x');
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'grib-install',
        catalogSourceId: 'grib-install',
        type: 'grib2',
        files: ['grib/f.grb2'],
        size_bytes: 1,
        downloaded_at: new Date().toISOString(),
      },
    ),
  );
  fs.writeFileSync(path.join(dataDir, 'grib', 'o.grb2'), 'x');
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  assert.equal((await call('DELETE', '/datasets/:id', { params: { id: 'grib-install' } })).statusCode, 200);
  assert.equal(changed, 1);
  assert.equal((await call('DELETE', '/datasets/:id', { params: { id: 'orphan:grib:grib/o.grb2' } })).statusCode, 200);
  assert.equal(changed, 2);
  assert.equal((await call('DELETE', '/datasets/:id', { params: { id: 'does-not-exist' } })).statusCode, 404);
  assert.equal(changed, 2);
});

test('DELETE /datasets/:id returns 404 for an unknown id', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('DELETE', '/datasets/:id', { params: { id: 'does-not-exist' } });
  assert.equal(res.statusCode, 404);
});

test('GET /datasets reports a never-toggled install as included in auto-download', async () => {
  const { mgr, manifestPath } = baseMgr();
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'plain',
        catalogSourceId: 'plain',
        type: 'grib2',
        files: [],
        size_bytes: 1,
        downloaded_at: new Date().toISOString(),
      },
    ),
  );
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const entry = ((await call('GET', '/datasets', {})).body as any[]).find((d) => d.id === 'plain');
  assert.equal(entry.autoUpdate, true);
});

test('PUT /datasets/:id/auto-update with enabled:false opts the install out', async () => {
  const { mgr, manifestPath } = baseMgr();
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'grib-install',
        catalogSourceId: 'grib-install',
        type: 'grib2',
        files: [],
        size_bytes: 1,
        downloaded_at: new Date().toISOString(),
      },
    ),
  );
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  assert.equal(
    (await call('PUT', '/datasets/:id/auto-update', { params: { id: 'grib-install' }, body: { enabled: false } })).statusCode,
    200,
  );
  const entry = ((await call('GET', '/datasets', {})).body as any[]).find((d) => d.id === 'grib-install');
  assert.equal(entry.autoUpdate, false);
});

test('GET /settings/auto-download returns the controller status', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/settings/auto-download', { skPrincipal: { permissions: 'readonly' } });
  assert.equal(res.statusCode, 200);
  assert.equal((res.body as any).intervalHours, 0);
  assert.deepEqual((res.body as any).choices, [0, 1, 6, 12, 24]);
});

test('PUT /settings/auto-download validates the interval and forwards a valid one', async () => {
  const set: number[] = [];
  const { mgr } = baseMgr();
  mgr.autoDownload = {
    ...mgr.autoDownload,
    setInterval: (h) => {
      set.push(h);
      return {
        intervalHours: h,
        lastSweep: null,
        includeWaterLevel: false,
        declined: [],
        choices: [0, 1, 6, 12, 24],
        nextCheckAt: null,
        running: true,
      };
    },
  };
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  for (const bad of [3, '6', null, undefined]) {
    assert.equal((await call('PUT', '/settings/auto-download', { body: { intervalHours: bad } })).statusCode, 400, `rejects ${bad}`);
  }
  const ok = await call('PUT', '/settings/auto-download', { body: { intervalHours: 6 } });
  assert.equal(ok.statusCode, 200);
  assert.equal((ok.body as any).intervalHours, 6);
  assert.deepEqual(set, [6]);
});

test('GET /settings/auto-download carries includeWaterLevel and declined', async () => {
  const { mgr } = baseMgr();
  const original = mgr.autoDownload;
  mgr.autoDownload = { ...original, status: () => ({ ...original.status(), includeWaterLevel: true, declined: ['a:b:forecast'] }) };
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/settings/auto-download', { skPrincipal: { permissions: 'readonly' } });
  assert.equal((res.body as any).includeWaterLevel, true);
  assert.deepEqual((res.body as any).declined, ['a:b:forecast']);
});

test('PUT /settings/auto-download: includeWaterLevel and/or intervalHours, at least one, each validated', async () => {
  const updates: unknown[] = [];
  const { mgr } = baseMgr();
  const status = (extra: object) => ({
    intervalHours: 0 as const,
    lastSweep: null,
    includeWaterLevel: false,
    declined: [],
    choices: [0, 1, 6, 12, 24] as const,
    nextCheckAt: null,
    running: false,
    ...extra,
  });
  mgr.autoDownload = {
    ...mgr.autoDownload,
    setInterval: (h) => {
      updates.push({ intervalHours: h });
      return status({ intervalHours: h });
    },
    update: (change) => {
      updates.push(change);
      return status({ ...change });
    },
  };
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  for (const bad of [
    {},
    { includeWaterLevel: 'yes' },
    { includeWaterLevel: 1 },
    { includeWaterLevel: null },
    { intervalHours: 3, includeWaterLevel: true },
    { includeWaterLevel: true, intervalHours: '6' },
  ]) {
    assert.equal((await call('PUT', '/settings/auto-download', { body: bad })).statusCode, 400, JSON.stringify(bad));
  }
  assert.deepEqual(updates, []);
  const on = await call('PUT', '/settings/auto-download', { body: { includeWaterLevel: true } });
  assert.equal(on.statusCode, 200);
  assert.equal((on.body as any).includeWaterLevel, true);
  const both = await call('PUT', '/settings/auto-download', { body: { includeWaterLevel: false, intervalHours: 6 } });
  assert.equal((both.body as any).intervalHours, 6);
  assert.deepEqual(updates, [
    { intervalHours: undefined, includeWaterLevel: true },
    { intervalHours: 6, includeWaterLevel: false },
  ]);
});

test('PUT /settings/auto-download returns 503 before the plugin has started', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  assert.equal((await call('PUT', '/settings/auto-download', { body: { intervalHours: 1 } })).statusCode, 503);
});

test('PUT /datasets/:id/auto-update enables the flag, persists across a re-read', async () => {
  const { mgr, manifestPath } = baseMgr();
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'grib-install',
        catalogSourceId: 'grib-install',
        type: 'grib2',
        files: [],
        size_bytes: 1,
        downloaded_at: new Date().toISOString(),
      },
    ),
  );
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('PUT', '/datasets/:id/auto-update', { params: { id: 'grib-install' }, body: { enabled: true } });
  assert.equal(res.statusCode, 200);

  const res2 = await call('GET', '/datasets', {});
  const entry = (res2.body as any[]).find((d) => d.id === 'grib-install');
  assert.equal(entry.autoUpdate, true);
});

test('PUT /datasets/:id/auto-update returns 400 when enabled is not a boolean', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('PUT', '/datasets/:id/auto-update', { params: { id: 'x' }, body: { enabled: 'yes' } });
  assert.equal(res.statusCode, 400);
});

test('PUT /datasets/:id/auto-update returns 404 for an unknown (or orphan) id', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('PUT', '/datasets/:id/auto-update', { params: { id: 'orphan:harmonic:HARMONIC' }, body: { enabled: true } });
  assert.equal(res.statusCode, 404);
});

test('GET /priority returns the current order and default', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/priority');
  assert.deepEqual((res.body as any).order, DEFAULT_PRIORITY);
  assert.deepEqual((res.body as any).default, DEFAULT_PRIORITY);
});

test('PUT /priority validates the order, 400 on an invalid permutation', async () => {
  const { mgr } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const bad = await call('PUT', '/priority', { body: { order: ['grib2', 'grib2', 'harmonic'] } });
  assert.equal(bad.statusCode, 400);
  const good = await call('PUT', '/priority', { body: { order: ['utcef', 'harmonic', 'grib2'] } });
  assert.equal(good.statusCode, 200);
  assert.deepEqual((good.body as any).order, ['utcef', 'harmonic', 'grib2']);
  const after = await call('GET', '/priority');
  assert.deepEqual((after.body as any).order, ['utcef', 'harmonic', 'grib2']);
});

test('GET/PUT /priority dataset stack: persisted order first, unranked installs appended in type order', async () => {
  const { mgr, manifestPath } = baseMgr();
  let manifest: InstallManifest = { manifest_version: 1, installs: [] };
  for (const [id, type] of [
    ['a-grib', 'grib2'],
    ['b-utcef', 'utcef'],
    ['c-utcef', 'utcef'],
  ] as const) {
    manifest = upsertInstall(manifest, {
      id,
      catalogSourceId: id,
      type,
      files: [`${id}.dat`],
      size_bytes: 1,
      downloaded_at: new Date().toISOString(),
    });
  }
  writeManifestAtomic(manifestPath, manifest);
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);

  // No stack persisted yet — everything appended in type order (grib2 first).
  const initial = await call('GET', '/priority');
  assert.deepEqual((initial.body as any).datasets, ['a-grib', 'b-utcef', 'c-utcef']);

  const bad = await call('PUT', '/priority', { body: { datasets: ['c-utcef', 'c-utcef'] } });
  assert.equal(bad.statusCode, 400); // duplicate id

  // Rank one dataset on top (with a stale id that must be dropped); the rest follow in type order.
  const good = await call('PUT', '/priority', { body: { datasets: ['c-utcef', 'gone-id'] } });
  assert.equal(good.statusCode, 200);
  assert.deepEqual((good.body as any).datasets, ['c-utcef', 'a-grib', 'b-utcef']);
});

test('non-admins get generic error texts (no paths, no catalog URL) on every job view and /catalog; admins see them verbatim', () => {
  const { mgr } = baseMgr();
  const err = "HTTP 404 fetching https://user:secret@intranet.example/cat/x.grb2; ENOSPC: write '/srv/data/grib/x.grb2.part'";
  const job: DownloadJob = { id: 'j', catalogSourceId: 's', state: 'error', bytes: 0, totalBytes: null, error: err };
  const anyDone: ((j: DownloadJob) => void)[] = [];
  const jobUpdate: ((j: DownloadJob) => void)[] = [];
  mgr.downloads = {
    ...fakeDownloadEngine(),
    list: () => [job],
    get: () => ({ ...job, state: 'active', error: undefined }),
    onUpdate: (_id, cb) => {
      jobUpdate.push(cb);
      return () => {};
    },
    onAnyDone: (cb) => {
      anyDone.push(cb);
      return () => {};
    },
  };
  mgr.catalog = {
    get: () => ({
      status: 'cached',
      document: null,
      fetchedAt: null,
      error: 'fetch failed: https://intranet.example/c.json?token=abc',
      sourceUrl: 'https://intranet.example/c.json?token=abc',
      warnings: [],
    }),
    refresh: async () => mgr.catalog.get(),
    isStale: () => false,
  } as CatalogClient;
  const handlers = new Map<string, (req: any, res: any) => void>();
  registerManagerRoutes({ get: (p, h) => handlers.set(p, h), post: () => {}, put: () => {}, delete: () => {} }, mgr);
  const call = (p: string, principal?: { permissions: string }) => {
    let body: any;
    handlers.get(p)!(
      { params: { id: 'j' }, query: {}, skPrincipal: principal },
      {
        status() {
          return this;
        },
        json(b: unknown) {
          body = b;
        },
      },
    );
    return body;
  };
  const closers: (() => void)[] = [];
  const sse = (p: string, principal: { permissions: string }) => {
    const frames: any[] = [];
    const res = {
      status() {
        return res;
      },
      json() {},
      writeHead() {},
      write(c: string) {
        if (c.startsWith('data: ')) frames.push(JSON.parse(c.slice(6)));
        return true;
      },
      end() {},
      on(_e: string, cb: () => void) {
        closers.push(cb);
      },
    };
    handlers.get(p)!({ params: { id: 'j' }, query: {}, skPrincipal: principal }, res);
    return frames;
  };
  const anon = { permissions: 'readonly' };
  const admin = { permissions: 'admin' };
  assert.equal(call('/downloads', anon)[0].error, PUBLIC_DOWNLOAD_ERROR);
  assert.equal(call('/downloads/:id', anon).error, undefined, 'no error → nothing to hide');
  assert.equal(call('/downloads', admin)[0].error, err);
  assert.equal(call('/downloads')[0].error, err); // security off: no principal

  try {
    const anonGlobal = sse('/downloads/events', anon);
    const adminGlobal = sse('/downloads/events', admin);
    const anonJob = sse('/downloads/:id/events', anon);
    anyDone.forEach((cb) => cb(job));
    jobUpdate.forEach((cb) => cb(job));
    assert.equal(anonGlobal[0].error, PUBLIC_DOWNLOAD_ERROR);
    assert.equal(adminGlobal[0].error, err);
    assert.equal(anonJob.at(-1).error, PUBLIC_DOWNLOAD_ERROR);
  } finally {
    closers.forEach((c) => c()); // clears the heartbeat timers
  }

  const cat = call('/catalog', anon);
  assert.equal(cat.sourceUrl, '');
  assert.equal(cat.error, PUBLIC_CATALOG_ERROR);
  assert.ok(!JSON.stringify(cat).includes('intranet'), JSON.stringify(cat));
  const adminCat = call('/catalog', admin);
  assert.equal(adminCat.sourceUrl, 'https://intranet.example/c.json?token=abc');
  assert.match(adminCat.error, /token=abc/);
});

test('non-admin shared reads (/datasets, /storage, /priority) are invalidated by every change made through the plugin', async () => {
  const { mgr, dataDir, manifestPath } = baseMgr();
  let fireDone: ((j: DownloadJob) => void) | null = null;
  mgr.downloads = {
    ...fakeDownloadEngine(),
    onAnyDone: (cb) => {
      fireDone = cb;
      return () => {
        fireDone = null;
      };
    },
  };
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr); // before any engine-specific hook exists, like registerWithRouter before start()
  const anon = { skPrincipal: { permissions: 'readonly' } };
  const count = async () => ((await call('GET', '/datasets', anon)).body as unknown[]).length;
  const used = async () => ((await call('GET', '/storage', anon)).body as any).usedByPluginBytes as number;

  // 1. A download finishing (onAnyDone) — hooked lazily, on the engine current at request time.
  assert.equal(await count(), 0);
  const usedBefore = await used();
  fs.writeFileSync(path.join(dataDir, 'grib', 'a.grb2'), Buffer.alloc(64));
  assert.equal(await count(), 0, 'cached until something changes');
  fireDone!({ id: 'j', catalogSourceId: 's', state: 'done', bytes: 64, totalBytes: 64 });
  assert.equal(await count(), 1, 'completion invalidates /datasets');
  assert.equal(await used(), usedBefore + 64, 'completion invalidates /storage');

  // 2. start()/restart swaps the engine: the old hook is dropped, the new one is used.
  let fireDone2: ((j: DownloadJob) => void) | null = null;
  mgr.downloads = {
    ...fakeDownloadEngine(),
    onAnyDone: (cb) => {
      fireDone2 = cb;
      return () => {};
    },
  };
  fs.writeFileSync(path.join(dataDir, 'grib', 'b.grb2'), Buffer.alloc(8));
  assert.equal(await count(), 2, 'a new engine invalidates by itself');
  assert.equal(fireDone, null, 'hook on the replaced engine was removed');
  fs.writeFileSync(path.join(dataDir, 'grib', 'c.grb2'), Buffer.alloc(8));
  assert.equal(await count(), 2);
  fireDone2!({ id: 'k', catalogSourceId: 's', state: 'error', bytes: 0, totalBytes: null });
  assert.equal(await count(), 3);

  // 3. Mutation routes.
  const del = await call('DELETE', '/datasets/:id', { params: { id: 'orphan:grib:grib/c.grb2' } });
  assert.equal(del.statusCode, 200);
  assert.equal(await count(), 2, 'DELETE invalidates');

  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] } as InstallManifest,
      {
        id: 'inst-1',
        catalogSourceId: 'src',
        type: 'grib2',
        files: ['grib/a.grb2'],
        downloaded_at: new Date().toISOString(),
        size_bytes: 64,
      } as any,
    ),
  );
  fireDone2!({ id: 'm', catalogSourceId: 'src', state: 'done', bytes: 64, totalBytes: 64 });
  const pri = async () => (await call('GET', '/priority', anon)).body as any;
  assert.deepEqual((await pri()).datasets, ['inst-1']);
  const datasetsNow = (await call('GET', '/datasets', anon)).body as any[];
  assert.equal(datasetsNow.find((d) => d.id === 'inst-1').autoUpdate, true);
  assert.equal((await call('PUT', '/datasets/:id/auto-update', { params: { id: 'inst-1' }, body: { enabled: false } })).statusCode, 200);
  assert.equal(
    ((await call('GET', '/datasets', anon)).body as any[]).find((d) => d.id === 'inst-1').autoUpdate,
    false,
    'auto-update invalidates',
  );

  assert.equal((await call('PUT', '/priority', { body: { order: ['harmonic', 'utcef', 'grib2'] } })).statusCode, 200);
  assert.deepEqual((await pri()).order, ['harmonic', 'utcef', 'grib2'], 'PUT /priority invalidates');

  // 4. A catalog that re-synced (new fetchedAt) invalidates too.
  let fetchedAt = '2026-01-01T00:00:00Z';
  mgr.catalog = {
    get: () => ({ status: 'cached', document: null, fetchedAt, error: null, sourceUrl: '', warnings: [] }),
    refresh: async () => mgr.catalog.get(),
    isStale: () => false,
  } as CatalogClient;
  await count();
  fs.writeFileSync(path.join(dataDir, 'grib', 'd.grb2'), Buffer.alloc(8));
  const n = await count();
  fetchedAt = '2026-01-02T00:00:00Z';
  assert.equal(await count(), n + 1, 'catalog re-sync invalidates');
});

test('a failing read is a 500 (generic text for non-admins, verbatim for admins) and is not cached', async () => {
  const { mgr } = baseMgr();
  let fail = true;
  mgr.getPriority = () => {
    if (fail) throw new Error('boom /secret/path');
    return [...DEFAULT_PRIORITY];
  };
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const anon = { skPrincipal: { permissions: 'readonly' } };
  const r1 = await call('GET', '/priority', anon);
  assert.equal(r1.statusCode, 500);
  assert.ok(!JSON.stringify(r1.body).includes('secret'));
  const a1 = await call('GET', '/priority', { skPrincipal: { permissions: 'admin' } });
  assert.equal(a1.statusCode, 500, 'a synchronous throw on the admin path is a 500 too, not an unhandled rejection');
  assert.match(JSON.stringify(a1.body), /boom/, 'admins see the real error');
  fail = false;
  const r2 = await call('GET', '/priority', anon);
  assert.equal(r2.statusCode, 200, 'the failure was not cached');
});

for (const route of ['/downloads/events', '/downloads/:id/events'])
  test(`SSE ${route} caps concurrent non-admin viewers (503 beyond MAX_PUBLIC_SSE_CLIENTS); admins are never capped`, () => {
    const { mgr } = baseMgr();
    const jobId = mgr.downloads.start('s', {}).id; // the per-job feed 404s an unknown job before admission
    const handlers = new Map<string, (req: any, res: any) => void>();
    registerManagerRoutes({ get: (p, h) => handlers.set(p, h), post: () => {}, put: () => {}, delete: () => {} }, mgr);
    const closers: (() => void)[] = [];
    const open = (principal: { permissions: string }) => {
      let status = 200;
      const res = {
        status(c: number) {
          status = c;
          return res;
        },
        json() {},
        writeHead() {},
        write() {
          return true;
        },
        end() {},
        on(_e: string, cb: () => void) {
          closers.push(cb);
        },
      };
      handlers.get(route)!({ params: { id: jobId }, query: {}, skPrincipal: principal }, res);
      return status;
    };
    for (let i = 0; i < MAX_PUBLIC_SSE_CLIENTS; i++) assert.equal(open({ permissions: 'readonly' }), 200);
    assert.equal(open({ permissions: 'readonly' }), 503);
    assert.equal(open({ permissions: 'admin' }), 200);
    closers[0](); // one viewer disconnects → a slot frees up
    assert.equal(open({ permissions: 'readonly' }), 200);
    closers.forEach((c) => c());
  });

test('GET /datasets: non-admins share one cached scan; admins scan fresh and refresh it', async () => {
  const { mgr, dataDir } = baseMgr();
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const anon = { skPrincipal: { permissions: 'readonly' } };
  const admin = { skPrincipal: { permissions: 'admin' } };
  const before = ((await call('GET', '/datasets', anon)).body as unknown[]).length;
  fs.writeFileSync(path.join(dataDir, 'x.grb2'), Buffer.alloc(16));
  assert.equal(((await call('GET', '/datasets', anon)).body as unknown[]).length, before, 'anon reuses the cached list');
  assert.equal(((await call('GET', '/datasets', admin)).body as unknown[]).length, before + 1, 'admin scans fresh');
  assert.equal(((await call('GET', '/datasets', anon)).body as unknown[]).length, before + 1, 'admin refreshed the shared cache');
});

test('securityEnabled: a missing principal is NOT admin (fails closed)', async () => {
  const { mgr } = baseMgr();
  mgr.catalog = {
    get: () => ({
      status: 'cached',
      document: null,
      fetchedAt: null,
      error: null,
      sourceUrl: 'https://intranet.example/c.json',
      warnings: [],
    }),
    refresh: async () => mgr.catalog.get(),
    isStale: () => false,
  } as CatalogClient;
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr, router, { securityEnabled: () => true });
  assert.equal(((await call('GET', '/catalog')).body as any).sourceUrl, '');
  assert.ok(!('path' in ((await call('GET', '/storage')).body as any)));
  assert.equal(
    ((await call('GET', '/catalog', { skPrincipal: { permissions: 'admin' } })).body as any).sourceUrl,
    'https://intranet.example/c.json',
  );
});

test('SSE /downloads/:id/events on a terminal job closes at once and frees its public slot', () => {
  const { mgr } = baseMgr();
  mgr.downloads = { ...fakeDownloadEngine(), get: (id) => ({ id, catalogSourceId: 's', state: 'done', bytes: 1, totalBytes: 1 }) };
  const handlers = new Map<string, (req: any, res: any) => void>();
  registerManagerRoutes({ get: (p, h) => handlers.set(p, h), post: () => {}, put: () => {}, delete: () => {} }, mgr);
  for (let i = 0; i < MAX_PUBLIC_SSE_CLIENTS + 1; i++) {
    let status = 200;
    let ended = false;
    const res = {
      status(c: number) {
        status = c;
        return res;
      },
      json() {},
      writeHead() {},
      write() {
        return true;
      },
      end() {
        ended = true;
      },
      on() {},
    };
    handlers.get('/downloads/:id/events')!({ params: { id: 'j' }, query: {}, skPrincipal: { permissions: 'readonly' } }, res);
    assert.equal(status, 200);
    assert.ok(ended, 'stream ended after the snapshot');
  }
});

test('a GRIB file under waterlevel/ is never a currents orphan, and /priority has no water-level entries', async () => {
  const { mgr, dataDir, manifestPath } = baseMgr();
  fs.mkdirSync(path.join(dataDir, 'waterlevel', 'A'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'waterlevel', 'datum'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'waterlevel', 'A', 'a.grb2'), 'x');
  fs.writeFileSync(path.join(dataDir, 'grib', 'cur.grb2'), 'x');
  let manifest: InstallManifest = { manifest_version: 1, installs: [] };
  const base = { catalogSourceId: 's', size_bytes: 1, downloaded_at: new Date().toISOString() };
  manifest = upsertInstall(manifest, { ...base, id: 'cur', type: 'grib2', files: ['grib/cur.grb2'] });
  manifest = upsertInstall(manifest, { ...base, id: 'wl', type: 'grib2-waterlevel', files: ['waterlevel/A/b.grb2'] });
  manifest = upsertInstall(manifest, { ...base, id: 'sep', type: 'grib2-datum-separation', files: ['waterlevel/datum/s.grb2'] });
  writeManifestAtomic(manifestPath, manifest);
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);

  const datasets = (await call('GET', '/datasets')).body as any[];
  // Never a currents (grib) orphan; the stray file is a water-level orphan of its own kind.
  assert.deepEqual(datasets.filter((d) => d.id.startsWith('orphan:grib:')).length, 0, JSON.stringify(datasets));
  assert.deepEqual(
    datasets.filter((d) => d.id.startsWith('orphan:')).map((d) => d.id),
    ['orphan:waterlevel:waterlevel/A/a.grb2'],
  );
  // They are still listed as installs (Smart Cleanup / the UI need them).
  assert.deepEqual(
    datasets
      .filter((d) => !d.id.startsWith('orphan:'))
      .map((d) => d.id)
      .sort(),
    ['cur', 'sep', 'wl'],
  );

  const priority = await call('GET', '/priority');
  assert.deepEqual((priority.body as any).datasets, ['cur']);
  // A stale persisted id of a water-level install is dropped too.
  const put = await call('PUT', '/priority', { body: { datasets: ['wl', 'cur'] } });
  assert.deepEqual((put.body as any).datasets, ['cur']);
});

// ── water-level companions: DELETE cascade, declined, manual download ──

function wlHarness(installs: Array<Record<string, unknown>>) {
  const { mgr, dataDir, manifestPath } = baseMgr({ catalog: fakeWaterLevelCatalog(waterLevelCatalog()) });
  const declined: string[] = [];
  const undeclined: string[] = [];
  const original = mgr.autoDownload;
  mgr.autoDownload = { ...original, decline: (id) => (declined.push(id), true), undecline: (id) => (undeclined.push(id), true) };
  let manifest: InstallManifest = { manifest_version: 1, installs: [] };
  for (const i of installs) {
    const files = i.files as string[];
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(dataDir, f)), { recursive: true });
      fs.writeFileSync(path.join(dataDir, f), 'x');
    }
    manifest = upsertInstall(manifest, { catalogSourceId: 's', size_bytes: 1, downloaded_at: new Date().toISOString(), ...i } as any);
  }
  writeManifestAtomic(manifestPath, manifest);
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  return { mgr, dataDir, manifestPath, call, declined, undeclined };
}

const curI = (region: string, type = 'forecast') => ({
  id: `cur-grib:${region}:${type}`,
  catalogSourceId: 'cur-grib',
  type: 'grib2',
  files: [`grib/${region}/${type}.grb2`],
  regionId: region,
  fileType: type,
});
const wlI = (region: string, extra: Record<string, unknown> = {}) => ({
  id: `cur-wl:${region}:forecast`,
  catalogSourceId: 'cur-wl',
  type: 'grib2-waterlevel',
  files: [`waterlevel/${region}/f.grb2`],
  regionId: region,
  fileType: 'forecast',
  ...extra,
});
const gridI = (extra: Record<string, unknown> = {}) => ({
  id: 'sep-grids:B_native_to_lat.grb2',
  catalogSourceId: 'sep-grids',
  type: 'grib2-datum-separation',
  files: ['waterlevel/datum/B_native_to_lat.grb2'],
  filename: 'B_native_to_lat.grb2',
  ...extra,
});

test('DELETE the last currents install of a region removes its companion water level and the grid nobody lists, never a user water level', async () => {
  const h = wlHarness([
    curI('B'),
    wlI('B', { origin: 'companion', datumDeps: ['sep-grids:B_native_to_lat.grb2'] }),
    gridI({ origin: 'dependency' }),
    curI('A'),
    wlI('A'),
  ]);
  const res = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:B:forecast' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, removed: ['cur-wl:B:forecast', 'sep-grids:B_native_to_lat.grb2'] });
  assert.deepEqual(
    readManifest(h.manifestPath).installs.map((i) => i.id),
    ['cur-grib:A:forecast', 'cur-wl:A:forecast'],
  );
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'waterlevel/B/f.grb2')));
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'waterlevel/datum/B_native_to_lat.grb2')));
  assert.deepEqual(h.declined, [], 'a cascade removal is not a decline');

  // A's water level is the user's own: it survives its currents region.
  const a = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:A:forecast' } });
  assert.deepEqual(a.body, { ok: true });
  assert.ok(readManifest(h.manifestPath).installs.some((i) => i.id === 'cur-wl:A:forecast'));
});

test('DELETE: a shared grid goes only with the last reference; the nowcast of a region keeps the companion while the forecast stays', async () => {
  const h = wlHarness([
    curI('A'),
    curI('A', 'nowcast'),
    wlI('A', { origin: 'companion' }),
    wlI('B', { origin: 'companion', datumDeps: ['sep-grids:B_native_to_lat.grb2'] }),
    wlI('B2', { id: 'cur-wl:B2:forecast', files: ['waterlevel/B2/f.grb2'], datumDeps: ['sep-grids:B_native_to_lat.grb2'] }),
    gridI({ origin: 'dependency' }),
  ]);
  assert.deepEqual((await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:A:nowcast' } })).body, { ok: true });
  assert.ok(
    readManifest(h.manifestPath).installs.some((i) => i.id === 'cur-wl:A:forecast'),
    'companion kept',
  );
  // Deleting one of the two water-level installs keeps the grid for the other.
  assert.deepEqual((await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:B2:forecast' } })).body, { ok: true });
  assert.ok(readManifest(h.manifestPath).installs.some((i) => i.id === 'sep-grids:B_native_to_lat.grb2'));
  // The last reference goes (by hand: the companion is declined, and its grid removed with it).
  const last = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:B:forecast' } });
  assert.deepEqual(last.body, { ok: true, removed: ['sep-grids:B_native_to_lat.grb2'] });
  assert.deepEqual(h.declined, ['cur-wl:B:forecast']);
});

test('DELETE a companion water level by hand adds it to declined; a user water level is declined while its currents region is installed, not otherwise', async () => {
  const h = wlHarness([curI('A'), wlI('A', { origin: 'companion' }), wlI('B')]);
  await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:A:forecast' } });
  await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:B:forecast' } });
  assert.deepEqual(h.declined, ['cur-wl:A:forecast'], 'B has no currents install: nothing would bring it back');
  const u = wlHarness([curI('A'), wlI('A')]);
  await u.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:A:forecast' } });
  assert.deepEqual(u.declined, ['cur-wl:A:forecast'], 'a hand-installed water level is not reinstalled as a companion');
});

test('POST /downloads is a user download (origin user) and leaves the decline to the completion handler', async () => {
  const started: Array<[string, unknown, unknown]> = [];
  const h = wlHarness([]);
  h.mgr.downloads = {
    ...h.mgr.downloads,
    start: (sourceId, selector, options) => {
      started.push([sourceId, selector, options]);
      return { id: 'j', catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null };
    },
  };
  const res = await h.call('POST', '/downloads', { body: { sourceId: 'cur-wl', region_id: 'A' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(started[0][2], { origin: 'user' });
  assert.deepEqual(h.undeclined, [], 'cleared when the job succeeds (onDownloadDone), not when it starts');
});

// ── /catalog filtering and /datasets ownership fields ──

test('GET /catalog removes separation sources and their conversions, and annotates every water-level file with s104 (no grid ids)', async () => {
  const { mgr } = baseMgr({ catalog: fakeWaterLevelCatalog(waterLevelCatalog()) });
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  for (const principal of [undefined, { permissions: 'readonly' }]) {
    const res = await call('GET', '/catalog', { skPrincipal: principal });
    const doc = (res.body as any).document;
    assert.deepEqual(
      doc.sources.map((s: any) => s.id),
      ['cur-grib', 'cur-wl'],
    );
    assert.equal(doc.source_count, 2);
    const files = doc.sources[1].files;
    assert.deepEqual(files[0].s104, { eligible: true, datum: 'lat', method: 'official_grid', s100VerticalDatum: 23 });
    assert.deepEqual(files[1].s104, {
      eligible: true,
      datum: 'model_native',
      method: 'raw',
      s100VerticalDatum: 23,
      via: { toDatum: 'lat' },
    });
    assert.equal(files[2].s104.eligible, false);
    assert.match(files[2].s104.reason, /model-native/);
    assert.ok(!JSON.stringify(res.body).includes('sep-grids'), 'no grid id leaks');
    // The currents source is served untouched.
    assert.deepEqual(doc.sources[0], waterLevelCatalog().sources[0]);
  }
  // The validated document itself is not modified.
  assert.ok(mgr.catalog.get().document!.sources.some((s) => s.type === 'grib2-datum-separation'));
  assert.equal((mgr.catalog.get().document!.sources[1].files[0] as any).s104, undefined);
});

test('GET /catalog of a schema 1.0 catalog is served exactly as before', async () => {
  const doc = validateCatalogDocument(rawCatalogFixture('catalog-1.0.0-currents.json')).document;
  const { mgr } = baseMgr({ catalog: fakeWaterLevelCatalog(doc) });
  const { router, call } = makeHarness();
  registerManagerRoutes(router, mgr);
  const res = await call('GET', '/catalog', {});
  assert.deepEqual((res.body as any).document, doc);
});

test('GET /datasets carries origin, datumDeps and companionOf for water-level installs', async () => {
  const h = wlHarness([
    curI('B'),
    wlI('B', { origin: 'companion', datumDeps: ['sep-grids:B_native_to_lat.grb2'] }),
    gridI({ origin: 'dependency' }),
    wlI('Q'),
  ]);
  const res = await h.call('GET', '/datasets', {});
  const byId = Object.fromEntries((res.body as any[]).map((d) => [d.id, d]));
  assert.equal(byId['cur-grib:B:forecast'].origin, 'user');
  assert.equal(byId['cur-grib:B:forecast'].companionOf, undefined);
  assert.equal(byId['cur-wl:B:forecast'].origin, 'companion');
  assert.deepEqual(byId['cur-wl:B:forecast'].datumDeps, ['sep-grids:B_native_to_lat.grb2']);
  assert.deepEqual(byId['cur-wl:B:forecast'].companionOf, { sourceId: 'cur-grib', regionId: 'B' });
  assert.equal(byId['cur-wl:B:forecast'].type, 'grib2-waterlevel');
  assert.equal(byId['sep-grids:B_native_to_lat.grb2'].origin, 'dependency');
  assert.equal(byId['sep-grids:B_native_to_lat.grb2'].type, 'grib2-datum-separation');
  assert.equal(byId['cur-wl:Q:forecast'].companionOf, undefined, 'the catalog has no such file: no link is invented');
  assert.equal(byId['cur-wl:Q:forecast'].origin, 'user');
});

test('POST /downloads with refresh:true is a refresh: no origin change and a declined water level stays declined', async () => {
  const started: Array<[string, unknown, unknown]> = [];
  const h = wlHarness([wlI('A')]);
  h.mgr.downloads = {
    ...h.mgr.downloads,
    start: (sourceId, selector, options) => {
      started.push([sourceId, selector, options]);
      return { id: 'j', catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null };
    },
  };
  const res = await h.call('POST', '/downloads', { body: { sourceId: 'cur-wl', region_id: 'A', refresh: true } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(started[0][2], { refresh: true });
  assert.deepEqual(h.undeclined, []);
  // Anything but the boolean true is a plain install.
  await h.call('POST', '/downloads', { body: { sourceId: 'cur-wl', region_id: 'A', refresh: 'yes' } });
  assert.deepEqual(started[1][2], { origin: 'user' });
});

test('DELETE: a file that cannot be removed keeps its install tracked and answers 500; an already missing file counts as deleted', async () => {
  const h = wlHarness([curI('A'), curI('B')]);
  // A directory where the file should be: unlink fails with something other than ENOENT.
  fs.rmSync(path.join(h.dataDir, 'grib/A/forecast.grb2'));
  fs.mkdirSync(path.join(h.dataDir, 'grib/A/forecast.grb2'));
  const bad = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:A:forecast' } });
  assert.equal(bad.statusCode, 500);
  assert.ok(readManifest(h.manifestPath).installs.some((i) => i.id === 'cur-grib:A:forecast'));
  fs.rmSync(path.join(h.dataDir, 'grib/B/forecast.grb2')); // already gone
  const gone = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:B:forecast' } });
  assert.equal(gone.statusCode, 200);
  assert.ok(!readManifest(h.manifestPath).installs.some((i) => i.id === 'cur-grib:B:forecast'));
});

test('DELETE cascade: a companion whose file will not go stays tracked, is reported as failed, and its grid is kept', async () => {
  const h = wlHarness([
    curI('B'),
    wlI('B', { origin: 'companion', datumDeps: ['sep-grids:B_native_to_lat.grb2'] }),
    gridI({ origin: 'dependency' }),
  ]);
  fs.rmSync(path.join(h.dataDir, 'waterlevel/B/f.grb2'));
  fs.mkdirSync(path.join(h.dataDir, 'waterlevel/B/f.grb2'));
  const res = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:B:forecast' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, failed: ['cur-wl:B:forecast'] });
  assert.deepEqual(
    readManifest(h.manifestPath).installs.map((i) => i.id),
    ['cur-wl:B:forecast', 'sep-grids:B_native_to_lat.grb2'],
  );
});

test('DELETE cascade: a grid the retained companion resolves to through the catalog (no recorded datumDeps) is kept too', async () => {
  const h = wlHarness([curI('B'), wlI('B', { origin: 'companion' }), gridI({ origin: 'dependency' })]);
  fs.rmSync(path.join(h.dataDir, 'waterlevel/B/f.grb2'));
  fs.mkdirSync(path.join(h.dataDir, 'waterlevel/B/f.grb2'));
  const res = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:B:forecast' } });
  assert.deepEqual(res.body, { ok: true, failed: ['cur-wl:B:forecast'] });
  assert.ok(readManifest(h.manifestPath).installs.some((i) => i.id === 'sep-grids:B_native_to_lat.grb2'));
});

// ── orphans under waterlevel/, grid refresh ──

test('orphans under waterlevel/ are listed (grids as datum separation), tracked files and .part files are not, and they stay out of the priority stack', async () => {
  const h = wlHarness([wlI('A')]);
  const put = (rel: string) => {
    fs.mkdirSync(path.dirname(path.join(h.dataDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(h.dataDir, rel), 'x');
  };
  put('waterlevel/B/stray.grb2');
  put('waterlevel/datum/stray_grid.grb2');
  put('waterlevel/B/job.grb2.part');
  const datasets = ((await h.call('GET', '/datasets', {})).body as any[]).filter((d) => d.id.startsWith('orphan:'));
  assert.deepEqual(datasets.map((d) => [d.id, d.type]).sort(), [
    ['orphan:waterlevel:waterlevel/B/stray.grb2', 'grib2-waterlevel'],
    ['orphan:waterlevel:waterlevel/datum/stray_grid.grb2', 'grib2-datum-separation'],
  ]);
  const priority = await h.call('GET', '/priority');
  assert.ok(!(priority.body as any).datasets.some((d: string) => d.startsWith('orphan:')));
});

test('no orphan scan of waterlevel/ when the folder is absent, and none while a water-level job is running', async () => {
  const none = wlHarness([curI('A')]);
  let lists = 0;
  const realList = none.mgr.downloads.list;
  none.mgr.downloads.list = () => {
    lists++;
    return realList();
  };
  await none.call('GET', '/datasets', {});
  assert.equal(lists, 0, 'folder absent: not even the job list is read');

  const busy = wlHarness([]);
  fs.mkdirSync(path.join(busy.dataDir, 'waterlevel/B'), { recursive: true });
  fs.writeFileSync(path.join(busy.dataDir, 'waterlevel/B/half.grb2'), 'x');
  busy.mgr.downloads.list = () => [{ id: 'j', catalogSourceId: 'cur-wl', state: 'active', bytes: 0, totalBytes: null }];
  const res = (await busy.call('GET', '/datasets', {})).body as any[];
  assert.deepEqual(
    res.filter((d) => d.id.startsWith('orphan:')),
    [],
  );
});

test('DELETE an orphan under waterlevel/ removes the file; traversal, absolute and backslash paths and paths outside waterlevel/ are refused', async () => {
  const h = wlHarness([]);
  fs.mkdirSync(path.join(h.dataDir, 'waterlevel/B'), { recursive: true });
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/B/stray.grb2'), 'x');
  fs.writeFileSync(path.join(h.dataDir, 'grib/cur.grb2'), 'x');
  for (const bad of ['../grib/x.grb2', '/etc/passwd', 'waterlevel\\B\\x.grb2', 'waterlevel/../grib/cur.grb2', 'grib/cur.grb2']) {
    const r = await h.call('DELETE', '/datasets/:id', { params: { id: `orphan:waterlevel:${bad}` } });
    assert.equal(r.statusCode, 400, bad);
  }
  assert.ok(fs.existsSync(path.join(h.dataDir, 'grib/cur.grb2')));
  const ok = await h.call('DELETE', '/datasets/:id', { params: { id: 'orphan:waterlevel:waterlevel/B/stray.grb2' } });
  assert.equal(ok.statusCode, 200);
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'waterlevel/B/stray.grb2')));
});

test('POST /downloads for a separation grid is refresh-only; /datasets carries the grid filename', async () => {
  const started: Array<[string, unknown, unknown]> = [];
  const h = wlHarness([gridI({ origin: 'dependency' })]);
  h.mgr.downloads = {
    ...h.mgr.downloads,
    start: (sourceId, selector, options) => {
      started.push([sourceId, selector, options]);
      return { id: 'j', catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null };
    },
  };
  const plain = await h.call('POST', '/downloads', { body: { sourceId: 'sep-grids', filename: 'B_native_to_lat.grb2' } });
  assert.equal(plain.statusCode, 400);
  assert.deepEqual(started, []);
  const refresh = await h.call('POST', '/downloads', { body: { sourceId: 'sep-grids', filename: 'B_native_to_lat.grb2', refresh: true } });
  assert.equal(refresh.statusCode, 200);
  assert.deepEqual(started[0][1], { region_id: undefined, type: undefined, variant: undefined, filename: 'B_native_to_lat.grb2' });
  assert.deepEqual(started[0][2], { refresh: true });
  const ds = ((await h.call('GET', '/datasets', {})).body as any[]).find((d) => d.id === 'sep-grids:B_native_to_lat.grb2');
  assert.equal(ds.filename, 'B_native_to_lat.grb2');
});

test('orphan listing is empty while a grid job runs, even when its source has left the catalog (type recorded on the job)', async () => {
  const h = wlHarness([]);
  fs.mkdirSync(path.join(h.dataDir, 'waterlevel/datum'), { recursive: true });
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/datum/half.grb2'), 'x');
  h.mgr.downloads.list = () => [
    { id: 'j', catalogSourceId: 'sep-grids', state: 'active', bytes: 0, totalBytes: null, sourceType: 'grib2-datum-separation' },
  ];
  assert.deepEqual(
    ((await h.call('GET', '/datasets', {})).body as any[]).filter((d) => d.id.startsWith('orphan:')),
    [],
  );
  h.mgr.catalog = fakeWaterLevelCatalog({ ...waterLevelCatalog(), sources: [] });
  assert.deepEqual(
    ((await h.call('GET', '/datasets', {})).body as any[]).filter((d) => d.id.startsWith('orphan:')),
    [],
    'source gone from the catalog',
  );
  h.mgr.downloads.list = () => [];
  assert.equal(((await h.call('GET', '/datasets', {})).body as any[]).filter((d) => d.id.startsWith('orphan:')).length, 1);
});

test('DELETE orphan:waterlevel refuses (409) an installed file, a non-GRIB file and a running water-level job; a symlinked folder is refused', async () => {
  const h = wlHarness([gridI({ origin: 'dependency' })]);
  const del = (p: string) => h.call('DELETE', '/datasets/:id', { params: { id: `orphan:waterlevel:${p}` } });
  // Stale UI: the path became an installed grid.
  assert.equal((await del('waterlevel/datum/B_native_to_lat.grb2')).statusCode, 409);
  assert.ok(fs.existsSync(path.join(h.dataDir, 'waterlevel/datum/B_native_to_lat.grb2')));
  // .part of a running job and any other non-GRIB file.
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/datum/x.grb2.part'), 'x');
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/notes.txt'), 'x');
  assert.equal((await del('waterlevel/datum/x.grb2.part')).statusCode, 409);
  assert.equal((await del('waterlevel/notes.txt')).statusCode, 409);
  assert.ok(fs.existsSync(path.join(h.dataDir, 'waterlevel/datum/x.grb2.part')));
  // A job is writing there.
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/stray.grb2'), 'x');
  h.mgr.downloads.list = () => [
    { id: 'j', catalogSourceId: 'cur-wl', state: 'queued', bytes: 0, totalBytes: null, sourceType: 'grib2-waterlevel' },
  ];
  assert.equal((await del('waterlevel/stray.grb2')).statusCode, 409);
  h.mgr.downloads.list = () => [];
  assert.equal((await del('waterlevel/stray.grb2')).statusCode, 200);

  // A symlinked subfolder pointing out of waterlevel/ is refused (skipped where symlinks cannot be made).
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-outside-'));
  fs.writeFileSync(path.join(outside, 'victim.grb2'), 'x');
  try {
    fs.symlinkSync(outside, path.join(h.dataDir, 'waterlevel/link'), 'dir');
  } catch {
    return;
  }
  const r = await del('waterlevel/link/victim.grb2');
  assert.equal(r.statusCode, 400);
  assert.ok(fs.existsSync(path.join(outside, 'victim.grb2')));
});

test('POST /downloads refresh of a datum grid that is not installed is a 404 (it must not overwrite a hand-copied file)', async () => {
  const h = wlHarness([]);
  const res = await h.call('POST', '/downloads', { body: { sourceId: 'sep-grids', filename: 'B_native_to_lat.grb2', refresh: true } });
  assert.equal(res.statusCode, 404);
});

test('files under waterlevel/datum/ are datum grids, the rest is water level', async () => {
  const h = wlHarness([]);
  fs.mkdirSync(path.join(h.dataDir, 'waterlevel/datum/src'), { recursive: true });
  fs.mkdirSync(path.join(h.dataDir, 'waterlevel/regionA'), { recursive: true });
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/datum/g.grb2'), 'x');
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/datum/src/h.grb2'), 'x');
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/regionA/n.grb2'), 'x');
  const types = Object.fromEntries(((await h.call('GET', '/datasets', {})).body as any[]).map((d) => [d.name, d.type]));
  assert.equal(types['waterlevel/datum/g.grb2'], 'grib2-datum-separation');
  assert.equal(types['waterlevel/datum/src/h.grb2'], 'grib2-datum-separation', 'the per-source layout');
  assert.equal(types['waterlevel/regionA/n.grb2'], 'grib2-waterlevel');
});

test('DELETE of a datum grid a remaining water level still needs is refused (409) and nothing is touched; unused it goes', async () => {
  const h = wlHarness([wlI('B', { origin: 'companion' }), gridI({ origin: 'dependency' })]);
  const grid = path.join(h.dataDir, 'waterlevel/datum/B_native_to_lat.grb2');
  const res = await h.call('DELETE', '/datasets/:id', { params: { id: 'sep-grids:B_native_to_lat.grb2' } });
  assert.equal(res.statusCode, 409);
  assert.match((res.body as any).error, /cur-wl:B:forecast/);
  assert.ok(fs.existsSync(grid));
  assert.equal(readManifest(h.manifestPath).installs.length, 2);
  // Once the water level is gone the grid is free.
  assert.equal((await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:B:forecast' } })).statusCode, 200);
  const free = wlHarness([gridI({ origin: 'dependency' })]);
  assert.equal((await free.call('DELETE', '/datasets/:id', { params: { id: 'sep-grids:B_native_to_lat.grb2' } })).statusCode, 200);
});

test('Smart Cleanup does not offer a grid a water-level install still needs', async () => {
  const h = wlHarness([
    wlI('B', { origin: 'companion' }),
    gridI({ origin: 'dependency' }),
    {
      ...gridI(),
      id: 'sep-grids:Z_native_to_lat.grb2',
      filename: 'Z_native_to_lat.grb2',
      files: ['waterlevel/datum/Z_native_to_lat.grb2'],
    },
  ]);
  h.mgr.getVesselPosition = () => ({ lat: -80, lon: 100 });
  const res = await h.call('GET', '/cleanup-candidates', {});
  const ids = ((res.body as any).candidates as Array<{ id: string }>).map((c) => c.id);
  assert.ok(ids.includes('cur-wl:B:forecast'));
  assert.ok(ids.includes('sep-grids:Z_native_to_lat.grb2'), 'an unused grid is offered');
  assert.ok(!ids.includes('sep-grids:B_native_to_lat.grb2'), 'the grid cur-wl:B needs is not');
});

test('DELETE of a companion saves the decline FIRST: a failed save answers 503 and deletes nothing', async () => {
  const h = wlHarness([curI('A'), wlI('A', { origin: 'companion' })]);
  const order: string[] = [];
  const target = path.join(h.dataDir, 'waterlevel/A/f.grb2');
  h.mgr.autoDownload = {
    ...h.mgr.autoDownload,
    decline: () => (order.push(fs.existsSync(target) ? 'declined-before-delete' : 'declined-after-delete'), false),
  };
  const res = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:A:forecast' } });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(order, ['declined-before-delete']);
  assert.ok(fs.existsSync(target));
  assert.ok(readManifest(h.manifestPath).installs.some((i) => i.id === 'cur-wl:A:forecast'));

  const ok = wlHarness([curI('A'), wlI('A', { origin: 'companion' })]);
  const seen: boolean[] = [];
  const okTarget = path.join(ok.dataDir, 'waterlevel/A/f.grb2');
  ok.mgr.autoDownload = { ...ok.mgr.autoDownload, decline: () => (seen.push(fs.existsSync(okTarget)), true) };
  assert.equal((await ok.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:A:forecast' } })).statusCode, 200);
  assert.deepEqual(seen, [true], 'saved while the file was still there');
});

test('DELETE orphan: a non-canonical path is refused, and a path under waterlevel/ gets the water-level safeguards whatever the tag', async () => {
  const h = wlHarness([gridI({ origin: 'dependency' })]);
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/stray.grb2'), 'x');
  const del = (id: string) => h.call('DELETE', '/datasets/:id', { params: { id } });
  for (const bad of [
    'orphan:waterlevel:waterlevel/./stray.grb2',
    'orphan:waterlevel:waterlevel//stray.grb2',
    'orphan:waterlevel:waterlevel/datum/../stray.grb2',
  ]) {
    assert.equal((await del(bad)).statusCode, 400, bad);
  }
  assert.equal((await del('orphan:grib:waterlevel/stray.grb2')).statusCode, 400, 'mismatched tag');
  assert.equal((await del('orphan:harmonic:waterlevel/stray.grb2')).statusCode, 400);
  assert.equal((await del('orphan:waterlevel:grib/x.grb2')).statusCode, 400, 'a water-level tag stays inside waterlevel/');
  assert.ok(fs.existsSync(path.join(h.dataDir, 'waterlevel/stray.grb2')));
  assert.equal((await del('orphan:waterlevel:waterlevel/stray.grb2')).statusCode, 200);
});

test('POST /downloads reserves the estimated size on the shared budget (static: catalog size; template: previous or linked currents install), without refusing', async () => {
  const h = wlHarness([curI('A', 'forecast'), wlI('B')]);
  (h.mgr.catalog.get().document!.sources.find((s) => s.id === 'cur-grib')!.files[0] as any).size_bytes = 5;
  const reserved: Array<[string, number]> = [];
  h.mgr.diskBudget = { reserve: (id, b) => void reserved.push([id, b]), open: async () => ({ fits: () => false, hold: () => {} }) };
  let n = 0;
  h.mgr.downloads = {
    ...h.mgr.downloads,
    start: (sourceId) => ({ id: `j${++n}`, catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null }),
  };
  // Template with a previous install: its size. The wlI fixture installs have size 1.
  assert.equal((await h.call('POST', '/downloads', { body: { sourceId: 'cur-wl', region_id: 'B' } })).statusCode, 200);
  // Water level of A: not installed, so the size of its currents install (size 1).
  assert.equal((await h.call('POST', '/downloads', { body: { sourceId: 'cur-wl', region_id: 'A' } })).statusCode, 200);
  // A static separation grid (refresh): the catalog size, 2048.
  assert.equal(
    (await h.call('POST', '/downloads', { body: { sourceId: 'sep-grids', filename: 'B_native_to_lat.grb2', refresh: true } })).statusCode,
    404,
    'not installed: refused as before, nothing reserved',
  );
  assert.deepEqual(reserved, [
    ['j1', 1],
    ['j2', 1],
  ]);
});

test('a plugin that is not started cannot save a decline, so a delete that needs one answers 503', async () => {
  const { AUTO_DOWNLOAD_NOT_STARTED } = await import('../dist/index.js');
  assert.equal(AUTO_DOWNLOAD_NOT_STARTED.decline('x'), false);
  const h = wlHarness([curI('A'), wlI('A', { origin: 'companion' })]);
  h.mgr.autoDownload = AUTO_DOWNLOAD_NOT_STARTED;
  const res = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:A:forecast' } });
  assert.equal(res.statusCode, 503);
  assert.ok(fs.existsSync(path.join(h.dataDir, 'waterlevel/A/f.grb2')));
});

test('GET /datasets marks a datum grid inUse by the same rule as the delete refusal', async () => {
  const h = wlHarness([
    wlI('B'),
    gridI({ origin: 'dependency' }),
    {
      ...gridI(),
      id: 'sep-grids:Z_native_to_lat.grb2',
      filename: 'Z_native_to_lat.grb2',
      files: ['waterlevel/datum/Z_native_to_lat.grb2'],
    },
  ]);
  const list = (await h.call('GET', '/datasets', {})).body as any[];
  assert.equal(list.find((d) => d.id === 'sep-grids:B_native_to_lat.grb2').inUse, true, 'resolved through the catalog');
  assert.equal(list.find((d) => d.id === 'sep-grids:Z_native_to_lat.grb2').inUse, false);
  assert.equal(list.find((d) => d.id === 'cur-wl:B:forecast').inUse, undefined);
});

test('orphan paths: Waterlevel/ gets the water-level rules; the tracked file is protected by identity, not by spelling; an unverifiable parent is refused', async () => {
  const h = wlHarness([gridI({ origin: 'dependency' })]);
  const del = (id: string) => h.call('DELETE', '/datasets/:id', { params: { id } });
  assert.equal((await del('orphan:grib:Waterlevel/x.grb2')).statusCode, 400);
  assert.equal((await del('orphan:harmonic:WATERLEVEL/x.grb2')).statusCode, 400);
  const tracked = path.join(h.dataDir, 'waterlevel/datum/B_native_to_lat.grb2');
  // An alias (hard link) of the tracked file stays protected.
  let linked = true;
  try {
    fs.linkSync(tracked, path.join(h.dataDir, 'waterlevel/alias.grb2'));
  } catch {
    linked = false; // no hard links here: the alias check is skipped, the rest still runs
  }
  if (linked) {
    assert.equal((await del('orphan:waterlevel:waterlevel/alias.grb2')).statusCode, 409);
    assert.ok(fs.existsSync(path.join(h.dataDir, 'waterlevel/alias.grb2')));
  }
  // A distinct file that only differs in case is an ordinary orphan on a case-sensitive file system.
  const lowerPath = path.join(h.dataDir, 'waterlevel/datum/b_native_to_lat.grb2');
  fs.writeFileSync(lowerPath, 'distinct');
  if (fs.readFileSync(tracked, 'utf8') !== 'distinct') {
    assert.equal((await del('orphan:waterlevel:waterlevel/datum/b_native_to_lat.grb2')).statusCode, 200);
    assert.ok(fs.existsSync(tracked));
  }
  // The parent cannot be resolved for a reason other than "missing": refused, not guessed.
  fs.writeFileSync(path.join(h.dataDir, 'waterlevel/notes.grb2'), 'x');
  assert.equal((await del('orphan:waterlevel:waterlevel/notes.grb2/sub/x.grb2')).statusCode, 409);
});

test('DELETE: a symlinked folder cannot lead a tracked delete out of the data dir; a missing folder counts as deleted', async () => {
  const h = wlHarness([curI('A')]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-outside-'));
  fs.writeFileSync(path.join(outside, 'victim.grb2'), 'x');
  fs.rmSync(path.join(h.dataDir, 'grib/A'), { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(h.dataDir, 'grib/A'), 'dir');
    fs.writeFileSync(path.join(outside, 'forecast.grb2'), 'x');
  } catch {
    return;
  }
  const res = await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:A:forecast' } });
  assert.equal(res.statusCode, 500);
  assert.ok(fs.existsSync(path.join(outside, 'forecast.grb2')));
  assert.equal(readManifest(h.manifestPath).installs.length, 1, 'still tracked');
  fs.unlinkSync(path.join(h.dataDir, 'grib/A'));
  assert.equal((await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:A:forecast' } })).statusCode, 200);
});

test("POST /downloads refresh of anything not installed is a 404 (all types), by the engine's own selection; an installed one starts", async () => {
  const started: unknown[] = [];
  const h = wlHarness([curI('A'), gridI({ origin: 'dependency' })]);
  h.mgr.downloads = {
    ...h.mgr.downloads,
    start: (sourceId, selector, options) => {
      started.push([sourceId, selector, options]);
      return { id: `j${started.length}`, catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null };
    },
  };
  const post = (body: Record<string, unknown>) => h.call('POST', '/downloads', { body: { refresh: true, ...body } });
  assert.equal((await post({ sourceId: 'cur-wl', region_id: 'A' })).statusCode, 404, 'water level not installed');
  assert.equal((await post({ sourceId: 'cur-grib', region_id: 'B', type: 'forecast' })).statusCode, 404, 'currents region not installed');
  assert.equal(started.length, 0);
  assert.equal((await post({ sourceId: 'cur-grib', region_id: 'A', type: 'forecast' })).statusCode, 200);
  assert.equal((await post({ sourceId: 'sep-grids', filename: 'B_native_to_lat.grb2' })).statusCode, 200);
  assert.equal(started.length, 2);
});

test('a per-file separation refresh reserves only its own grid', async () => {
  const h = wlHarness([gridI({ origin: 'dependency' })]);
  const reserved: Array<[string, number]> = [];
  h.mgr.diskBudget = { reserve: (id, b) => void reserved.push([id, b]), open: async () => ({ fits: () => true, hold: () => {} }) };
  h.mgr.downloads = {
    ...h.mgr.downloads,
    start: (sourceId) => ({ id: 'j1', catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null }),
  };
  await h.call('POST', '/downloads', { body: { sourceId: 'sep-grids', filename: 'B_native_to_lat.grb2', refresh: true } });
  assert.deepEqual(reserved, [['j1', 2048]]);
});

test('mixed-case WaterLevel/ orphan directory is visible in /datasets and deletable via DELETE', async () => {
  const h = wlHarness([]);
  fs.mkdirSync(path.join(h.dataDir, 'WaterLevel'), { recursive: true });
  fs.writeFileSync(path.join(h.dataDir, 'WaterLevel/stray.grb2'), 'x');
  const ds = ((await h.call('GET', '/datasets', {})).body as any[]).filter((d) => d.id.startsWith('orphan:waterlevel:'));
  assert.equal(ds.length, 1);
  assert.equal(ds[0].id, 'orphan:waterlevel:WaterLevel/stray.grb2');
  assert.equal((await h.call('DELETE', '/datasets/:id', { params: { id: ds[0].id } })).statusCode, 200);
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'WaterLevel/stray.grb2')));
});

test('DELETE works when a type folder is itself a symlink to other storage (currents and water level); a nested link out of it is refused', async () => {
  const h = wlHarness([curI('A'), wlI('A')]);
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-usb-'));
  try {
    for (const dir of ['grib', 'waterlevel']) {
      fs.cpSync(path.join(h.dataDir, dir), path.join(storage, dir), { recursive: true });
      fs.rmSync(path.join(h.dataDir, dir), { recursive: true });
      fs.symlinkSync(path.join(storage, dir), path.join(h.dataDir, dir), 'dir');
    }
  } catch {
    return; // no symlinks here
  }
  assert.equal((await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-wl:A:forecast' } })).statusCode, 200);
  assert.equal((await h.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:A:forecast' } })).statusCode, 200);
  assert.ok(!fs.existsSync(path.join(storage, 'waterlevel/A/f.grb2')));
  assert.ok(!fs.existsSync(path.join(storage, 'grib/A/forecast.grb2')));
  assert.deepEqual(readManifest(h.manifestPath).installs, []);

  // A link INSIDE the type folder that leads out of it is still refused and keeps the install tracked.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-outside-'));
  fs.writeFileSync(path.join(outside, 'forecast.grb2'), 'x');
  const nested = wlHarness([curI('B')]);
  fs.rmSync(path.join(nested.dataDir, 'grib/B'), { recursive: true });
  fs.symlinkSync(outside, path.join(nested.dataDir, 'grib/B'), 'dir');
  assert.equal((await nested.call('DELETE', '/datasets/:id', { params: { id: 'cur-grib:B:forecast' } })).statusCode, 500);
  assert.ok(fs.existsSync(path.join(outside, 'forecast.grb2')));
});
