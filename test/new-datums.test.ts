// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * signalk-tidal-currents#53 and #60: LWD with `provider_field`, `datum_validated` on water-level files (router-data#55), and
 * BSCD2000 with `gauge_offsets` (router-data#52).
 */

import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { ApiState } from '../dist/api.js';
import { parseBboxWrap } from '../dist/bbox.js';
import { validateCatalogDocument } from '../dist/catalogTypes.js';
import { loadWaterLevelDir, rankGroups } from '../dist/gribwaterlevel.js';
import { ManifestInstall, readManifest, writeManifestAtomic } from '../dist/manifest.js';
import { buildCoverage, waterLevelSourceEtag, waterLevelSourcesOf } from '../dist/s100Coverage.js';
import { pluginConstructor } from '../dist/index.js';
import { reconcileDatumDeps } from '../dist/waterLevelCompanions.js';
import {
  CHART_DATUMS,
  WATER_LEVEL_CONVERSION_PREFERENCE,
  datumMethodPairAllowed,
  resolveServedDatum,
  waterLevelEligibility,
} from '../dist/waterLevelDatum.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { fld } from './grid-testutil.js';
import { rawCatalogFixture } from './waterlevel-fixture.js';

function levelField(hour: number, values: number | number[]): EncodeField {
  const f = { ...fld(1, 0, 54.0, 14.0, 0.5, 4, hour), category: 3, decScale: 3 };
  return { ...f, values: Array.isArray(values) ? values : new Array(16).fill(values) };
}

const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// ── Vocabulary ──

test('BSCD2000 is S-100 vertical datum 44, reached with gauge_offsets, and ranks after LAT before MLLW and MSL', () => {
  assert.deepEqual(waterLevelEligibility('bscd2000', 'gauge_offsets'), { s100VerticalDatum: 44, s104Eligible: true });
  assert.ok(datumMethodPairAllowed('bscd2000', 'gauge_offsets'));
  assert.ok(!datumMethodPairAllowed('lat', 'gauge_offsets'));
  assert.ok(!datumMethodPairAllowed('bscd2000', 'provider_field'));
  assert.deepEqual(WATER_LEVEL_CONVERSION_PREFERENCE.slice(0, 2), ['lat', 'bscd2000']);
  assert.ok(CHART_DATUMS.includes('bscd2000') && !CHART_DATUMS.includes('msl') && !CHART_DATUMS.includes('model_native'));
});

test('LWD is S-100 vertical datum 24 (localDatum), served as itself and never converted (signalk-tidal-currents#60)', () => {
  assert.ok(datumMethodPairAllowed('lwd', 'provider_field'));
  assert.deepEqual(waterLevelEligibility('lwd', 'provider_field'), { s100VerticalDatum: 24, s104Eligible: true });
  assert.deepEqual(WATER_LEVEL_CONVERSION_PREFERENCE, ['lat', 'bscd2000', 'mllw', 'lwd', 'msl']);
  const toMsl = [{ toDatum: 'msl', method: 'official_grid', grid: 'g' }];
  for (const candidates of [[], toMsl]) {
    const served = resolveServedDatum('lwd', 'provider_field', candidates, true);
    assert.equal(served.eligible, true);
    assert.equal(served.servedDatum, 'lwd');
    assert.equal(served.s100VerticalDatum, 24);
    assert.equal(served.datumValidated, true);
    assert.equal(served.via, undefined);
  }
  // Not servable as itself: refused, not converted.
  const raw = resolveServedDatum('lwd', 'raw', toMsl);
  assert.equal(raw.eligible, false);
  assert.equal(raw.servedDatum, 'lwd');
  assert.equal(raw.via, undefined);
  assert.match(raw.reason!, /raw model level/);
});

test('datum groups go by name: another local datum with code 24 is not grouped with LWD', () => {
  const dir = tmp('stc60-groups-');
  try {
    fs.writeFileSync(path.join(dir, 'erie_wl_lwd.grb2'), encodeGrib2File([levelField(0, 0.5)]));
    fs.writeFileSync(path.join(dir, 'x_wl_msl.grb2'), encodeGrib2File([levelField(0, 0.1)]));
    const data = loadWaterLevelDir(dir);
    assert.ok(data);
    // The LWD series, and the MSL one relabelled as a made-up local datum with code 24.
    const lwd = data.series.find((s) => s.datum.servedDatum === 'lwd')!;
    const msl = data.series.find((s) => s.datum.servedDatum === 'msl')!;
    const other = { ...msl, datum: { ...msl.datum, servedDatum: 'other_local', s100VerticalDatum: 24 } };
    const groups = rankGroups(
      [other, lwd],
      new Map([
        [other, 'a'],
        [lwd, 'b'],
      ]),
    );
    assert.deepEqual(
      groups.map((g) => [g.verticalDatum, g.series.map((s) => s.datum.servedDatum)]),
      [
        [24, ['lwd']],
        [24, ['other_local']],
      ],
    );
    const box = parseBboxWrap('14,54,16,56') as never;
    const inputs = waterLevelSourcesOf(data, box);
    const cov = buildCoverage({} as ApiState, box, {
      quantity: 'waterLevel',
      waterLevelSources: inputs.map((w) => (w.datum === 'msl' ? { ...w, served: other.datum } : w)),
    });
    assert.deepEqual(
      cov.files.map((f) => ['verticalDatum' in f ? f.verticalDatum : null, f.sources.length]),
      [
        [24, 1],
        [24, 1],
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file served on its own chart datum carries its own validation; MSL or a conversion never takes it', () => {
  assert.equal(resolveServedDatum('mllw', 'provider_field', [], true).datumValidated, true);
  assert.equal('datumValidated' in resolveServedDatum('mllw', 'provider_field', [], false), false);
  assert.equal('datumValidated' in resolveServedDatum('mllw', 'provider_field'), false);
  assert.equal('datumValidated' in resolveServedDatum('msl', 'provider_field', [], true), false, 'MSL is not a chart datum');
  // Served through a grid: the grid's flag counts, not the file's.
  const conv = resolveServedDatum('model_native', 'raw', [{ toDatum: 'bscd2000', method: 'gauge_offsets', grid: 'g' }], true);
  assert.equal(conv.servedDatum, 'bscd2000');
  assert.equal(conv.s100VerticalDatum, 44);
  assert.equal('datumValidated' in conv, false);
  const convOk = resolveServedDatum('model_native', 'raw', [
    { toDatum: 'msl', method: 'model_mean', grid: 'm' },
    { toDatum: 'bscd2000', method: 'gauge_offsets', grid: 'g', datumValidated: true },
  ]);
  assert.equal(convOk.servedDatum, 'bscd2000', 'chart datum before MSL');
  assert.equal(convOk.datumValidated, true);
});

// ── Catalog ──

function wlCatalog(mutate: (wl: any, raw: any) => void): any {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  mutate(raw.sources[1], raw);
  return raw;
}

test('catalog: datum_validated on a water-level file is kept on a chart datum, ignored (file kept) otherwise', () => {
  const raw = wlCatalog((wl) => {
    wl.files[0].datum_validated = true; // A: lat, official_grid
    wl.files[1].datum_validated = 'yes'; // B: model_native
    wl.files[2].datum_validated = true; // C: model_native, not a chart datum
  });
  const { document, warnings } = validateCatalogDocument(raw);
  const files = document.sources[1].files as any[];
  assert.deepEqual(
    files.map((f) => [f.region_id, f.datum_validated]),
    [
      ['A', true],
      ['B', undefined],
      ['C', undefined],
    ],
  );
  assert.ok(warnings.some((w) => /"B".*datum_validated is not a boolean/.test(w)));
  assert.ok(warnings.some((w) => /"C".*datum_validated on "model_native", which is not a chart datum/.test(w)));
});

test('catalog: an LWD provider_field file and a BSCD2000 gauge_offsets separation grid are accepted', () => {
  const raw = wlCatalog((wl, doc) => {
    wl.files[0] = {
      ...wl.files[0],
      vertical_datum: 'lwd',
      datum_method: 'provider_field',
      datum_validated: true,
      url_template: wl.files[0].url_template.replace('A_wl_lat.grb2', 'A_wl_lwd.grb2'),
    };
    const sep = doc.sources[2];
    sep.files[0] = {
      ...sep.files[0],
      from_datum: 'model_native',
      to_datum: 'bscd2000',
      datum_method: 'gauge_offsets',
      filename: sep.files[0].filename.replace(/_sep_[a-z]+_[a-z0-9]+_/, '_sep_native_bscd2000_'),
    };
  });
  const { document, warnings } = validateCatalogDocument(raw);
  const a = (document.sources[1].files as any[]).find((f) => f.region_id === 'A');
  assert.deepEqual([a?.vertical_datum, a?.datum_method, a?.datum_validated], ['lwd', 'provider_field', true]);
  const sep = (document.sources[2].files as any[]).find((f) => f.to_datum === 'bscd2000');
  assert.equal(sep?.datum_method, 'gauge_offsets', warnings.join('\n'));
});

// ── Manifest sync and the loader ──

test('reconcile: a water-level install follows its catalog file flag, only for the datum and method it was made with', () => {
  const dir = tmp('stc53-rec-');
  try {
    const manifestPath = path.join(dir, 'install-manifest.json');
    const install: ManifestInstall = {
      id: 'cur-wl:A:forecast',
      catalogSourceId: 'cur-wl',
      type: 'grib2-waterlevel',
      files: ['waterlevel/A_wl_lat.grb2'],
      size_bytes: 1,
      downloaded_at: '2026-12-20T00:00:00Z',
      regionId: 'A',
      fileType: 'forecast',
      verticalDatum: 'lat',
      datumMethod: 'official_grid',
    };
    writeManifestAtomic(manifestPath, { manifest_version: 1, installs: [install] });
    const doc = (validated: boolean | undefined, datum = 'lat') =>
      validateCatalogDocument(
        wlCatalog((wl) => {
          wl.files[0].datum_validated = validated;
          wl.files[0].vertical_datum = datum;
          if (datum !== 'lat') {
            wl.files[0].datum_method = 'raw';
            wl.files[0].url_template = wl.files[0].url_template.replace('A_wl_lat', 'A_wl_native');
          }
        }),
      ).document;
    const flag = () => readManifest(manifestPath).installs[0].datumValidated;

    assert.equal(reconcileDatumDeps({ manifestPath, dataDir: dir }, doc(true)), true);
    assert.equal(flag(), true);
    assert.equal(reconcileDatumDeps({ manifestPath, dataDir: dir }, doc(true)), false, 'no change, no write');
    // The catalog moved the file to another datum: the old install loses the flag.
    reconcileDatumDeps({ manifestPath, dataDir: dir }, doc(true, 'model_native'));
    assert.equal(flag(), undefined);
    reconcileDatumDeps({ manifestPath, dataDir: dir }, doc(true));
    assert.equal(flag(), true);
    reconcileDatumDeps({ manifestPath, dataDir: dir }, doc(undefined));
    assert.equal(flag(), undefined);
    // The catalog no longer lists the file: nothing vouches for it, the flag goes.
    reconcileDatumDeps({ manifestPath, dataDir: dir }, doc(true));
    assert.equal(flag(), true);
    const gone = doc(true);
    gone.sources = gone.sources.filter((src) => src.id !== 'cur-wl');
    reconcileDatumDeps({ manifestPath, dataDir: dir }, gone);
    assert.equal(flag(), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a validated MLLW install is served validated in the loader and /coverage, and the flag is part of the source ETag', () => {
  const dir = tmp('stc53-wl-');
  try {
    fs.writeFileSync(path.join(dir, 'reg_wl_mllw.grb2'), encodeGrib2File([levelField(0, 0.5)]));
    const install = (datumValidated?: boolean): ManifestInstall => ({
      id: 'ofs:reg:forecast',
      catalogSourceId: 'ofs',
      type: 'grib2-waterlevel',
      files: ['waterlevel/reg_wl_mllw.grb2'],
      size_bytes: 1,
      downloaded_at: '2026-12-20T00:00:00Z',
      regionId: 'reg',
      verticalDatum: 'mllw',
      datumMethod: 'provider_field',
      ...(datumValidated ? { datumValidated } : {}),
    });
    const yes = loadWaterLevelDir(dir, { installs: [install(true)] });
    assert.ok(yes);
    assert.equal(yes.series[0].datum.servedDatum, 'mllw');
    assert.equal(yes.series[0].datum.datumValidated, true);
    const no = loadWaterLevelDir(dir, { installs: [install()] });
    assert.ok(no);
    assert.equal(no.series[0].datum.datumValidated, undefined);
    const box = parseBboxWrap('14,54,16,56') as never;
    const cov = (d: typeof yes) =>
      buildCoverage({} as ApiState, box, { quantity: 'waterLevel', waterLevelSources: waterLevelSourcesOf(d, box) }).sources[0];
    assert.equal(cov(yes).datumValidated, true);
    assert.equal(cov(yes).s100VerticalDatum, 12);
    assert.equal(cov(no).datumValidated, false);
    assert.notEqual(waterLevelSourceEtag(yes, yes.series[0]), waterLevelSourceEtag(no, no.series[0]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loader: a BSCD2000 gauge_offsets grid converts the BAL level; where the grid has no value there is no level', () => {
  const dir = tmp('stc53-bal-');
  try {
    // Separation 0.2 m, missing (bitmap off) on the first row: waters not known to be on BSCD2000.
    const sepValues = Array.from({ length: 16 }, (_, k) => (k < 4 ? NaN : 0.2));
    const sepBytes = encodeGrib2File([levelField(0, sepValues)]);
    const sha = crypto.createHash('sha256').update(sepBytes).digest('hex');
    const sepName = `bal_x_sep_native_bscd2000_${sha.slice(0, 12)}.grb2`;
    fs.mkdirSync(path.join(dir, 'datum', 'bscd2000_separation'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'datum', 'bscd2000_separation', sepName), sepBytes);
    fs.writeFileSync(path.join(dir, 'bal_x_wl_native.grb2'), encodeGrib2File([levelField(0, 0.1), levelField(1, 0.3)]));
    const sepInstall: ManifestInstall = {
      id: `bscd2000_separation:${sepName}`,
      catalogSourceId: 'bscd2000_separation',
      type: 'grib2-datum-separation',
      files: [`waterlevel/datum/bscd2000_separation/${sepName}`],
      filename: sepName,
      sha256: sha,
      size_bytes: sepBytes.length,
      downloaded_at: '2026-12-20T00:00:00Z',
      regionId: 'bal_x',
      fromDatum: 'model_native',
      toDatum: 'bscd2000',
      datumMethod: 'gauge_offsets',
      datumValidated: true,
    };
    const wlInstall: ManifestInstall = {
      id: 'cmems_bal_waterlevel:bal_x:forecast',
      catalogSourceId: 'cmems_bal_waterlevel',
      type: 'grib2-waterlevel',
      files: ['waterlevel/bal_x_wl_native.grb2'],
      size_bytes: 1,
      downloaded_at: '2026-12-20T00:00:00Z',
      regionId: 'bal_x',
      verticalDatum: 'model_native',
      datumMethod: 'raw',
      // A model-level file's own flag never makes the converted level validated: only the grid's does.
      datumValidated: true,
      datumDeps: [sepInstall.id],
    };
    const data = loadWaterLevelDir(dir, { installs: [wlInstall, sepInstall] });
    const s = data?.series[0];
    assert.ok(s);
    assert.equal(s.datum.servedDatum, 'bscd2000');
    assert.equal(s.datum.s100VerticalDatum, 44);
    assert.equal(s.datum.datumValidated, true);
    const v = s.slots[0].values!;
    for (let k = 0; k < 4; k++) assert.ok(Number.isNaN(v[k]), `node ${k}: no separation, no level`);
    for (let k = 4; k < 16; k++) assert.ok(Math.abs(v[k] - 0.3) < 1e-3, `node ${k}: ${v[k]}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin start reconciles the cached catalog: a flag it no longer asserts is dropped (signalk-tidal-currents#54)', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stc-start-reconcile-'));
  try {
    fs.mkdirSync(path.join(dataDir, 'waterlevel'));
    const { document } = validateCatalogDocument(rawCatalogFixture('catalog-1.1.0-waterlevel.json'));
    // The cache: a refresh that finished while the plugin was stopped, without datum_validated on file A.
    fs.writeFileSync(path.join(dataDir, 'catalog-cache.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), document }));
    const manifestPath = path.join(dataDir, 'install-manifest.json');
    writeManifestAtomic(manifestPath, {
      manifest_version: 1,
      installs: [
        {
          id: 'cur-wl:A:forecast',
          catalogSourceId: 'cur-wl',
          type: 'grib2-waterlevel',
          regionId: 'A',
          fileType: 'forecast',
          files: [],
          size_bytes: 0,
          downloaded_at: '2026-12-01T00:00:00Z',
          verticalDatum: 'lat',
          datumMethod: 'official_grid',
          datumValidated: true,
        } as ManifestInstall,
      ],
    });
    const app = { emitPropertyValue: () => {}, setPluginStatus: () => {}, setPluginError: () => {}, handleMessage: () => {} };
    const plugin = pluginConstructor(app);
    const reg = () => () => {};
    const group = { get: reg(), post: reg(), put: reg(), delete: reg() };
    plugin.registerWithRouter({ ...group, access: () => group } as any);
    plugin.start({ dataDir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
    try {
      assert.equal(readManifest(manifestPath).installs[0].datumValidated, undefined);
    } finally {
      plugin.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
