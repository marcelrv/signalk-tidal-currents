// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** runAutoUpdateSweep with water-level companions (8d), on the synthetic 1.1.0 catalog. */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { runAutoUpdateSweep } from '../dist/autoUpdate.js';
import { validateCatalogDocument } from '../dist/catalogTypes.js';
import { DownloadEngine, DownloadJob, FileSelector, selectorsOverlap } from '../dist/downloads.js';
import { InstallManifest, ManifestInstall, writeManifestAtomic } from '../dist/manifest.js';
import { fakeCatalog, rawCatalogFixture, waterLevelCatalog } from './waterlevel-fixture.js';

const FRESH = () => new Date().toISOString();

function engine() {
  const started: Array<{ sourceId: string; selector?: FileSelector; origin?: string; refresh?: boolean }> = [];
  const e: DownloadEngine = {
    start: (sourceId, selector, options) => {
      started.push({ sourceId, selector, origin: options?.origin, refresh: options?.refresh });
      return { id: `j${started.length}`, catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null } as DownloadJob;
    },
    get: () => undefined,
    list: () => [],
    cancel: () => {},
    onUpdate: () => () => {},
    onAnyDone: () => () => {},
    hasInFlight: (sourceId, selector) => started.some((s) => s.sourceId === sourceId && selectorsOverlap(s.selector, selector)),
  };
  return { e, started };
}

function cur(region: string, size = 10): ManifestInstall {
  return {
    id: `cur-grib:${region}:forecast`,
    catalogSourceId: 'cur-grib',
    type: 'grib2',
    files: [`grib/${region}/f.grb2`],
    size_bytes: size,
    downloaded_at: FRESH(),
    cycle: FRESH(),
    regionId: region,
    fileType: 'forecast',
  };
}

function setup(installs: ManifestInstall[], doc = waterLevelCatalog()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-wl-sweep-'));
  const manifestPath = path.join(root, 'install-manifest.json');
  const manifest: InstallManifest = { manifest_version: 1, installs };
  for (const i of installs)
    for (const f of i.files) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), 'x');
    }
  writeManifestAtomic(manifestPath, manifest);
  const { e, started } = engine();
  const deps = (settings?: { includeWaterLevel: boolean; declined: string[] }) => ({
    catalog: fakeCatalog(doc),
    downloads: e,
    manifestPath,
    dataDir: root,
    ...(settings ? { waterLevel: () => settings } : {}),
  });
  return { root, manifestPath, started, deps, e };
}

const ON = { includeWaterLevel: true, declined: [] as string[] };

test('switch off (or no setting at all): nothing is queued for fresh installs, whatever is eligible', async () => {
  const s = setup([cur('A'), cur('B')]);
  for (const deps of [s.deps(), s.deps({ includeWaterLevel: false, declined: [] })]) {
    const r = await runAutoUpdateSweep(deps);
    assert.deepEqual(r, { started: [], skippedInFlight: [], skippedDiskFull: [] });
  }
  assert.deepEqual(s.started, []);
});

test('switch off: a stale currents install is refreshed exactly as before, with no origin and no companion', async () => {
  const stale = { ...cur('A'), cycle: '2020-01-01T00:00:00Z' };
  const s = setup([stale]);
  const r = await runAutoUpdateSweep(s.deps({ includeWaterLevel: false, declined: [] }));
  assert.deepEqual(r.started, ['cur-grib:A:forecast']);
  assert.deepEqual(s.started, [
    {
      sourceId: 'cur-grib',
      selector: { region_id: 'A', type: 'forecast', variant: undefined, filename: undefined },
      origin: undefined,
      refresh: true,
    },
  ]);
});

test('switch on: A gets its water level, B its water level and grid (in that order), C nothing; reported as started', async () => {
  const s = setup([cur('A'), cur('B'), cur('C')]);
  const r = await runAutoUpdateSweep(s.deps(ON));
  assert.deepEqual(r.started, ['cur-wl:A:forecast', 'cur-wl:B:forecast', 'sep-grids:B_native_to_lat.grb2']);
  assert.deepEqual(
    s.started.map((x) => [x.sourceId, x.origin]),
    [
      ['cur-wl', 'companion'],
      ['cur-wl', 'companion'],
      ['sep-grids', 'dependency'],
    ],
  );
  assert.deepEqual(s.started[2].selector, { filename: 'B_native_to_lat.grb2' });
});

