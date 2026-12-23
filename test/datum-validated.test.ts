// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end tests for `datum_validated` (catalog 1.1.0, router-data#56) ->
 * `datumValidated` in manifest, loader, `/coverage`, and `s104Levels()`.
 */

import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { ApiState } from '../dist/api.js';
import { parseBboxWrap } from '../dist/bbox.js';
import { CatalogDocument, validateCatalogDocument } from '../dist/catalogTypes.js';
import { loadWaterLevelDir } from '../dist/gribwaterlevel.js';
import { ManifestInstall, readManifest, writeManifestAtomic } from '../dist/manifest.js';
import { buildCoverage, waterLevelSourceEtag, waterLevelSourcesOf } from '../dist/s100Coverage.js';
import { runS104Levels } from '../dist/s100S104Levels.js';
import { reconcileDatumDeps } from '../dist/waterLevelCompanions.js';
import { resolveServedDatum } from '../dist/waterLevelDatum.js';
import { createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { loadWaterLevelStore } from '../dist/waterLevelStore.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { HOUR, T0, fld } from './grid-testutil.js';

function levelField(hour: number, val: number): EncodeField {
  return { ...fld(1, val, 52.0, 4.0, 0.5, 4, hour), category: 3, decScale: 3 };
}

const SEP_BYTES = encodeGrib2File([levelField(0, 2.0)]);
const SEP_SHA = crypto.createHash('sha256').update(SEP_BYTES).digest('hex');
const SEP_FILE = `reg_a_sep_native_lat_${SEP_SHA.slice(0, 12)}.grb2`;
const WL_FILE = 'reg_a_wl_native.grb2';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sepCatalogDoc(datumValidated: unknown): CatalogDocument {
  const file: Record<string, unknown> = {
    filename: SEP_FILE,
    url: `https://example.invalid/${SEP_FILE}`,
    sha256: SEP_SHA,
    size_bytes: 1234,
    region_id: 'reg_a',
    from_datum: 'model_native',
    to_datum: 'lat',
    datum_method: 'tide_model_grid',
  };
  if (datumValidated !== undefined) file.datum_validated = datumValidated;
  return {
    catalog_schema_version: '1.1.0',
    version: 1,
    generated: '2026-12-20T00:00:00Z',
    source_count: 1,
    sources: [
      {
        id: 'lat_separation',
        source: 'signalk-router-data',
        type: 'grib2-datum-separation',
        quantity: 'datum_separation',
        units: 'm',
        name: 'LAT separation',
        description: 'test',
        contributor: 'test',
        url: 'https://example.invalid/',
        tags: ['grib2', 'datum'],
        region: {
          name: 'test',
          bounding_box: { min_lat: 52, max_lat: 54, min_lon: 4, max_lon: 6 },
          boundary_geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [4, 52],
                [6, 52],
                [6, 54],
                [4, 54],
                [4, 52],
              ],
            ],
          },
        },
        update_check: { method: 'sha256', last_checked: '' },
        files: [file],
      },
    ],
  } as unknown as CatalogDocument;
}

function writeWaterLevelFixture(dataDir: string, datumValidated: boolean | undefined): string {
  const wlDir = path.join(dataDir, 'waterlevel');
  const sepDir = path.join(wlDir, 'datum', 'lat_separation');
  fs.mkdirSync(sepDir, { recursive: true });
  fs.writeFileSync(path.join(wlDir, WL_FILE), encodeGrib2File([levelField(0, 1.0), levelField(1, 1.2)]));
  fs.writeFileSync(path.join(sepDir, SEP_FILE), SEP_BYTES);

  const manifestPath = path.join(dataDir, 'install-manifest.json');
  const sepInstall: ManifestInstall = {
    id: `lat_separation:${SEP_FILE}`,
    catalogSourceId: 'lat_separation',
    type: 'grib2-datum-separation',
    files: [`waterlevel/datum/lat_separation/${SEP_FILE}`],
    filename: SEP_FILE,
    sha256: SEP_SHA,
    size_bytes: 100,
    downloaded_at: '2026-12-20T00:00:00Z',
    regionId: 'reg_a',
    fromDatum: 'model_native',
    toDatum: 'lat',
    datumMethod: 'tide_model_grid',
    ...(datumValidated !== undefined ? { datumValidated } : {}),
  };
  const wlInstall: ManifestInstall = {
    id: 'test_wl:reg_a:forecast',
    catalogSourceId: 'test_wl',
    type: 'grib2-waterlevel',
    files: [`waterlevel/${WL_FILE}`],
    size_bytes: 100,
    downloaded_at: '2026-12-20T00:00:00Z',
    regionId: 'reg_a',
    verticalDatum: 'model_native',
    datumMethod: 'raw',
    datumDeps: [sepInstall.id],
  };
  writeManifestAtomic(manifestPath, { manifest_version: 1, installs: [wlInstall, sepInstall] });
  return manifestPath;
}

