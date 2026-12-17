// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** The shared disk budget and the start paths that use it. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { runAutoUpdateSweep } from '../dist/autoUpdate.js';
import { DownloadEngine, DownloadJob, FileSelector, selectorsOverlap } from '../dist/downloads.js';
import { ManifestInstall, writeManifestAtomic } from '../dist/manifest.js';
import { DiskBudget, createDiskBudget } from '../dist/storage.js';
import { startPlannedCompanions } from '../dist/waterLevelCompanions.js';
import { fakeCatalog, waterLevelCatalog } from './waterlevel-fixture.js';

async function withStatfs<T>(blocks: number, bfree: number, fn: () => Promise<T>): Promise<T> {
  const original = (fs.promises as any).statfs;
  (fs.promises as any).statfs = async () => ({ bsize: 1, blocks, bfree });
  try {
    return await fn();
  } finally {
    (fs.promises as any).statfs = original;
  }
}

test('one budget: bytes held by a started job count against every later gate until that job ends', async () => {
  const listeners: Array<(j: { id: string }) => void> = [];
  const budget = createDiskBudget(os.tmpdir(), {
    onAnyDone: (l) => {
      listeners.push(l);
      return () => {};
    },
  });
  await withStatfs(1000, 1000, async () => {
    // Empty disk, 90% = 900 bytes.
    const sweep = await budget.open();
    assert.equal(sweep.fits(500), true);
    sweep.hold('j1', 500);
    const followUp = await budget.open(); // another path, its own scan
    assert.equal(followUp.fits(500), false, 'the same free space is not spent twice');
    assert.equal(followUp.fits(400), true);
    // fits() alone never reserves.
    assert.equal(followUp.fits(400), true);
    listeners.forEach((l) => l({ id: 'j1' })); // the job ended
    assert.equal((await budget.open()).fits(500), true, 'released at done/error');
  });
});

function fakeEngine(throwOnStart = false) {
  const started: Array<{ sourceId: string; selector?: FileSelector }> = [];
  const e: DownloadEngine = {
    start: (sourceId, selector) => {
      if (throwOnStart) throw new Error('gone from the catalog');
      started.push({ sourceId, selector });
      return { id: `j${started.length}`, catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null } as DownloadJob;
    },
    get: () => undefined,
    list: () => [],
    cancel: () => {},
    onUpdate: () => () => {},
    onAnyDone: () => () => {},
    hasInFlight: (s, sel) => started.some((x) => x.sourceId === s && selectorsOverlap(x.selector, sel)),
  };
  return { e, started };
}

const curA = (): ManifestInstall => ({
  id: 'cur-grib:A:forecast',
  catalogSourceId: 'cur-grib',
  type: 'grib2',
  files: ['grib/A/f.grb2'],
  size_bytes: 10,
  downloaded_at: new Date().toISOString(),
  cycle: new Date().toISOString(),
  regionId: 'A',
  fileType: 'forecast',
});

function stubBudget() {
  const holds: Array<[string, number]> = [];
  const budget: DiskBudget = { reserve: () => {}, open: async () => ({ fits: () => true, hold: (id, b) => void holds.push([id, b]) }) };
  return { budget, holds };
}

function setup(throwOnStart: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-wl-budget-'));
  const manifestPath = path.join(root, 'install-manifest.json');
  fs.mkdirSync(path.join(root, 'grib/A'), { recursive: true });
  fs.writeFileSync(path.join(root, 'grib/A/f.grb2'), 'x');
  writeManifestAtomic(manifestPath, { manifest_version: 1, installs: [curA()] });
  const { e, started } = fakeEngine(throwOnStart);
  return { root, manifestPath, e, started, catalog: fakeCatalog(waterLevelCatalog()) };
}

test('the sweep reserves only for a start that succeeded (a start() that throws holds nothing)', async () => {
  const bad = setup(true);
  const b1 = stubBudget();
  await runAutoUpdateSweep({
    catalog: bad.catalog,
    downloads: bad.e,
    manifestPath: bad.manifestPath,
    dataDir: bad.root,
    diskBudget: b1.budget,
    waterLevel: () => ({ includeWaterLevel: true, declined: [] }),
  });
  assert.deepEqual(b1.holds, []);

  const ok = setup(false);
  const b2 = stubBudget();
  await runAutoUpdateSweep({
    catalog: ok.catalog,
    downloads: ok.e,
    manifestPath: ok.manifestPath,
    dataDir: ok.root,
    diskBudget: b2.budget,
    waterLevel: () => ({ includeWaterLevel: true, declined: [] }),
  });
  assert.deepEqual(b2.holds, [['j1', 10]], 'held for the job id, sized by the currents install');
});

test('a catch-up whose switch went off while the disk was scanned starts nothing', async () => {
  const s = setup(false);
  const deps = { catalog: s.catalog, downloads: s.e, manifestPath: s.manifestPath, dataDir: s.root };
  assert.deepEqual(await startPlannedCompanions(deps, [], () => false), []);
  assert.deepEqual(s.started, []);
  // And a budget shared with the sweep is used (holds the water level it started).
  const b = stubBudget();
  assert.deepEqual(await startPlannedCompanions({ ...deps, diskBudget: b.budget }, [], () => true), ['cur-wl:A:forecast']);
  assert.deepEqual(b.holds, [['j1', 10]]);
});

test('a job that ends after a gate was opened still counts against that gate until a fresh scan', async () => {
  const listeners: Array<(j: { id: string }) => void> = [];
  const budget = createDiskBudget(os.tmpdir(), {
    onAnyDone: (l) => {
      listeners.push(l);
      return () => {};
    },
  });
  await withStatfs(1000, 1000, async () => {
    const early = await budget.open();
    early.hold('j1', 500);
    const gate = await budget.open(); // scan: 0 used + 500 held
    assert.equal(gate.fits(400), true);
    listeners.forEach((l) => l({ id: 'j1' })); // ends AFTER the scan: its files are not in `gate`'s numbers
    assert.equal(gate.fits(500), false, 'its 500 bytes are not forgotten (500 + 500 > 900)');
    assert.equal(gate.fits(400), true);
    // A fresh scan sees the files on disk instead (here the mocked disk is still empty).
    assert.equal((await budget.open()).fits(900), true);
  });
});

test('the sweep re-reads the water-level switch before each companion start', async () => {
  const s = setup(false);
  let reads = 0;
  const r = await runAutoUpdateSweep({
    catalog: s.catalog,
    downloads: s.e,
    manifestPath: s.manifestPath,
    dataDir: s.root,
    waterLevel: () => ({ includeWaterLevel: ++reads === 1, declined: [] }), // on for planning, off by the first start
  });
  assert.deepEqual(r.started, []);
  assert.deepEqual(s.started, []);
});
