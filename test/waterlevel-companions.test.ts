// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { validateCatalogDocument } from '../dist/catalogTypes.js';
import { DownloadEngine, DownloadJob, FileSelector, selectorsOverlap } from '../dist/downloads.js';
import { InstallManifest, ManifestInstall, readManifest, writeManifestAtomic } from '../dist/manifest.js';
import {
  companionEligibility,
  installStillNeeded,
  onDownloadDone,
  planCascade,
  planCompanions,
  planMissingGrids,
  reconcileDatumDeps,
  startPlannedCompanions,
} from '../dist/waterLevelCompanions.js';
import { fakeCatalog, rawCatalogFixture, waterLevelCatalog } from './waterlevel-fixture.js';

const NOW = '2026-07-03T00:00:00Z';
const GRID_B = 'sep-grids:B_native_to_lat.grb2';

function cur(region: string, type: 'forecast' | 'nowcast' = 'forecast', extra: Partial<ManifestInstall> = {}): ManifestInstall {
  return {
    id: `cur-grib:${region}:${type}`,
    catalogSourceId: 'cur-grib',
    type: 'grib2',
    files: [`grib/${region}/${type}.grb2`],
    size_bytes: 10,
    downloaded_at: NOW,
    regionId: region,
    fileType: type,
    ...extra,
  };
}

function wl(region: string, extra: Partial<ManifestInstall> = {}): ManifestInstall {
  return {
    id: `cur-wl:${region}:forecast`,
    catalogSourceId: 'cur-wl',
    type: 'grib2-waterlevel',
    files: [`waterlevel/${region}/f.grb2`],
    size_bytes: 1,
    downloaded_at: NOW,
    regionId: region,
    fileType: 'forecast',
    ...extra,
  };
}

function grid(extra: Partial<ManifestInstall> = {}): ManifestInstall {
  return {
    id: GRID_B,
    catalogSourceId: 'sep-grids',
    type: 'grib2-datum-separation',
    files: ['waterlevel/datum/B_native_to_lat.grb2'],
    size_bytes: 1,
    downloaded_at: NOW,
    filename: 'B_native_to_lat.grb2',
    ...extra,
  };
}

const manifestOf = (...installs: ManifestInstall[]): InstallManifest => ({ manifest_version: 1, installs });
const ids = (items: Array<{ sourceId: string; selector: FileSelector }>) =>
  items.map((i) => `${i.sourceId}:${i.selector.region_id ?? i.selector.filename}`);

// ── eligibility ──

test('companionEligibility: direct datum, via a separation grid, and not eligible', () => {
  const doc = waterLevelCatalog();
  const source = doc.sources.find((s) => s.id === 'cur-wl')!;
  const file = (r: string) => source.files.find((f: any) => f.region_id === r) as any;

  assert.deepEqual(companionEligibility(source, file('A'), doc), {
    eligible: true,
    datum: 'lat',
    method: 'official_grid',
    s100VerticalDatum: 23,
  });
  assert.deepEqual(companionEligibility(source, file('B'), doc), {
    eligible: true,
    datum: 'model_native',
    method: 'raw',
    s100VerticalDatum: 23,
    via: { toDatum: 'lat', gridSourceId: 'sep-grids', gridFilename: 'B_native_to_lat.grb2' },
  });
  const c = companionEligibility(source, file('C'), doc);
  assert.equal(c.eligible, false);
  assert.equal(c.via, undefined);
  assert.match(c.reason!, /model-native/);
});

test('companionEligibility: a conversion needs a grid of the same region, datums and a passing target; the first passing entry wins, chart datum first', () => {
  const mk = (patch: (raw: any) => void) => {
    const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
    patch(raw);
    const doc = validateCatalogDocument(raw).document;
    const source = doc.sources.find((s) => s.id === 'cur-wl')!;
    return companionEligibility(source, source.files.find((f: any) => f.region_id === 'B') as any, doc);
  };
  assert.equal(mk((r) => (r.sources[2].files = [r.sources[2].files[1]])).eligible, false, 'no grid for region B');
  assert.equal(mk((r) => (r.sources[2].files[0].from_datum = 'msl')).eligible, false, 'grid starts at another datum');
  assert.equal(mk((r) => (r.sources[2].files[0].to_datum = 'msl')).eligible, false, 'grid ends at another datum');
  assert.equal(
    mk((r) => (r.sources[1].files[1].datum_conversions[0].source_id = 'cur-grib')).eligible,
    false,
    'source is not a separation source',
  );
  assert.equal(
    mk((r) => (r.sources[1].files[1].datum_conversions[0].region_id = 'Z')).eligible,
    false,
    'entry region differs from the file region',
  );
  assert.equal(mk((r) => (r.sources[1].files[1].datum_conversions = undefined)).eligible, false, 'no conversion at all');
  // A conversion to a datum without an S-100 code does not pass.
  assert.equal(
    mk((r) => {
      r.sources[2].files[0].to_datum = 'chs_cd';
      r.sources[1].files[1].datum_conversions[0].to_datum = 'chs_cd';
    }).eligible,
    false,
  );
  // Two working entries: chart datum (lat) beats msl, whatever the order.
  const both = mk((r) => {
    r.sources[2].files.push({ ...r.sources[2].files[0], filename: 'B_native_to_msl.grb2', to_datum: 'msl' });
    r.sources[1].files[1].datum_conversions = [
      { to_datum: 'msl', source_id: 'sep-grids', region_id: 'B' },
      { to_datum: 'lat', source_id: 'sep-grids', region_id: 'B' },
    ];
  });
  assert.equal(both.via?.toDatum, 'lat');
  assert.equal(both.s100VerticalDatum, 23);
});

