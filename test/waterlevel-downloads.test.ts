// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** Download engine behaviour for the 1.1.0 water-level sources (local node:http server, synthetic catalog). */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { computeInstallStatus } from '../dist/datasetStatus.js';
import { cancelAllJobs, createDownloadEngine, selectorsOverlap, separationDirName, DownloadEngine } from '../dist/downloads.js';
import { installStillNeeded } from '../dist/waterLevelCompanions.js';
import { ManifestInstall, readManifest, upsertInstall, writeManifestAtomic } from '../dist/manifest.js';
import { listDataFilesRecursive } from '../dist/utcef.js';
import { fakeCatalog, waterLevelCatalogAt } from './waterlevel-fixture.js';
import * as crypto from 'node:crypto';

async function withServer(fn: (baseUrl: string, hits: string[]) => Promise<void>, body = Buffer.from('grib-bytes')): Promise<void> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    res.writeHead(200);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  try {
    await fn(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`, hits);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function finish(engine: DownloadEngine, id: string) {
  const start = Date.now();
  for (;;) {
    const j = engine.get(id)!;
    if (j.state === 'done' || j.state === 'error') return j;
    if (Date.now() - start > 5000) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function setup(baseUrl: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-wl-downloads-'));
  const manifestPath = path.join(root, 'install-manifest.json');
  const doc = waterLevelCatalogAt(baseUrl);
  const engine = createDownloadEngine({
    dataDir: root,
    manifestPath,
    catalog: fakeCatalog(doc),
    catalogUrl: `${baseUrl}/tide-current-index.json`,
    keepInstall: (install, manifest) => installStillNeeded(manifest, doc, install),
  });
  return { root, manifestPath, doc, engine };
}

test('a grib2-waterlevel template lands under waterlevel/<region>/, never under grib/, and the currents loader would not see it', async () => {
  await withServer(async (baseUrl) => {
    const { root, manifestPath, engine } = setup(baseUrl);
    const job = engine.start('cur-wl', { region_id: 'A' });
    const done = await finish(engine, job.id);
    assert.equal(done.state, 'done', done.error);
    const [install] = readManifest(manifestPath).installs;
    assert.equal(install.id, 'cur-wl:A:forecast');
    assert.equal(install.type, 'grib2-waterlevel');
    assert.equal(install.regionId, 'A');
    assert.equal(install.origin, undefined, 'no origin option means the user owns it');
    assert.ok(install.files.length > 0 && install.files.every((f) => f.startsWith('waterlevel/A/')), install.files.join());
    for (const f of install.files) assert.ok(fs.existsSync(path.join(root, f)));
    assert.deepEqual(listDataFilesRecursive(root, /\.grb2$/, 4, ['waterlevel']), []);
  });
});

test('water-level downloads carry the R1 datum tag in the file name and record verticalDatum/datumMethod in the manifest', async () => {
  await withServer(async (baseUrl) => {
    const { manifestPath, engine } = setup(baseUrl);
    for (const [region, tag, datum, method] of [
      ['A', 'lat', 'lat', 'official_grid'],
      ['B', 'native', 'model_native', 'raw'],
    ]) {
      const done = await finish(engine, engine.start('cur-wl', { region_id: region }).id);
      assert.equal(done.state, 'done', done.error);
      const install = readManifest(manifestPath).installs.find((i) => i.regionId === region && i.type === 'grib2-waterlevel')!;
      assert.ok(install.files.length > 0);
      for (const f of install.files)
        assert.match(path.basename(f), new RegExp(`^cur-wl_${region}_forecast_wl_${tag}_\\d{10}_f\\d{3}\\.grb2$`), f);
      assert.equal(install.verticalDatum, datum);
      assert.equal(install.datumMethod, method);
    }
  });
});

test('currents downloads keep their file names (no datum tag)', async () => {
  await withServer(async (baseUrl) => {
    const { manifestPath, engine } = setup(baseUrl);
    const done = await finish(engine, engine.start('cur-grib', { region_id: 'A', type: 'forecast' }).id);
    assert.equal(done.state, 'done', done.error);
    const install = readManifest(manifestPath).installs[0];
    for (const f of install.files) assert.match(path.basename(f), /^cur-grib_A_forecast_\d{10}_f\d{3}\.grb2$/, f);
    assert.equal(install.verticalDatum, undefined);
    assert.equal(install.fromDatum, undefined);
  });
});

test('a datum-separation grid installs per file as <sourceId>:<filename> under waterlevel/datum/, with its filename recorded', async () => {
  const body = Buffer.from('grid');
  await withServer(async (baseUrl, hits) => {
    const { root, manifestPath, doc, engine } = setup(baseUrl);
    // The fixture's hashes are placeholders: give the served body's real one to file B.
    const sep = doc.sources.find((s) => s.id === 'sep-grids')!;
    (sep.files[0] as any).sha256 = crypto.createHash('sha256').update(body).digest('hex');
    seedWaterLevelB(manifestPath);
    const job = engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { origin: 'dependency' });
    const done = await finish(engine, job.id);
    assert.equal(done.state, 'done', done.error);
    assert.deepEqual(hits, ['/sep/B_native_to_lat.grb2'], 'only the selected grid is fetched');
    const install = readManifest(manifestPath).installs.find((i) => i.type === 'grib2-datum-separation')!;
    assert.equal(install.id, 'sep-grids:B_native_to_lat.grb2');
    assert.equal(install.filename, 'B_native_to_lat.grb2');
    assert.equal(install.origin, 'dependency');
    assert.deepEqual(
      [install.regionId, install.fromDatum, install.toDatum, install.datumMethod],
      ['B', 'model_native', 'lat', 'official_grid'],
    );
    assert.deepEqual(install.files, [`waterlevel/datum/${separationDirName('sep-grids')}/B_native_to_lat.grb2`]);
    assert.equal(install.sha256, (sep.files[0] as any).sha256);
    assert.ok(fs.existsSync(path.join(root, install.files[0])));
    assert.equal(done.resultInstallId, install.id);
  }, body);
});

test('a separation source needs a filename selector, and refuses a path that leaves the folder', async () => {
  await withServer(async (baseUrl) => {
    const { engine } = setup(baseUrl);
    assert.throws(() => engine.start('sep-grids'), /filename selector is required/);
    assert.throws(() => engine.start('sep-grids', { filename: 'nope.grb2' }), /no file named/);
    assert.throws(() => engine.start('sep-grids', { filename: '../x.grb2' }), /invalid filename|no file named/);
  });
});

test('sha256 status of a per-file install is matched by its own filename, not the first static file', () => {
  const baseUrl = 'http://x.invalid';
  const doc = waterLevelCatalogAt(baseUrl);
  const sep = doc.sources.find((s) => s.id === 'sep-grids')!;
  const [b, z] = sep.files as any[];
  const mk = (filename: string, sha256: string) => ({
    id: `sep-grids:${filename}`,
    catalogSourceId: 'sep-grids',
    type: 'grib2-datum-separation' as const,
    files: [`waterlevel/datum/${filename}`],
    sha256,
    size_bytes: 1,
    downloaded_at: '2026-01-01T00:00:00Z',
    filename,
  });
  // Z is up to date although it is NOT the first file; B differs.
  assert.equal(computeInstallStatus(mk(z.filename, z.sha256), sep, true).status, 'active');
  assert.equal(computeInstallStatus(mk(b.filename, 'f'.repeat(64)), sep, true).status, 'update-available');
  // The old behaviour (no filename) compared the first static file: unchanged for installs without one.
  const legacy = { ...mk(z.filename, z.sha256), filename: undefined };
  assert.equal(computeInstallStatus(legacy, sep, true).status, 'update-available');
});

test('a re-download keeps autoUpdate, origin and datumDeps; a manual (user) download promotes the origin; an automatic one never demotes a user install', async () => {
  await withServer(async (baseUrl) => {
    const { manifestPath, engine } = setup(baseUrl);
    const seed = (extra: Record<string, unknown>) =>
      writeManifestAtomic(
        manifestPath,
        upsertInstall(
          { manifest_version: 1, installs: [] },
          {
            id: 'cur-wl:A:forecast',
            catalogSourceId: 'cur-wl',
            type: 'grib2-waterlevel',
            files: ['waterlevel/A/old.grb2'],
            size_bytes: 1,
            downloaded_at: '2026-01-01T00:00:00Z',
            regionId: 'A',
            fileType: 'forecast',
            ...extra,
          },
        ),
      );
    const run = async (origin?: 'user' | 'companion' | 'dependency') => {
      const j = origin === undefined ? engine.start('cur-wl', { region_id: 'A' }) : engine.start('cur-wl', { region_id: 'A' }, { origin });
      assert.equal((await finish(engine, j.id)).state, 'done');
      return readManifest(manifestPath).installs[0];
    };

    seed({ origin: 'companion', autoUpdate: false, datumDeps: ['sep-grids:B_native_to_lat.grb2'] });
    let i = await run(); // refresh
    assert.deepEqual([i.origin, i.autoUpdate, i.datumDeps], ['companion', false, ['sep-grids:B_native_to_lat.grb2']]);
    i = await run('companion');
    assert.equal(i.origin, 'companion');
    i = await run('user'); // manual download promotes
    assert.deepEqual([i.origin, i.autoUpdate, i.datumDeps], [undefined, false, ['sep-grids:B_native_to_lat.grb2']]);

    seed({}); // the user's own install
    i = await run('companion');
    assert.equal(i.origin, undefined, 'an automatic companion job never takes over a user install');
    i = await run('dependency');
    assert.equal(i.origin, undefined);
  });
});

test('a fresh install started with origin companion records it', async () => {
  await withServer(async (baseUrl) => {
    const { manifestPath, engine } = setup(baseUrl);
    seedCurrents(manifestPath, 'B');
    const j = engine.start('cur-wl', { region_id: 'B' }, { origin: 'companion' });
    assert.equal((await finish(engine, j.id)).state, 'done');
    assert.equal(readManifest(manifestPath).installs.find((i) => i.id === 'cur-wl:B:forecast')!.origin, 'companion');
  });
});

test('hasInFlight tells two grids of the same separation source apart by filename', async () => {
  await withServer(async (baseUrl) => {
    const { engine } = setup(baseUrl);
    engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' });
    assert.equal(engine.hasInFlight('sep-grids', { filename: 'B_native_to_lat.grb2' }), true);
    assert.equal(engine.hasInFlight('sep-grids', { filename: 'Z_native_to_lat.grb2' }), false);
    assert.equal(engine.hasInFlight('sep-grids'), true);
  });
  assert.equal(selectorsOverlap({ filename: 'a' }, { filename: 'b' }), false);
  assert.equal(selectorsOverlap({ filename: 'a' }, { region_id: 'x' }), true);
});

/** The fixture's grid hashes are placeholders; drop them so any served body verifies. */
const unhash = (doc: any) => doc.sources.find((x: any) => x.id === 'sep-grids').files.forEach((f: any) => delete f.sha256);

const seedWaterLevelB = (manifestPath: string) =>
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: 'cur-wl:B:forecast',
        catalogSourceId: 'cur-wl',
        type: 'grib2-waterlevel',
        files: ['waterlevel/B/f.grb2'],
        size_bytes: 1,
        downloaded_at: '2026-01-01T00:00:00Z',
        regionId: 'B',
        fileType: 'forecast',
        datumDeps: ['sep-grids:B_native_to_lat.grb2'],
      },
    ),
  );

const seedCurrents = (manifestPath: string, region: string) =>
  writeManifestAtomic(
    manifestPath,
    upsertInstall(
      { manifest_version: 1, installs: [] },
      {
        id: `cur-grib:${region}:forecast`,
        catalogSourceId: 'cur-grib',
        type: 'grib2',
        files: [`grib/${region}/f.grb2`],
        size_bytes: 1,
        downloaded_at: '2026-01-01T00:00:00Z',
        regionId: region,
        fileType: 'forecast',
      },
    ),
  );

test('a companion whose currents region was deleted while its job ran leaves no install and no files; with the region present it is kept', async () => {
  await withServer(async (baseUrl) => {
    const gone = setup(baseUrl); // no currents install of region A at completion
    const j = gone.engine.start('cur-wl', { region_id: 'A' }, { origin: 'companion' });
    assert.equal((await finish(gone.engine, j.id)).state, 'done');
    assert.deepEqual(readManifest(gone.manifestPath).installs, []);
    assert.deepEqual(listDataFilesRecursive(gone.root, /\.grb2$/), [], 'downloaded files removed');

    const kept = setup(baseUrl);
    seedCurrents(kept.manifestPath, 'A');
    const k = kept.engine.start('cur-wl', { region_id: 'A' }, { origin: 'companion' });
    assert.equal((await finish(kept.engine, k.id)).state, 'done');
    assert.deepEqual(
      readManifest(kept.manifestPath).installs.map((i) => i.id),
      ['cur-grib:A:forecast', 'cur-wl:A:forecast'],
    );
  });
});

test('a dependency grid that no water-level install uses at completion is discarded; one that lists it is kept', async () => {
  await withServer(async (baseUrl) => {
    const orphan = setup(baseUrl);
    unhash(orphan.doc);
    const j = orphan.engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { origin: 'dependency' });
    assert.equal((await finish(orphan.engine, j.id)).state, 'done');
    assert.deepEqual(readManifest(orphan.manifestPath).installs, []);
    assert.deepEqual(listDataFilesRecursive(orphan.root, /\.grb2$/), []);

    const used = setup(baseUrl);
    unhash(used.doc);
    writeManifestAtomic(
      used.manifestPath,
      upsertInstall(
        { manifest_version: 1, installs: [] },
        {
          id: 'cur-wl:B:forecast',
          catalogSourceId: 'cur-wl',
          type: 'grib2-waterlevel',
          files: ['waterlevel/B/f.grb2'],
          size_bytes: 1,
          downloaded_at: '2026-01-01T00:00:00Z',
          regionId: 'B',
          fileType: 'forecast',
          datumDeps: ['sep-grids:B_native_to_lat.grb2'],
        },
      ),
    );
    const k = used.engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { origin: 'dependency' });
    assert.equal((await finish(used.engine, k.id)).state, 'done');
    assert.ok(readManifest(used.manifestPath).installs.some((i) => i.id === 'sep-grids:B_native_to_lat.grb2' && i.origin === 'dependency'));
  });
});

test('a refresh job whose install was deleted meanwhile is discarded (files removed, manifest unchanged); an existing install is refreshed', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    const j = s.engine.start('cur-wl', { region_id: 'A' }, { refresh: true });
    const done = await finish(s.engine, j.id);
    assert.equal(done.state, 'done');
    assert.equal(done.resultInstallId, undefined);
    assert.deepEqual(readManifest(s.manifestPath).installs, []);
    assert.deepEqual(listDataFilesRecursive(s.root, /\.grb2$/), []);

    // Same for a static per-file grid.
    // The catalog carries the real checksum of what the server sends, so the job verifies and finishes 'done'.
    (s.doc.sources.find((x) => x.id === 'sep-grids')!.files[0] as any).sha256 = crypto
      .createHash('sha256')
      .update('grib-bytes')
      .digest('hex');
    const g = s.engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { refresh: true });
    const gridDone = await finish(s.engine, g.id);
    assert.equal(gridDone.state, 'done', gridDone.error);
    assert.equal(gridDone.resultInstallId, undefined);
    assert.deepEqual(readManifest(s.manifestPath).installs, []);
    assert.deepEqual(listDataFilesRecursive(s.root, /\.grb2$/), [], 'no grid file left behind');

    // With the install present, a refresh replaces it and keeps its origin.
    writeManifestAtomic(
      s.manifestPath,
      upsertInstall(
        { manifest_version: 1, installs: [] },
        {
          id: 'cur-wl:A:forecast',
          catalogSourceId: 'cur-wl',
          type: 'grib2-waterlevel',
          files: ['waterlevel/A/old.grb2'],
          size_bytes: 1,
          downloaded_at: '2026-01-01T00:00:00Z',
          regionId: 'A',
          fileType: 'forecast',
          origin: 'companion',
        },
      ),
    );
    const r = s.engine.start('cur-wl', { region_id: 'A' }, { refresh: true });
    assert.equal((await finish(s.engine, r.id)).state, 'done');
    const [i] = readManifest(s.manifestPath).installs;
    assert.equal(i.origin, 'companion');
    assert.ok(i.files[0] !== 'waterlevel/A/old.grb2');
  });
});

test('the job carries the requested origin; a refresh has none', async () => {
  await withServer(async (baseUrl) => {
    const { engine } = setup(baseUrl);
    assert.equal(engine.start('cur-wl', { region_id: 'C' }, { origin: 'user' }).origin, 'user');
    assert.equal(engine.start('cur-wl', { region_id: 'C' }, { refresh: true }).origin, undefined);
  });
});

test('a refresh of a datum grid keeps origin dependency and its datumDeps-listing water level is untouched', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    unhash(s.doc);
    const wlInstall: ManifestInstall = {
      id: 'cur-wl:B:forecast',
      catalogSourceId: 'cur-wl',
      type: 'grib2-waterlevel',
      files: ['waterlevel/B/f.grb2'],
      size_bytes: 1,
      downloaded_at: '2026-01-01T00:00:00Z',
      regionId: 'B',
      fileType: 'forecast',
      datumDeps: ['sep-grids:B_native_to_lat.grb2'],
    };
    const gridInstall: ManifestInstall = {
      id: 'sep-grids:B_native_to_lat.grb2',
      catalogSourceId: 'sep-grids',
      type: 'grib2-datum-separation',
      files: ['waterlevel/datum/B_native_to_lat.grb2'],
      size_bytes: 1,
      downloaded_at: '2026-01-01T00:00:00Z',
      filename: 'B_native_to_lat.grb2',
      origin: 'dependency',
    };
    writeManifestAtomic(s.manifestPath, { manifest_version: 1, installs: [wlInstall, gridInstall] });
    const j = s.engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { refresh: true });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    const installs = readManifest(s.manifestPath).installs;
    const i = installs.find((x) => x.id === gridInstall.id)!;
    assert.equal(i.origin, 'dependency');
    assert.equal(i.filename, 'B_native_to_lat.grb2');
    assert.deepEqual(
      installs.find((x) => x.id === wlInstall.id),
      wlInstall,
      'the water level is untouched',
    );
  });
});

test('a water-level region whose directory name is "datum" does not land in the grid directory', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    (s.doc.sources.find((x) => x.id === 'cur-wl')!.files[0] as any).region_id = 'datum';
    const j = s.engine.start('cur-wl', { region_id: 'datum' });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    const [i] = readManifest(s.manifestPath).installs;
    assert.ok(
      i.files.every((f) => f.startsWith('waterlevel/datum-region/')),
      i.files.join(),
    );
  });
});

test('a job records its source type when queued', async () => {
  await withServer(async (baseUrl) => {
    const { engine } = setup(baseUrl);
    assert.equal(engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { refresh: true }).sourceType, 'grib2-datum-separation');
  });
});

test('grids of two separation sources with the same filename do not share a file', async () => {
  await withServer(async (baseUrl) => {
    const { root, manifestPath, doc, engine } = setup(baseUrl);
    unhash(doc);
    const other = JSON.parse(JSON.stringify(doc.sources.find((x) => x.id === 'sep-grids')!));
    other.id = 'sep-other';
    delete other.files[0].sha256;
    doc.sources.push(other);
    for (const id of ['sep-grids', 'sep-other']) {
      const job = engine.start(id, { filename: 'B_native_to_lat.grb2' }, { origin: 'user' });
      assert.equal((await finish(engine, job.id)).state, 'done');
    }
    const files = readManifest(manifestPath)
      .installs.filter((i) => i.type === 'grib2-datum-separation')
      .flatMap((i) => i.files)
      .sort();
    assert.deepEqual(files, [
      `waterlevel/datum/${separationDirName('sep-grids')}/B_native_to_lat.grb2`,
      `waterlevel/datum/${separationDirName('sep-other')}/B_native_to_lat.grb2`,
    ]);
    for (const f of files) assert.ok(fs.existsSync(path.join(root, f)));
  });
});

test('a refresh of a grid recorded under the old flat layout moves it to the per-source folder and removes the old copy', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    unhash(s.doc);
    const old = 'waterlevel/datum/B_native_to_lat.grb2';
    fs.mkdirSync(path.dirname(path.join(s.root, old)), { recursive: true });
    fs.writeFileSync(path.join(s.root, old), 'old');
    writeManifestAtomic(s.manifestPath, {
      manifest_version: 1,
      installs: [
        {
          id: 'sep-grids:B_native_to_lat.grb2',
          catalogSourceId: 'sep-grids',
          type: 'grib2-datum-separation',
          files: [old],
          size_bytes: 3,
          downloaded_at: '2026-01-01T00:00:00Z',
          filename: 'B_native_to_lat.grb2',
          origin: 'dependency',
        },
      ],
    });
    const j = s.engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { refresh: true });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    const [i] = readManifest(s.manifestPath).installs;
    assert.deepEqual(i.files, [`waterlevel/datum/${separationDirName('sep-grids')}/B_native_to_lat.grb2`]);
    assert.ok(!fs.existsSync(path.join(s.root, old)));
  });
});

test('a refresh whose download fails its hash leaves the last good copy and the manifest untouched', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl); // fixture hash is a placeholder: the served bytes never match it
    const good = `waterlevel/datum/${separationDirName('sep-grids')}/B_native_to_lat.grb2`;
    fs.mkdirSync(path.dirname(path.join(s.root, good)), { recursive: true });
    fs.writeFileSync(path.join(s.root, good), 'GOOD');
    const install: ManifestInstall = {
      id: 'sep-grids:B_native_to_lat.grb2',
      catalogSourceId: 'sep-grids',
      type: 'grib2-datum-separation',
      files: [good],
      size_bytes: 4,
      downloaded_at: '2026-01-01T00:00:00Z',
      filename: 'B_native_to_lat.grb2',
      origin: 'dependency',
    };
    writeManifestAtomic(s.manifestPath, { manifest_version: 1, installs: [install] });
    const j = s.engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { refresh: true });
    const done = await finish(s.engine, j.id);
    assert.equal(done.state, 'error');
    assert.match(done.error ?? '', /sha256 mismatch/);
    assert.equal(fs.readFileSync(path.join(s.root, good), 'utf8'), 'GOOD');
    assert.ok(!fs.existsSync(`${path.join(s.root, good)}.part`));
    assert.deepEqual(readManifest(s.manifestPath).installs, [install]);
  });
});

test('a catalog id that would steer the write outside its folder is refused before any file is written', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    const src = s.doc.sources.find((x) => x.id === 'cur-wl')!;
    src.id = 'x/../../../../evil';
    const j = s.engine.start(src.id, { region_id: 'A' });
    const done = await finish(s.engine, j.id);
    assert.equal(done.state, 'error');
    assert.match(done.error ?? '', /outside waterlevel\//);
    assert.ok(!fs.existsSync(path.join(s.root, '..', 'evil')));
  });
});

test('a template whose hours expand to one URL downloads it once; different URLs stay separate', async () => {
  await withServer(async (baseUrl, hits) => {
    const s = setup(baseUrl);
    const j = s.engine.start('cur-wl', { region_id: 'A' });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    assert.equal(hits.length, 1, hits.join());
    assert.equal(readManifest(s.manifestPath).installs[0].files.length, 1);
  });
  await withServer(async (baseUrl, hits) => {
    const s = setup(baseUrl);
    const file = s.doc.sources.find((x) => x.id === 'cur-wl')!.files.find((f: any) => f.region_id === 'A') as any;
    file.url_template = file.url_template.replace('{HH}/', '{HH}/f{hour:03d}/');
    const j = s.engine.start('cur-wl', { region_id: 'A' });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    assert.equal(hits.length, file.forecast_hours.length);
    assert.equal(readManifest(s.manifestPath).installs[0].files.length, file.forecast_hours.length);
  });
});

test('the "datum" region directory remap ignores case', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    (s.doc.sources.find((x) => x.id === 'cur-wl')!.files[0] as any).region_id = 'Datum';
    const j = s.engine.start('cur-wl', { region_id: 'Datum' });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    const [i] = readManifest(s.manifestPath).installs;
    assert.ok(
      i.files.every((f) => f.startsWith('waterlevel/datum-region/')),
      i.files.join(),
    );
  });
});

test('separation folders of ids that sanitize alike stay apart', () => {
  assert.notEqual(separationDirName('a/b'), separationDirName('a-b'));
  assert.notEqual(separationDirName('a b'), separationDirName('a?b'));
  assert.equal(separationDirName('sep-grids'), separationDirName('sep-grids'));
  assert.match(separationDirName('../x'), /^[A-Za-z0-9._-]+$/);
});

test('a discarded refresh publishes nothing: a file already at the target stays untouched, and no .part is left', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    unhash(s.doc);
    const target = path.join(s.root, 'waterlevel/datum', separationDirName('sep-grids'), 'B_native_to_lat.grb2');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'HAND');
    // No install exists: a refresh of it is discarded.
    const j = s.engine.start('sep-grids', { filename: 'B_native_to_lat.grb2' }, { refresh: true });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    assert.equal(fs.readFileSync(target, 'utf8'), 'HAND');
    assert.ok(!fs.existsSync(`${target}.part`));
    assert.deepEqual(readManifest(s.manifestPath).installs, []);
  });
});

test('a symlinked folder inside the managed tree cannot carry a download out of it', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-outside-'));
    fs.mkdirSync(path.join(s.root, 'waterlevel'), { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(s.root, 'waterlevel', 'A'), 'dir');
    } catch {
      return; // no symlinks here
    }
    const j = s.engine.start('cur-wl', { region_id: 'A' });
    const done = await finish(s.engine, j.id);
    assert.equal(done.state, 'error');
    assert.match(done.error ?? '', /resolves outside/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});

test('cancelling a queued job leaves nothing behind and it never runs', async () => {
  await withServer(async (baseUrl, hits) => {
    const s = setup(baseUrl);
    const first = s.engine.start('cur-wl', { region_id: 'A' });
    const second = s.engine.start('cur-wl', { region_id: 'B' });
    s.engine.cancel(second.id);
    assert.equal((await finish(s.engine, first.id)).state, 'done');
    assert.equal(s.engine.get(second.id)!.error, 'cancelled');
    assert.ok(!hits.some((h) => h.includes('/B_')), hits.join());
    assert.deepEqual(
      readManifest(s.manifestPath).installs.map((i) => i.id),
      ['cur-wl:A:forecast'],
    );
  });
});

test('listDataFilesRecursive skips a top-level folder whatever its case', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-skip-'));
  fs.mkdirSync(path.join(root, 'WaterLevel'));
  fs.writeFileSync(path.join(root, 'WaterLevel', 'a.grb2'), 'x');
  fs.writeFileSync(path.join(root, 'b.grb2'), 'x');
  assert.deepEqual(listDataFilesRecursive(root, /\.grb2$/, 4, ['waterlevel']), ['b.grb2']);
});

test('a water-level install records the currents link the catalog gave it', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    const j = s.engine.start('cur-wl', { region_id: 'A' });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    assert.deepEqual(readManifest(s.manifestPath).installs[0].currentsLink, { sourceId: 'cur-grib', regionId: 'A' });
  });
});

test('refresh cleanup refuses to unlink a superseded file whose parent symlink points outside dataDir', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-outside-'));
    fs.writeFileSync(path.join(outside, 'victim.grb2'), 'keep');
    const linkDir = path.join(s.root, 'waterlevel', 'old-link');
    fs.mkdirSync(path.join(s.root, 'waterlevel'), { recursive: true });
    try {
      fs.symlinkSync(outside, linkDir, 'dir');
    } catch {
      return; // no symlinks here
    }
    writeManifestAtomic(s.manifestPath, {
      manifest_version: 1,
      installs: [
        {
          id: 'cur-wl:A:forecast',
          catalogSourceId: 'cur-wl',
          type: 'grib2-waterlevel',
          regionId: 'A',
          fileType: 'forecast',
          files: ['waterlevel/old-link/victim.grb2'],
          size_bytes: 4,
          downloaded_at: '2026-01-01T00:00:00Z',
          cycle: '2026-01-01T00:00:00Z',
          origin: 'user',
        },
      ],
    });
    const j = s.engine.start('cur-wl', { region_id: 'A' }, { refresh: true });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    assert.ok(fs.existsSync(path.join(outside, 'victim.grb2')), 'file outside dataDir must not be unlinked');
  });
});

test('superseded files are removed from a type folder that is itself a symlink to other storage', async () => {
  await withServer(async (baseUrl) => {
    const s = setup(baseUrl);
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-storage-'));
    try {
      fs.symlinkSync(storage, path.join(s.root, 'waterlevel'), 'dir');
    } catch {
      return; // no symlinks here
    }
    fs.mkdirSync(path.join(storage, 'A'), { recursive: true });
    const old = 'waterlevel/A/old-cycle.grb2';
    fs.writeFileSync(path.join(s.root, old), 'old');
    writeManifestAtomic(s.manifestPath, {
      manifest_version: 1,
      installs: [
        {
          id: 'cur-wl:A:forecast',
          catalogSourceId: 'cur-wl',
          type: 'grib2-waterlevel',
          regionId: 'A',
          fileType: 'forecast',
          files: [old],
          size_bytes: 3,
          downloaded_at: '2026-01-01T00:00:00Z',
          cycle: '2026-01-01T00:00:00Z',
          origin: 'user',
        },
      ],
    });
    const j = s.engine.start('cur-wl', { region_id: 'A' }, { refresh: true });
    assert.equal((await finish(s.engine, j.id)).state, 'done');
    assert.ok(!fs.existsSync(path.join(storage, 'A', 'old-cycle.grb2')), 'the old cycle is gone');
    const [i] = readManifest(s.manifestPath).installs;
    assert.ok(i.files.length > 0 && i.files.every((f) => fs.existsSync(path.join(s.root, f))));
  });
});

test('cancelAllJobs cancels queued and active jobs, which then commit nothing', async () => {
  const slow = http.createServer((_req, res) => setTimeout(() => (res.writeHead(200), res.end('x')), 300));
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
  try {
    const s = setup(`http://127.0.0.1:${(slow.address() as { port: number }).port}`);
    const a = s.engine.start('cur-wl', { region_id: 'A' });
    const b = s.engine.start('cur-wl', { region_id: 'B' });
    cancelAllJobs(s.engine);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(s.engine.get(a.id)!.state, 'error');
    assert.equal(s.engine.get(b.id)!.error, 'cancelled');
    assert.deepEqual(readManifest(s.manifestPath).installs, []);
  } finally {
    slow.close();
  }
});