test('switch on: a second sweep while those jobs are in flight starts nothing and reports skippedInFlight; declined ids are left alone', async () => {
  const s = setup([cur('A'), cur('B')]);
  await runAutoUpdateSweep(s.deps(ON));
  const again = await runAutoUpdateSweep(s.deps(ON));
  assert.deepEqual(again.started, []);
  assert.deepEqual(again.skippedInFlight, ['cur-wl:A:forecast', 'cur-wl:B:forecast']); // the grid waits for its water level
  assert.equal(s.started.length, 3);

  const d = setup([cur('A'), cur('B')]);
  const r = await runAutoUpdateSweep(d.deps({ includeWaterLevel: true, declined: ['cur-wl:A:forecast', 'cur-wl:B:forecast'] }));
  assert.deepEqual(r.started, []);
});

test('forecast and nowcast of A give ONE water-level start', async () => {
  const nowcast: ManifestInstall = { ...cur('A'), id: 'cur-grib:A:nowcast', fileType: 'nowcast', files: ['grib/A/n.grb2'] };
  const s = setup([cur('A'), nowcast]);
  const r = await runAutoUpdateSweep(s.deps(ON));
  assert.deepEqual(r.started, ['cur-wl:A:forecast']);
});

test('water-level installs and separation grids are refreshed like any install; a grid is judged by its OWN file hash', async () => {
  const doc = waterLevelCatalog();
  const sep: any = doc.sources.find((s) => s.id === 'sep-grids')!;
  const mkGrid = (filename: string, sha256: string): ManifestInstall => ({
    id: `sep-grids:${filename}`,
    catalogSourceId: 'sep-grids',
    type: 'grib2-datum-separation',
    files: [`waterlevel/datum/${filename}`],
    sha256,
    size_bytes: 1,
    downloaded_at: FRESH(),
    filename,
    origin: 'dependency',
  });
  const wlStale: ManifestInstall = {
    id: 'cur-wl:A:forecast',
    catalogSourceId: 'cur-wl',
    type: 'grib2-waterlevel',
    files: ['waterlevel/A/f.grb2'],
    size_bytes: 1,
    downloaded_at: FRESH(),
    cycle: '2020-01-01T00:00:00Z',
    regionId: 'A',
    fileType: 'forecast',
    origin: 'companion',
  };
  const s = setup(
    [
      wlStale,
      mkGrid('B_native_to_lat.grb2', 'f'.repeat(64)), // differs from the catalog
      mkGrid('Z_native_to_lat.grb2', sep.files[1].sha256), // up to date, although it is not the first file
    ],
    doc,
  );
  const r = await runAutoUpdateSweep(s.deps(ON));
  assert.deepEqual(r.started.sort(), ['cur-wl:A:forecast', 'sep-grids:B_native_to_lat.grb2']);
  const refresh = s.started.find((x) => x.sourceId === 'cur-wl')!;
  assert.equal(refresh.origin, undefined, 'a refresh keeps the install origin');
  assert.deepEqual(s.started.find((x) => x.sourceId === 'sep-grids')!.selector, {
    region_id: undefined,
    type: undefined,
    variant: undefined,
    filename: 'B_native_to_lat.grb2',
  });
});

test('a manually installed water level without its grid gets the grid from the sweep (switch on)', async () => {
  const w: ManifestInstall = {
    id: 'cur-wl:B:forecast',
    catalogSourceId: 'cur-wl',
    type: 'grib2-waterlevel',
    files: ['waterlevel/B/f.grb2'],
    size_bytes: 1,
    downloaded_at: FRESH(),
    cycle: FRESH(),
    regionId: 'B',
    fileType: 'forecast',
  };
  const s = setup([w]);
  const r = await runAutoUpdateSweep(s.deps(ON));
  assert.deepEqual(r.started, ['sep-grids:B_native_to_lat.grb2']);
});

test('a newly published eligible file is picked up by the next sweep', async () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const without = JSON.parse(JSON.stringify(raw));
  without.sources[1].files = without.sources[1].files.filter((f: any) => f.region_id !== 'A');
  const before = validateCatalogDocument(without).document;
  const s = setup([cur('A')], before);
  assert.deepEqual((await runAutoUpdateSweep(s.deps(ON))).started, []);

  const s2 = setup([cur('A')], validateCatalogDocument(raw).document); // the catalog now lists it
  assert.deepEqual((await runAutoUpdateSweep(s2.deps(ON))).started, ['cur-wl:A:forecast']);
});