// ── planCompanions ──

test('planCompanions: eligible region A gives its water level; B gives it plus its grid (water level first); C gives nothing', () => {
  const doc = waterLevelCatalog();
  assert.deepEqual(ids(planCompanions(manifestOf(cur('A')), doc, [])), ['cur-wl:A']);
  const b = planCompanions(manifestOf(cur('B')), doc, []);
  assert.deepEqual(ids(b), ['cur-wl:B', 'sep-grids:B_native_to_lat.grb2']);
  assert.deepEqual(
    b.map((i) => i.origin),
    ['companion', 'dependency'],
  );
  assert.deepEqual(b[0].forInstallIds, ['cur-grib:B:forecast']);
  assert.deepEqual(b[1].forInstallIds, ['cur-wl:B:forecast']);
  assert.deepEqual(planCompanions(manifestOf(cur('C')), doc, []), []);
  assert.deepEqual(planCompanions(manifestOf(), doc, []), []);
});

test('planCompanions: the forecast and the nowcast of one region give ONE water-level file', () => {
  const plan = planCompanions(manifestOf(cur('A'), cur('A', 'nowcast')), waterLevelCatalog(), []);
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0].forInstallIds, ['cur-grib:A:forecast', 'cur-grib:A:nowcast']);
  assert.deepEqual(plan[0].selector, { region_id: 'A', type: 'forecast', variant: undefined });
});

test('planCompanions: installed files, declined ids and a grid that is already there are not planned again', () => {
  const doc = waterLevelCatalog();
  assert.deepEqual(planCompanions(manifestOf(cur('A'), wl('A')), doc, []), []);
  assert.deepEqual(planCompanions(manifestOf(cur('A')), doc, ['cur-wl:A:forecast']), []);
  // Grid already installed: only the water level is planned.
  assert.deepEqual(ids(planCompanions(manifestOf(cur('B'), grid()), doc, [])), ['cur-wl:B']);
  // Declined water level: its grid is not planned for it either.
  assert.deepEqual(planCompanions(manifestOf(cur('B')), doc, ['cur-wl:B:forecast']), []);
});

test('planCompanions: a manually installed water level without its grid pulls the grid, whatever its origin; the switch is not involved', () => {
  const doc = waterLevelCatalog();
  const plan = planCompanions(manifestOf(wl('B')), doc, []);
  assert.deepEqual(ids(plan), ['sep-grids:B_native_to_lat.grb2']);
  assert.equal(plan[0].origin, 'dependency');
  assert.deepEqual(planCompanions(manifestOf(wl('B'), grid()), doc, []), []);
  assert.deepEqual(planCompanions(manifestOf(wl('A')), doc, []), [], 'a directly eligible file needs no grid');
  // The catalog lost the file: nothing to plan.
  assert.deepEqual(planCompanions(manifestOf(wl('Q')), doc, []), []);
});

test('planCompanions only looks at grib2 currents installs with a region and the catalog links', () => {
  const doc = waterLevelCatalog();
  const other = cur('A', 'forecast', { catalogSourceId: 'someone-else', id: 'someone-else:A:forecast' });
  assert.deepEqual(planCompanions(manifestOf(other), doc, []), []);
  const utcef: ManifestInstall = { ...cur('A'), type: 'utcef', id: 'u' };
  assert.deepEqual(planCompanions(manifestOf(utcef), doc, []), []);
  const noRegion: ManifestInstall = { ...cur('A'), regionId: undefined };
  assert.deepEqual(planCompanions(manifestOf(noRegion), doc, []), []);
});

// ── planCascade ──

test('planCascade: the last currents install of a region takes its companion, never a user install', () => {
  const doc = waterLevelCatalog();
  const m = manifestOf(cur('A'), wl('A', { origin: 'companion' }));
  assert.deepEqual(planCascade(m, 'cur-grib:A:forecast', doc), { remove: ['cur-wl:A:forecast'], decline: [] });
  const user = manifestOf(cur('A'), wl('A'));
  assert.deepEqual(planCascade(user, 'cur-grib:A:forecast', doc), { remove: [], decline: [] });
});