test('catalog validation accepts boolean or omitted datum_validated and drops non-boolean', () => {
  for (const val of [true, false, undefined]) {
    const res = validateCatalogDocument(sepCatalogDoc(val));
    assert.equal(res.document?.sources.length, 1, `val=${String(val)}`);
    assert.equal(res.document?.sources[0].files.length, 1);
  }
  for (const bad of ['true', 1, null]) {
    const res = validateCatalogDocument(sepCatalogDoc(bad));
    assert.equal(res.document?.sources.length, 0, `bad=${String(bad)} should drop file & empty source`);
    assert.ok(res.warnings.some((w) => w.includes('datum_validated')));
  }
});

test('resolveServedDatum propagates datumValidated only when true', () => {
  const unval = resolveServedDatum('model_native', 'raw', [{ toDatum: 'lat', method: 'tide_model_grid', grid: 'g.grb2' }]);
  assert.equal(unval.eligible, true);
  assert.equal('datumValidated' in unval, false);

  const val = resolveServedDatum('model_native', 'raw', [
    { toDatum: 'lat', method: 'tide_model_grid', grid: 'g.grb2', datumValidated: true },
  ]);
  assert.equal(val.eligible, true);
  assert.equal(val.datumValidated, true);
});

test('datumValidated flows from manifest through /coverage and s104Levels and updates ETag', async () => {
  const dir = makeTmpDir('stc-dv-');
  try {
    const manifestPath = writeWaterLevelFixture(dir, false);
    const box = parseBboxWrap('4,52,6,54') as never;

    const dataFalse = loadWaterLevelDir(path.join(dir, 'waterlevel'), { installs: readManifest(manifestPath).installs });
    assert.ok(dataFalse);
    const etagFalse = waterLevelSourceEtag(dataFalse, dataFalse.series[0]);
    const covFalse = buildCoverage({} as ApiState, box, {
      quantity: 'waterLevel',
      waterLevelSources: waterLevelSourcesOf(dataFalse, box),
    });
    assert.equal(covFalse.sources[0].datumValidated, false);

    const makeState = () =>
      ({
        waterLevel: createWaterLevelHolder(dir, manifestPath, async () => ({ loadWaterLevelStore })),
      }) as unknown as ApiState;
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
    const lvlFalse = await runS104Levels(makeState(), [[4.5, 52.5]], iso(T0), iso(T0 + HOUR));
    assert.equal(lvlFalse.sources[0].datumValidated, false);

    // Reconcile against catalog with datum_validated: true (matching sha256)
    const notifications: Array<string | undefined> = [];
    const changedSet = reconcileDatumDeps({ manifestPath, dataDir: dir, onDataChanged: (r) => notifications.push(r) }, sepCatalogDoc(true));
    assert.equal(changedSet, true);
    assert.deepEqual(notifications, ['download']);
    const updatedSep = readManifest(manifestPath).installs.find((i) => i.type === 'grib2-datum-separation');
    assert.equal(updatedSep?.datumValidated, true);

    const dataTrue = loadWaterLevelDir(path.join(dir, 'waterlevel'), { installs: readManifest(manifestPath).installs });
    assert.ok(dataTrue);
    const etagTrue = waterLevelSourceEtag(dataTrue, dataTrue.series[0]);
    assert.notEqual(etagTrue, etagFalse, 'flipping datumValidated must change the source ETag');

    const covTrue = buildCoverage({} as ApiState, box, {
      quantity: 'waterLevel',
      waterLevelSources: waterLevelSourcesOf(dataTrue, box),
    });
    assert.equal(covTrue.sources[0].datumValidated, true);

    const lvlTrue = await runS104Levels(makeState(), [[4.5, 52.5]], iso(T0), iso(T0 + HOUR));
    assert.equal(lvlTrue.sources[0].datumValidated, true);
    assert.notEqual(lvlTrue.etag, lvlFalse.etag);

    // Externally replacing the separation file with different bytes invalidates datumValidated even if manifest says true
    fs.writeFileSync(path.join(dir, 'waterlevel', 'datum', 'lat_separation', SEP_FILE), encodeGrib2File([levelField(0, 2.5)]));
    const dataReplaced = loadWaterLevelDir(path.join(dir, 'waterlevel'), { installs: readManifest(manifestPath).installs });
    assert.ok(dataReplaced);
    assert.equal(dataReplaced.series[0].datum.datumValidated, undefined);
    const covReplaced = buildCoverage({} as ApiState, box, {
      quantity: 'waterLevel',
      waterLevelSources: waterLevelSourcesOf(dataReplaced, box),
    });
    assert.equal(covReplaced.sources[0].datumValidated, false);
    // Restore original validated bytes for reconcile checks below
    fs.writeFileSync(path.join(dir, 'waterlevel', 'datum', 'lat_separation', SEP_FILE), SEP_BYTES);

    // Reconciling with a mismatched sha256 leaves datumValidated untouched; matching sha256 with false clears it
    const mismatchDoc = sepCatalogDoc(false);
    (mismatchDoc.sources[0].files[0] as { sha256?: string }).sha256 = 'b'.repeat(64);
    reconcileDatumDeps({ manifestPath, dataDir: dir }, mismatchDoc);
    assert.equal(readManifest(manifestPath).installs.find((i) => i.type === 'grib2-datum-separation')?.datumValidated, true);

    reconcileDatumDeps({ manifestPath, dataDir: dir }, sepCatalogDoc(false));
    assert.equal(readManifest(manifestPath).installs.find((i) => i.type === 'grib2-datum-separation')?.datumValidated, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