test('disk threshold: companions are skipped like any download; the size estimate is the currents install for a water level and the catalog size for a grid', async () => {
  const originalStatfs = (fs.promises as any).statfs;
  try {
    // 1000 bytes, 10 used: a 100 byte currents install estimate fits, 2048 (the grid) does not.
    (fs.promises as any).statfs = async () => ({ bsize: 1, blocks: 1000, bfree: 990 });
    const s = setup([cur('B', 100)]);
    const r = await runAutoUpdateSweep(s.deps(ON));
    assert.deepEqual(r.started, ['cur-wl:B:forecast']);
    assert.deepEqual(r.skippedDiskFull, ['sep-grids:B_native_to_lat.grb2']);

    // Currents install of 950 bytes: its water level would pass 90% and is skipped.
    (fs.promises as any).statfs = async () => ({ bsize: 1, blocks: 1000, bfree: 500 });
    const t = setup([cur('A', 950)]);
    const r2 = await runAutoUpdateSweep(t.deps(ON));
    assert.deepEqual(r2.started, []);
    assert.deepEqual(r2.skippedDiskFull, ['cur-wl:A:forecast']);
    assert.deepEqual(t.started, []);
  } finally {
    (fs.promises as any).statfs = originalStatfs;
  }
});

test('a cancelled sweep starts no companion', async () => {
  const s = setup([cur('A')]);
  const r = await runAutoUpdateSweep(s.deps(ON), () => true);
  assert.deepEqual(r.started, []);
  assert.deepEqual(s.started, []);
});

test('a grid is not started when its water-level file was skipped in the same pass, unless that install already exists', async () => {
  const originalStatfs = (fs.promises as any).statfs;
  try {
    // B's currents install is 500 bytes: its water level does not fit (1000 total, 10 used, 90% limit
    // = 890), but the 2048 byte grid would not either; use a roomy disk and a big currents install so
    // only the water level is refused and the 2048 grid alone would have fitted.
    (fs.promises as any).statfs = async () => ({ bsize: 1, blocks: 100000, bfree: 10100 }); // 89900 used
    const s = setup([cur('B', 5000)]);
    const r = await runAutoUpdateSweep(s.deps(ON));
    assert.deepEqual(r.skippedDiskFull, ['cur-wl:B:forecast']);
    assert.deepEqual(r.started, [], 'the grid is not started on its own');
    assert.deepEqual(s.started, []);
  } finally {
    (fs.promises as any).statfs = originalStatfs;
  }
  // The water level of B is installed already (grid missing): the grid is started.
  const w: ManifestInstall = {
    id: 'cur-wl:B:forecast',
    catalogSourceId: 'cur-wl',
    type: 'grib2-waterlevel',
    files: ['waterlevel/B/f.grb2'],
    size_bytes: 1,
    downloaded_at: FRESH(),
    cycle: FRESH(),
    regionId: 'B',
    fileType: 'forecast',
  };
  const t = setup([cur('B'), w]);
  assert.deepEqual((await runAutoUpdateSweep(t.deps(ON))).started, ['sep-grids:B_native_to_lat.grb2']);
});

test('refresh starts of the sweep carry refresh:true so a deleted install is not resurrected', async () => {
  const stale = { ...cur('A'), cycle: '2020-01-01T00:00:00Z' };
  const s = setup([stale]);
  await runAutoUpdateSweep(s.deps());
  assert.equal((s.started[0] as any).refresh, true);
});

const wlB = (): ManifestInstall => ({
  id: 'cur-wl:B:forecast',
  catalogSourceId: 'cur-wl',
  type: 'grib2-waterlevel',
  files: ['waterlevel/B/f.grb2'],
  size_bytes: 1,
  downloaded_at: FRESH(),
  cycle: FRESH(),
  regionId: 'B',
  fileType: 'forecast',
});

test('a grid missing for an EXISTING water-level install is planned with the switch off or unset; nothing else is', async () => {
  for (const settings of [undefined, { includeWaterLevel: false, declined: [] as string[] }]) {
    const s = setup([wlB(), cur('A')]);
    const r = await runAutoUpdateSweep(s.deps(settings));
    assert.deepEqual(r.started, ['sep-grids:B_native_to_lat.grb2']);
    assert.deepEqual(s.started, [
      { sourceId: 'sep-grids', selector: { filename: 'B_native_to_lat.grb2' }, origin: 'dependency', refresh: undefined },
    ]);
  }
});

test('a grid refresh reserves and checks the CURRENT catalog size, not the installed copy', async () => {
  const doc = waterLevelCatalog();
  const grid: ManifestInstall = {
    id: 'sep-grids:B_native_to_lat.grb2',
    catalogSourceId: 'sep-grids',
    type: 'grib2-datum-separation',
    files: ['waterlevel/datum/B_native_to_lat.grb2'],
    sha256: 'f'.repeat(64), // differs from the catalog: update available
    size_bytes: 1,
    downloaded_at: FRESH(),
    filename: 'B_native_to_lat.grb2',
    origin: 'dependency',
  };
  const s = setup([wlB(), grid], doc);
  const fitsAsked: number[] = [];
  const held: number[] = [];
  const diskBudget = {
    reserve: () => {},
    open: async () => ({ fits: (b: number) => (fitsAsked.push(b), true), hold: (_id: string, b: number) => void held.push(b) }),
  };
  const r = await runAutoUpdateSweep({ ...s.deps(ON), diskBudget });
  assert.deepEqual(r.started, [grid.id]);
  assert.deepEqual(fitsAsked, [2048]);
  assert.deepEqual(held, [2048]);
});