test("planCascade: deleting A's nowcast while its forecast stays keeps the companion", () => {
  const doc = waterLevelCatalog();
  const m = manifestOf(cur('A'), cur('A', 'nowcast'), wl('A', { origin: 'companion' }));
  assert.deepEqual(planCascade(m, 'cur-grib:A:nowcast', doc), { remove: [], decline: [] });
  assert.deepEqual(planCascade(m, 'cur-grib:A:forecast', doc), { remove: [], decline: [] });
});

test("planCascade: another region's currents install does not take a companion", () => {
  const doc = waterLevelCatalog();
  const m = manifestOf(cur('A'), cur('B'), wl('B', { origin: 'companion' }));
  assert.deepEqual(planCascade(m, 'cur-grib:A:forecast', doc), { remove: [], decline: [] });
});

test('planCascade: without the catalog link the companion is kept, never guessed', () => {
  const m = manifestOf(cur('A'), wl('A', { origin: 'companion' }));
  assert.deepEqual(planCascade(m, 'cur-grib:A:forecast', null), { remove: [], decline: [] });
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  raw.sources[1].files = raw.sources[1].files.filter((f: any) => f.region_id !== 'A'); // the link is gone
  const doc = validateCatalogDocument(raw).document;
  assert.deepEqual(planCascade(m, 'cur-grib:A:forecast', doc), { remove: [], decline: [] });
});

test('planCascade: a grid goes with the last water-level install that lists it, not before', () => {
  const doc = waterLevelCatalog();
  const g = grid({ origin: 'dependency' });
  // Two water-level installs share the grid (a second one is by hand and lists it too).
  const two = manifestOf(
    cur('B'),
    wl('B', { origin: 'companion', datumDeps: [GRID_B] }),
    wl('B2', { id: 'cur-wl:B2:forecast', datumDeps: [GRID_B] }),
    g,
  );
  assert.deepEqual(planCascade(two, 'cur-grib:B:forecast', doc), { remove: ['cur-wl:B:forecast'], decline: [] });
  const one = manifestOf(cur('B'), wl('B', { origin: 'companion', datumDeps: [GRID_B] }), g);
  assert.deepEqual(planCascade(one, 'cur-grib:B:forecast', doc), { remove: ['cur-wl:B:forecast', GRID_B], decline: [] });
  // Deleting the user's own water-level install frees the grid too.
  const mine = manifestOf(wl('B', { datumDeps: [GRID_B] }), g);
  assert.deepEqual(planCascade(mine, 'cur-wl:B:forecast', doc), { remove: [GRID_B], decline: [] });
  // A grid the user installed (no origin) stays.
  assert.deepEqual(planCascade(manifestOf(wl('B', { datumDeps: [GRID_B] }), grid()), 'cur-wl:B:forecast', doc), {
    remove: [],
    decline: [],
  });
});

test('planCascade: deleting a companion by hand declines it; a user install is declined too while its currents region is installed; an unknown id plans nothing', () => {
  const doc = waterLevelCatalog();
  assert.deepEqual(planCascade(manifestOf(cur('A'), wl('A', { origin: 'companion' })), 'cur-wl:A:forecast', doc), {
    remove: [],
    decline: ['cur-wl:A:forecast'],
  });
  assert.deepEqual(planCascade(manifestOf(cur('A'), wl('A')), 'cur-wl:A:forecast', doc), { remove: [], decline: ['cur-wl:A:forecast'] });
  // No currents region installed (or no catalog link known): nothing would bring it back, nothing to decline.
  assert.deepEqual(planCascade(manifestOf(wl('A')), 'cur-wl:A:forecast', doc), { remove: [], decline: [] });
  assert.deepEqual(planCascade(manifestOf(cur('A'), wl('A')), 'cur-wl:A:forecast', null), { remove: [], decline: [] });
  assert.deepEqual(planCascade(manifestOf(cur('A')), 'nope', doc), { remove: [], decline: [] });
});

// ── glue ──

function fakeEngine() {
  const started: Array<{ sourceId: string; selector?: FileSelector; origin?: string }> = [];
  const engine: DownloadEngine = {
    start: (sourceId, selector, options) => {
      started.push({ sourceId, selector, origin: options?.origin });
      return { id: `j${started.length}`, catalogSourceId: sourceId, state: 'queued', bytes: 0, totalBytes: null } as DownloadJob;
    },
    get: () => undefined,
    list: () => [],
    cancel: () => {},
    onUpdate: () => () => {},
    onAnyDone: () => () => {},
    hasInFlight: (sourceId, selector) => started.some((s) => s.sourceId === sourceId && selectorsOverlap(s.selector, selector)),
  };
  return { engine, started };
}