test('a water-level download records the catalog datum_validated, and a refresh without it clears the flag (signalk-tidal-currents#53)', async () => {
  await withServer(async (baseUrl) => {
    const { manifestPath, doc, engine } = setup(baseUrl);
    const fileA = doc.sources.find((s) => s.id === 'cur-wl')!.files.find((f) => (f as { region_id?: string }).region_id === 'A') as {
      datum_validated?: boolean;
    };
    const installA = () => readManifest(manifestPath).installs.find((i) => i.id === 'cur-wl:A:forecast');
    fileA.datum_validated = true;
    assert.equal((await finish(engine, engine.start('cur-wl', { region_id: 'A' }).id)).state, 'done');
    assert.equal(installA()?.datumValidated, true);
    delete fileA.datum_validated;
    assert.equal((await finish(engine, engine.start('cur-wl', { region_id: 'A' }).id)).state, 'done');
    assert.equal(installA()?.datumValidated, undefined);
  });
});

test('a datum_validated flag the catalog withdraws while the download runs is not recorded (signalk-tidal-currents#54)', async () => {
  await withServer(async (baseUrl) => {
    const { manifestPath, doc, engine } = setup(baseUrl);
    const files = doc.sources.find((s) => s.id === 'cur-wl')!.files;
    const idx = files.findIndex((f) => (f as { region_id?: string }).region_id === 'A');
    (files[idx] as { datum_validated?: boolean }).datum_validated = true;
    const job = engine.start('cur-wl', { region_id: 'A' });
    // A catalog refresh replaces the file entry; the job still holds the old one.
    const { datum_validated: _drop, ...withdrawn } = files[idx] as { datum_validated?: boolean };
    files[idx] = withdrawn as (typeof files)[number];
    assert.equal((await finish(engine, job.id)).state, 'done');
    assert.equal(readManifest(manifestPath).installs.find((i) => i.id === 'cur-wl:A:forecast')?.datumValidated, undefined);
  });
});