test('a companion declined (or installed) after the plan was made is not started', async () => {
  const declinedLater = setup([cur('A')]);
  let reads = 0;
  const r1 = await runAutoUpdateSweep({
    ...declinedLater.deps(ON),
    waterLevel: () => ({ includeWaterLevel: true, declined: reads++ === 0 ? [] : ['cur-wl:A:forecast'] }),
  });
  assert.deepEqual(r1.started, []);
  assert.deepEqual(declinedLater.started, []);

  const installedLater = setup([cur('A')]);
  reads = 0;
  const r2 = await runAutoUpdateSweep({
    ...installedLater.deps(ON),
    waterLevel: () => {
      if (reads++ === 1) {
        writeManifestAtomic(installedLater.manifestPath, {
          manifest_version: 1,
          installs: [cur('A'), { ...wlB(), id: 'cur-wl:A:forecast', regionId: 'A', files: ['waterlevel/A/f.grb2'] }],
        });
      }
      return { includeWaterLevel: true, declined: [] };
    },
  });
  assert.deepEqual(r2.started, []);
  assert.deepEqual(installedLater.started, []);
});

test('a datum grid whose file is gone (status error) is refreshed by the sweep; another install with a missing file is not', async () => {
  const grid: ManifestInstall = {
    id: 'sep-grids:B_native_to_lat.grb2',
    catalogSourceId: 'sep-grids',
    type: 'grib2-datum-separation',
    files: ['waterlevel/datum/B_native_to_lat.grb2'],
    size_bytes: 1,
    downloaded_at: FRESH(),
    filename: 'B_native_to_lat.grb2',
    origin: 'dependency',
  };
  const s = setup([wlB(), grid, cur('A')]);
  fs.rmSync(path.join(s.root, grid.files[0]));
  fs.rmSync(path.join(s.root, 'grib/A/f.grb2'));
  const r = await runAutoUpdateSweep(s.deps());
  assert.deepEqual(r.started, [grid.id]);
  assert.equal(s.started[0].refresh, true);
});

test('switch turned off mid-scan: no companion is started, but the grid of an existing water level still is', async () => {
  const s = setup([cur('A'), cur('B'), wlB()]);
  let reads = 0;
  const r = await runAutoUpdateSweep({ ...s.deps(ON), waterLevel: () => ({ includeWaterLevel: reads++ === 0, declined: [] }) });
  assert.deepEqual(r.started, ['sep-grids:B_native_to_lat.grb2']);
  assert.deepEqual(
    s.started.map((x) => x.sourceId),
    ['sep-grids'],
  );
});

test('a refresh candidate deleted or opted out while the sweep runs is skipped', async () => {
  const stale = (id: string): ManifestInstall => ({ ...cur(id), cycle: '2020-01-01T00:00:00Z' });
  const s = setup([stale('A'), stale('B')]);
  let calls = 0;
  const r = await runAutoUpdateSweep({
    ...s.deps(),
    diskBudget: {
      reserve: () => {},
      open: async () => {
        // After the plan, before the first start: A is deleted and B opted out.
        calls++;
        writeManifestAtomic(s.manifestPath, { manifest_version: 1, installs: [{ ...stale('B'), autoUpdate: false }] });
        return { fits: () => true, hold: () => {} };
      },
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(r.started, []);
  assert.deepEqual(s.started, []);
});

test('a sweep that outlives its plugin instance starts nothing on the new engine', async () => {
  const s = setup([cur('A'), cur('B')]);
  const next = engine();
  const deps: any = {
    ...s.deps(ON),
    diskBudget: { reserve: () => {}, open: async () => ((deps.downloads = next.e), { fits: () => true, hold: () => {} }) },
  };
  const r = await runAutoUpdateSweep(deps);
  assert.deepEqual(r.started, []);
  assert.deepEqual(next.started, []);
  assert.deepEqual(s.started, []);
});

test('a companion whose currents parent was removed after planning is not started', async () => {
  const s = setup([cur('A')]);
  const r = await runAutoUpdateSweep({
    ...s.deps(ON),
    diskBudget: {
      reserve: () => {},
      open: async () => (writeManifestAtomic(s.manifestPath, { manifest_version: 1, installs: [] }), { fits: () => true, hold: () => {} }),
    },
  });
  assert.deepEqual(r.started, []);
});