function harness(...installs: ManifestInstall[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-wl-companions-'));
  const manifestPath = path.join(root, 'install-manifest.json');
  writeManifestAtomic(manifestPath, manifestOf(...installs));
  for (const i of installs)
    for (const f of i.files) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), 'x');
    }
  const { engine, started } = fakeEngine();
  return {
    root,
    manifestPath,
    started,
    deps: { catalog: fakeCatalog(waterLevelCatalog()), downloads: engine, manifestPath, dataDir: root },
  };
}

const done = (sourceId: string, resultInstallId: string): DownloadJob => ({
  id: 'j',
  catalogSourceId: sourceId,
  state: 'done',
  bytes: 1,
  totalBytes: 1,
  resultInstallId,
});

test('switch off: a finished currents download queues nothing and reads nothing but the switch', async () => {
  const { deps, started } = harness(cur('A'));
  let manifestReads = 0;
  const reading = {
    ...deps,
    get manifestPath() {
      manifestReads++;
      return deps.manifestPath;
    },
  };
  await onDownloadDone(
    reading,
    done('cur-grib', 'cur-grib:A:forecast'),
    () => ({ includeWaterLevel: false, declined: [] }),
    () => {},
  );
  assert.deepEqual(started, []);
  assert.equal(manifestReads, 0, 'no waterlevel/ folder: the manifest is not read');
});

test('switch on: a finished currents download starts its water level; B also starts its grid, after it; C starts nothing', async () => {
  const settings = () => ({ includeWaterLevel: true, declined: [] as string[] });
  const a = harness(cur('A'));
  await onDownloadDone(a.deps, done('cur-grib', 'cur-grib:A:forecast'), settings, () => {});
  assert.deepEqual(a.started, [
    { sourceId: 'cur-wl', selector: { region_id: 'A', type: 'forecast', variant: undefined }, origin: 'companion' },
  ]);

  const b = harness(cur('B'));
  await onDownloadDone(b.deps, done('cur-grib', 'cur-grib:B:forecast'), settings, () => {});
  assert.deepEqual(
    b.started.map((s) => [s.sourceId, s.origin]),
    [
      ['cur-wl', 'companion'],
      ['sep-grids', 'dependency'],
    ],
  );
  assert.deepEqual(b.started[1].selector, { filename: 'B_native_to_lat.grb2' });

  const c = harness(cur('C'));
  await onDownloadDone(c.deps, done('cur-grib', 'cur-grib:C:forecast'), settings, () => {});
  assert.deepEqual(c.started, []);
});

test('switch on: nothing is queued twice while a job is in flight, and a second finished currents job adds nothing', async () => {
  const settings = () => ({ includeWaterLevel: true, declined: [] as string[] });
  const h = harness(cur('A'), cur('A', 'nowcast'));
  await onDownloadDone(h.deps, done('cur-grib', 'cur-grib:A:forecast'), settings, () => {});
  await onDownloadDone(h.deps, done('cur-grib', 'cur-grib:A:nowcast'), settings, () => {});
  assert.equal(h.started.length, 1);
});

test('only a deliberate install (origin user) of a region clears its declined companion ids; a refresh never does', async () => {
  const declinedList = ['cur-wl:A:forecast', 'cur-wl:B:forecast'];
  const settings = () => ({ includeWaterLevel: true, declined: declinedList });

  const refresh = harness(cur('A'), cur('B'));
  const cleared0: string[] = [];
  await onDownloadDone(refresh.deps, done('cur-grib', 'cur-grib:A:forecast'), settings, (id) => cleared0.push(id));
  assert.deepEqual(cleared0, [], 'an auto-download refresh keeps the user declined');
  assert.deepEqual(refresh.started, [], 'and plans nothing for the declined companions');

  const h = harness(cur('A'), cur('B'));
  const cleared: string[] = [];
  await onDownloadDone(h.deps, { ...done('cur-grib', 'cur-grib:A:forecast'), origin: 'user' }, settings, (id) => cleared.push(id));
  assert.deepEqual(cleared, ['cur-wl:A:forecast'], 'only the region that was just installed');
  assert.deepEqual(ids(h.started.map((s) => ({ sourceId: s.sourceId, selector: s.selector! }))), ['cur-wl:A']);
});

test('a failed job and jobs of other types do nothing', async () => {
  const settings = () => ({ includeWaterLevel: true, declined: [] as string[] });
  const h = harness(cur('A'));
  await onDownloadDone(h.deps, { ...done('cur-grib', 'x'), state: 'error' }, settings, () => {});
  await onDownloadDone(h.deps, done('unknown-source', 'x'), settings, () => {});
  assert.deepEqual(h.started, []);
});

test('a finished water-level job records datumDeps when the grid was already installed (no job) and starts the grid when it is missing, with the switch off', async () => {
  const off = () => ({ includeWaterLevel: false, declined: [] as string[] });
  const have = harness(wl('B'), grid());
  await onDownloadDone(have.deps, done('cur-wl', 'cur-wl:B:forecast'), off, () => {});
  assert.deepEqual(have.started, []);
  assert.deepEqual(readManifest(have.manifestPath).installs.find((i) => i.id === 'cur-wl:B:forecast')!.datumDeps, [GRID_B]);

  const missing = harness(wl('B'));
  await onDownloadDone(missing.deps, done('cur-wl', 'cur-wl:B:forecast'), off, () => {});
  assert.deepEqual(missing.started, [{ sourceId: 'sep-grids', selector: { filename: 'B_native_to_lat.grb2' }, origin: 'dependency' }]);
  assert.deepEqual(readManifest(missing.manifestPath).installs[0].datumDeps, [GRID_B]);

  // A directly eligible file has no grid and no datumDeps.
  const direct = harness(wl('A'));
  await onDownloadDone(direct.deps, done('cur-wl', 'cur-wl:A:forecast'), off, () => {});
  assert.deepEqual(direct.started, []);
  assert.equal(readManifest(direct.manifestPath).installs[0].datumDeps, undefined);
});

test('startPlannedCompanions (the one-off catch-up) starts only companions and respects declined', async () => {
  const h = harness(cur('A'), cur('B'));
  const started = await startPlannedCompanions(h.deps, ['cur-wl:A:forecast']);
  assert.deepEqual(started, ['cur-wl:B:forecast', GRID_B]);
  assert.deepEqual(await startPlannedCompanions(h.deps, ['cur-wl:A:forecast']), [], 'in flight: no duplicates');
});

test('a finished grid is added to datumDeps of every installed water level that resolves to it (so the next delete does not prune it)', async () => {
  const h = harness(wl('B', { origin: 'companion' }), wl('A'), grid({ origin: 'dependency' }));
  await onDownloadDone(
    h.deps,
    done('sep-grids', GRID_B),
    () => ({ includeWaterLevel: false, declined: [] }),
    () => {},
  );
  const installs = readManifest(h.manifestPath).installs;
  assert.deepEqual(installs.find((i) => i.id === 'cur-wl:B:forecast')!.datumDeps, [GRID_B]);
  assert.equal(installs.find((i) => i.id === 'cur-wl:A:forecast')!.datumDeps, undefined, 'A does not use it');
  // The grid is now referenced: an unrelated delete keeps it.
  const m = readManifest(h.manifestPath);
  assert.deepEqual(planCascade(m, 'cur-wl:A:forecast', waterLevelCatalog()), { remove: [], decline: [] });
  // Idempotent.
  await onDownloadDone(
    h.deps,
    done('sep-grids', GRID_B),
    () => ({ includeWaterLevel: false, declined: [] }),
    () => {},
  );
  assert.deepEqual(readManifest(h.manifestPath).installs.find((i) => i.id === 'cur-wl:B:forecast')!.datumDeps, [GRID_B]);
});

test('the follow-up starts honour the 90% disk threshold (one-off catch-up and onDownloadDone), and the switch-off path scans nothing', async () => {
  const originalStatfs = (fs.promises as any).statfs;
  let scans = 0;
  try {
    (fs.promises as any).statfs = async () => {
      scans++;
      return { bsize: 1, blocks: 1000, bfree: 50 }; // 95% used
    };
    const h = harness(cur('A'), cur('B'));
    assert.deepEqual(await startPlannedCompanions(h.deps, []), [], 'catch-up: nothing fits');
    await onDownloadDone(
      h.deps,
      done('cur-grib', 'cur-grib:A:forecast'),
      () => ({ includeWaterLevel: true, declined: [] }),
      () => {},
    );
    assert.deepEqual(h.started, []);
    // A manual water level's grid is held back the same way.
    const m = harness(wl('B'));
    await onDownloadDone(
      m.deps,
      done('cur-wl', 'cur-wl:B:forecast'),
      () => ({ includeWaterLevel: false, declined: [] }),
      () => {},
    );
    assert.deepEqual(m.started, []);

    scans = 0;
    await onDownloadDone(
      h.deps,
      done('cur-grib', 'cur-grib:A:forecast'),
      () => ({ includeWaterLevel: false, declined: [] }),
      () => {},
    );
    assert.equal(scans, 0, 'switch off: no storage scan');
    (fs.promises as any).statfs = async () => ({ bsize: 1, blocks: 1000, bfree: 900 });
    assert.deepEqual(await startPlannedCompanions(harness(cur('A')).deps, []), ['cur-wl:A:forecast'], 'roomy disk: started');
  } finally {
    (fs.promises as any).statfs = originalStatfs;
  }
});

test('installStillNeeded: a companion needs a currents install of its region (kept when the catalog has no link); a grid needs a water level that uses it', () => {
  const doc = waterLevelCatalog();
  const comp = wl('B', { origin: 'companion' });
  assert.equal(installStillNeeded(manifestOf(cur('B')), doc, comp), true);
  assert.equal(installStillNeeded(manifestOf(cur('A')), doc, comp), false);
  assert.equal(installStillNeeded(manifestOf(), null, comp), true, 'no catalog: never guess');
  const g = grid({ origin: 'dependency' });
  assert.equal(installStillNeeded(manifestOf(), doc, g), false);
  assert.equal(installStillNeeded(manifestOf(wl('B', { datumDeps: [GRID_B] })), doc, g), true);
  assert.equal(installStillNeeded(manifestOf(wl('B')), doc, g), true, 'resolves through the catalog');
  assert.equal(installStillNeeded(manifestOf(wl('A')), doc, g), false);
  assert.equal(installStillNeeded(manifestOf(), doc, { ...comp, origin: undefined }), true, 'user installs are always kept');
});

test("planCascade: a grid that another water level resolves to through TODAY's catalog is kept although only the deleted one lists it", () => {
  const doc = waterLevelCatalog();
  // W1 (region B) lists nothing but resolves to the grid in the catalog; X lists the grid and is deleted.
  const m = manifestOf(wl('B'), wl('A', { datumDeps: [GRID_B] }), grid({ origin: 'dependency' }));
  assert.deepEqual(planCascade(m, 'cur-wl:A:forecast', doc), { remove: [], decline: [] });
  // Without the catalog (no resolution possible) only the recorded list counts.
  assert.deepEqual(planCascade(m, 'cur-wl:A:forecast', null), { remove: [GRID_B], decline: [] });
});

test('planMissingGrids plans only the grids of existing water-level installs, whatever their origin', () => {
  const doc = waterLevelCatalog();
  assert.deepEqual(planMissingGrids(manifestOf(cur('B')), doc), [], 'a currents install alone plans nothing');
  assert.deepEqual(planMissingGrids(manifestOf(wl('B'), grid()), doc), []);
  assert.deepEqual(planMissingGrids(manifestOf(wl('B')), doc), [
    { sourceId: 'sep-grids', selector: { filename: 'B_native_to_lat.grb2' }, origin: 'dependency', forInstallIds: ['cur-wl:B:forecast'] },
  ]);
});

test('a plan that went stale while the disk was scanned does not restart a companion that was deleted/declined or is installed now', async () => {
  const racing = (mutate: (manifestPath: string) => void, declined: () => string[] = () => []) => {
    const h = harness(cur('A'));
    const diskBudget = {
      reserve: () => {},
      open: async () => {
        mutate(h.manifestPath);
        return { fits: () => true, hold: () => {} };
      },
    };
    return { h, deps: { ...h.deps, diskBudget, autoDownload: { waterLevel: () => ({ declined: declined() }) } } };
  };
  const declinedNow = racing(
    () => {},
    () => ['cur-wl:A:forecast'],
  );
  assert.deepEqual(await startPlannedCompanions(declinedNow.deps, []), []);
  assert.deepEqual(declinedNow.h.started, []);

  const installedNow = racing((manifestPath) => writeManifestAtomic(manifestPath, manifestOf(cur('A'), wl('A', { origin: 'companion' }))));
  assert.deepEqual(await startPlannedCompanions(installedNow.deps, []), []);
  assert.deepEqual(installedNow.h.started, []);

  const untouched = racing(() => {});
  assert.deepEqual(await startPlannedCompanions(untouched.deps, []), ['cur-wl:A:forecast']);
});

const settingsOf = (includeWaterLevel: boolean, declined: string[]) => () => ({ includeWaterLevel, declined });

test('a deliberate currents install clears its companion decline even with the switch off, and reads nothing when nothing is declined', async () => {
  const off = harness(cur('A'));
  const cleared: string[] = [];
  await onDownloadDone(
    off.deps,
    { ...done('cur-grib', 'cur-grib:A:forecast'), origin: 'user' },
    settingsOf(false, ['cur-wl:A:forecast', 'cur-wl:B:forecast']),
    (id) => cleared.push(id),
  );
  assert.deepEqual(cleared, ['cur-wl:A:forecast'], 'only the region just installed');
  assert.deepEqual(off.started, [], 'switch off: nothing is started for it');
  // A refresh does not bring it back.
  const again: string[] = [];
  await onDownloadDone(
    off.deps,
    { ...done('cur-grib', 'cur-grib:A:forecast'), origin: 'user', refresh: true },
    settingsOf(false, ['cur-wl:A:forecast']),
    (id) => again.push(id),
  );
  assert.deepEqual(again, []);
});

test('a deliberate water-level job clears its own decline only once it succeeded', async () => {
  const h = harness(wl('A'));
  const cleared: string[] = [];
  const job = { ...done('cur-wl', 'cur-wl:A:forecast'), origin: 'user' as const };
  await onDownloadDone(h.deps, { ...job, state: 'error' }, settingsOf(false, ['cur-wl:A:forecast']), (id) => cleared.push(id));
  assert.equal(cleared.length, 0, 'a failed job keeps the decline');
  await onDownloadDone(h.deps, job, settingsOf(false, ['cur-wl:A:forecast']), (id) => cleared.push(id));
  assert.deepEqual(cleared, ['cur-wl:A:forecast']);
  const refreshCleared: string[] = [];
  await onDownloadDone(h.deps, { ...job, refresh: true }, settingsOf(false, ['cur-wl:A:forecast']), (id) => refreshCleared.push(id));
  assert.deepEqual(refreshCleared, []);
});

test('any finished job repairs a missing grid (or one whose file is gone) of an existing water level, with the switch off; nothing without a water level', async () => {
  const missing = harness(wl('B'), cur('A'));
  await onDownloadDone(missing.deps, done('cur-grib', 'cur-grib:A:forecast'), settingsOf(false, []), () => {});
  assert.deepEqual(missing.started, [{ sourceId: 'sep-grids', selector: { filename: 'B_native_to_lat.grb2' }, origin: 'dependency' }]);

  const gone = harness(wl('B'), grid());
  fs.rmSync(path.join(gone.root, grid().files[0]));
  await onDownloadDone(gone.deps, done('unknown-source', 'x'), settingsOf(false, []), () => {});
  assert.equal(gone.started.length, 0, 'unknown source: nothing');
  await onDownloadDone(gone.deps, done('cur-grib', 'cur-grib:A:forecast'), settingsOf(false, []), () => {});
  assert.deepEqual(gone.started, [{ sourceId: 'sep-grids', selector: { filename: 'B_native_to_lat.grb2' }, origin: 'dependency' }]);

  const none = harness(cur('A'));
  await onDownloadDone(none.deps, done('cur-grib', 'cur-grib:A:forecast'), settingsOf(false, []), () => {});
  assert.deepEqual(none.started, []);

  // A finished refresh of the water level itself starts the grid the same way (the Repair button).
  const repair = harness(wl('B', { datumDeps: [GRID_B] }));
  await onDownloadDone(repair.deps, { ...done('cur-wl', 'cur-wl:B:forecast'), refresh: true }, settingsOf(false, []), () => {});
  assert.deepEqual(repair.started, [{ sourceId: 'sep-grids', selector: { filename: 'B_native_to_lat.grb2' }, origin: 'dependency' }]);
});

test('a finished grid makes datumDeps exactly what the catalog resolves to: a renamed grid replaces the old id', async () => {
  const h = harness(wl('B', { datumDeps: ['sep-grids:old_name.grb2'] }), grid());
  await onDownloadDone(h.deps, done('sep-grids', GRID_B), settingsOf(false, []), () => {});
  assert.deepEqual(readManifest(h.manifestPath).installs.find((i) => i.id === 'cur-wl:B:forecast')!.datumDeps, [GRID_B]);
});

test('a hand-installed water level is declined on delete from its recorded link even without a catalog', () => {
  const linked = wl('A', { currentsLink: { sourceId: 'cur-grib', regionId: 'A' } });
  assert.deepEqual(planCascade(manifestOf(cur('A'), linked), 'cur-wl:A:forecast', null), { remove: [], decline: ['cur-wl:A:forecast'] });
  assert.deepEqual(planCascade(manifestOf(linked), 'cur-wl:A:forecast', null), { remove: [], decline: [] }, 'its region is not installed');
});

test('reconcileDatumDeps points an installed water level at the grid the catalog resolves to when that grid is installed', () => {
  const doc = waterLevelCatalog();
  const stale = harness(wl('B', { datumDeps: ['sep-grids:old.grb2'] }), grid());
  reconcileDatumDeps(stale.deps, doc);
  assert.deepEqual(readManifest(stale.manifestPath).installs.find((i) => i.id === 'cur-wl:B:forecast')!.datumDeps, [GRID_B]);
  // The new grid is not installed yet: the recorded id stays.
  const waiting = harness(wl('B', { datumDeps: ['sep-grids:old.grb2'] }));
  reconcileDatumDeps(waiting.deps, doc);
  assert.deepEqual(readManifest(waiting.manifestPath).installs[0].datumDeps, ['sep-grids:old.grb2']);
  // Nothing is resolvable for a water level the catalog does not know: untouched.
  const unknown = harness(wl('B', { catalogSourceId: 'gone', id: 'gone:B:forecast', datumDeps: ['x'] }), grid());
  reconcileDatumDeps(unknown.deps, doc);
  assert.deepEqual(readManifest(unknown.manifestPath).installs[0].datumDeps, ['x']);
});

test('a grid the user opted out of (autoUpdate false) is not repaired, even with its file gone; an untracked or opted-in one is', async () => {
  const optedOut = harness(wl('B'), grid({ autoUpdate: false }));
  fs.rmSync(path.join(optedOut.root, grid().files[0]));
  await onDownloadDone(optedOut.deps, done('cur-grib', 'x'), settingsOf(false, []), () => {});
  await onDownloadDone(optedOut.deps, done('cur-grib', 'cur-grib:A:forecast'), settingsOf(false, []), () => {});
  assert.deepEqual(optedOut.started, []);
  const optedIn = harness(wl('B'), grid({ autoUpdate: true }));
  fs.rmSync(path.join(optedIn.root, grid().files[0]));
  await onDownloadDone(optedIn.deps, done('cur-grib', 'cur-grib:A:forecast'), settingsOf(false, []), () => {});
  assert.equal(optedIn.started.length, 1);
});

test('a stale plan does not start a companion whose currents parent is gone now, nor on a restarted engine', async () => {
  const racing = (mutate: (h: ReturnType<typeof harness>) => void) => {
    const h = harness(cur('A'));
    const deps = { ...h.deps, diskBudget: { reserve: () => {}, open: async () => (mutate(h), { fits: () => true, hold: () => {} }) } };
    return { h, deps };
  };
  const parentGone = racing((h) => writeManifestAtomic(h.manifestPath, manifestOf()));
  assert.deepEqual(await startPlannedCompanions(parentGone.deps, []), []);
  assert.deepEqual(parentGone.h.started, []);

  const restarted = harness(cur('A'));
  const second = fakeEngine();
  const deps: any = {
    ...restarted.deps,
    diskBudget: { reserve: () => {}, open: async () => ((deps.downloads = second.engine), { fits: () => true, hold: () => {} }) },
  };
  assert.deepEqual(await startPlannedCompanions(deps, []), []);
  assert.deepEqual(restarted.started, []);
  assert.deepEqual(second.started, [], 'the new engine receives nothing from the old plan');
});

test('the repair of a missing grid honours the disk threshold', async () => {
  const h = harness(wl('B'), cur('A'));
  const full = { ...h.deps, diskBudget: { reserve: () => {}, open: async () => ({ fits: () => false, hold: () => {} }) } };
  await onDownloadDone(full, done('cur-grib', 'cur-grib:A:forecast'), settingsOf(false, []), () => {});
  assert.deepEqual(h.started, []);
});

test('companionEligibility: a BSCD2000 gauge_offsets grid makes a model-level file eligible as S-100 datum 44 (signalk-tidal-currents#53)', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  Object.assign(raw.sources[2].files[0], { filename: 'B_native_to_bscd2000.grb2', to_datum: 'bscd2000', datum_method: 'gauge_offsets' });
  raw.sources[1].files[1].datum_conversions = [{ to_datum: 'bscd2000', source_id: 'sep-grids', region_id: 'B' }];
  const { document: doc, warnings } = validateCatalogDocument(raw);
  assert.ok(!warnings.some((w) => /"B"|bscd2000|gauge_offsets/.test(w)), warnings.join('\n'));
  const source = doc.sources.find((s) => s.id === 'cur-wl')!;
  assert.deepEqual(companionEligibility(source, source.files.find((f: any) => f.region_id === 'B') as any, doc), {
    eligible: true,
    datum: 'model_native',
    method: 'raw',
    s100VerticalDatum: 44,
    via: { toDatum: 'bscd2000', gridSourceId: 'sep-grids', gridFilename: 'B_native_to_bscd2000.grb2' },
  });
});

test('an LWD water level is planned with its currents, new or already installed, and never through a grid (signalk-tidal-currents#60)', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const a = raw.sources[1].files[0];
  a.vertical_datum = 'lwd';
  a.datum_method = 'provider_field';
  a.datum_validated = true;
  a.url_template = a.url_template.replace('A_wl_lat.grb2', 'A_wl_lwd.grb2');
  const doc = validateCatalogDocument(raw).document;
  const source = doc.sources.find((s) => s.id === 'cur-wl')!;
  const file = source.files.find((f: any) => f.region_id === 'A') as any;
  assert.deepEqual(companionEligibility(source, file, doc), {
    eligible: true,
    datum: 'lwd',
    method: 'provider_field',
    s100VerticalDatum: 24,
  });
  assert.deepEqual(ids(planCompanions(manifestOf(cur('A')), doc, [])), ['cur-wl:A']);
  assert.deepEqual(planCompanions(manifestOf(cur('A'), wl('A')), doc, []), []);
  assert.deepEqual(planCompanions(manifestOf(cur('A')), doc, ['cur-wl:A:forecast']), []);
});
