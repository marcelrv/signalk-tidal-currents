// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { rawCatalogFixture } from './waterlevel-fixture.js';
import { isTemplateFile, StaticCatalogFile, validateCatalogDocument } from '../dist/catalogTypes.js';

function staticFile(overrides: Record<string, unknown> = {}) {
  return { filename: 'foo.utcef', url: 'https://example.org/foo.utcef', sha256: 'abc123', size_bytes: 1234, ...overrides };
}

function region() {
  return {
    name: 'Test region',
    bounding_box: { min_lat: 51, min_lon: 3, max_lat: 54, max_lon: 7 },
    boundary_geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [3, 51],
          [7, 51],
          [7, 54],
          [3, 54],
          [3, 51],
        ],
      ],
    },
  };
}

function updateCheck() {
  return { method: 'sha256', last_checked: '2026-07-03T10:30:00Z' };
}

function validDoc(sources: unknown[]) {
  return {
    catalog_schema_version: '1.0.0',
    version: 1,
    generated: '2026-07-03T10:30:00Z',
    source_count: sources.length,
    sources,
  };
}

test('accepts a valid document with a static file source', () => {
  const doc = validDoc([
    {
      id: 'noaa-rtofs',
      source: 'noaa',
      type: 'grib2',
      name: 'NOAA RTOFS',
      description: '…',
      contributor: 'NOAA',
      url: 'https://example.org',
      tags: ['grib2'],
      region: region(),
      update_check: updateCheck(),
      files: [staticFile()],
    },
  ]);
  const { document, warnings } = validateCatalogDocument(doc);
  assert.equal(document.sources.length, 1);
  assert.equal(warnings.length, 0);
  assert.equal(isTemplateFile(document.sources[0].files[0]), false);
});

test('accepts a valid document with a template (forecast) file source', () => {
  const templateFile = {
    region_id: 'nw-europe',
    name: 'NW Europe',
    description: '…',
    boundary_geometry: region().boundary_geometry,
    type: 'forecast',
    url_template: 'https://example.org/{YYYYMMDD}/{HH}/f{hour:03d}.grb2',
    forecast_hours: [24, 48, 72],
    cycle_hours: ['00'],
  };
  const doc = validDoc([
    {
      id: 'grib-template',
      source: 'noaa',
      type: 'grib2',
      name: 'Forecast',
      description: '…',
      contributor: 'NOAA',
      url: 'https://example.org',
      tags: [],
      region: region(),
      update_check: { method: 'expiry', last_checked: '2026-07-03T10:30:00Z', max_age_hours: 24, latest_cycle: '2026-07-03T00:00:00Z' },
      files: [templateFile],
    },
  ]);
  const { document, warnings } = validateCatalogDocument(doc);
  assert.equal(document.sources.length, 1);
  assert.equal(warnings.length, 0);
  assert.ok(isTemplateFile(document.sources[0].files[0]));
});

test('drops an individually malformed source but keeps the rest', () => {
  const good = {
    id: 'good',
    source: 'noaa',
    type: 'grib2',
    name: 'Good',
    description: '…',
    contributor: 'NOAA',
    url: 'https://example.org',
    tags: [],
    region: region(),
    update_check: updateCheck(),
    files: [staticFile()],
  };
  const bad = { id: 'bad', type: 'not-a-real-type', region: region(), update_check: updateCheck() };
  const { document, warnings } = validateCatalogDocument(validDoc([good, bad]));
  assert.equal(document.sources.length, 1);
  assert.equal(document.sources[0].id, 'good');
  assert.ok(warnings.some((w) => /bad/.test(w)));
});

test('a schema 1.1.0 document keeps valid water-level and separation sources and drops bad files with a warning', () => {
  const { document, warnings } = validateCatalogDocument(rawCatalogFixture('catalog-1.1.0-waterlevel.json'));
  assert.deepEqual(
    document.sources.map((s) => s.id),
    ['cur-grib', 'cur-wl', 'sep-grids'],
  );
  const wl = document.sources[1];
  assert.equal(wl.type, 'grib2-waterlevel');
  assert.equal(wl.currents_source_id, 'cur-grib');
  // D (R1 name mismatch) and E (no datum anywhere) are dropped; the others carry resolved datum + method.
  assert.deepEqual(
    wl.files.map((f) => (f as any).region_id),
    ['A', 'B', 'C'],
  );
  assert.deepEqual(
    wl.files.map((f) => [(f as any).vertical_datum, (f as any).datum_method]),
    [
      ['lat', 'official_grid'],
      ['model_native', 'raw'],
      ['model_native', 'raw'],
    ],
  );
  assert.equal(warnings.length, 2);
  assert.ok(warnings.some((w) => /"D".*expected "D_wl_lat\.grb2"/.test(w)));
  assert.ok(warnings.some((w) => /"E".*no vertical_datum/.test(w)));
  assert.equal(document.sources[2].files.length, 2);
});

/** Makes the currents source of the fixture list these regions too (a water-level file must name one of its regions). */
function withCurrentsRegions(raw: any, ids: string[]): void {
  const cur = raw.sources[0];
  for (const id of ids) cur.files.push({ ...cur.files[0], region_id: id, type: 'forecast', variant: undefined });
}

test('a water-level file takes its datum from the source when it has none, and the file wins when both are set', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  withCurrentsRegions(raw, ['E']);
  const wl = raw.sources[1];
  wl.vertical_datum = 'msl';
  wl.datum_method = 'model_mdt';
  wl.files = [wl.files[0], { ...wl.files[4], url_template: 'https://x.invalid/{YYYYMMDD}/E_wl_msl.grb2' }];
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(warnings, []);
  const files = document.sources[1].files as any[];
  assert.deepEqual([files[0].vertical_datum, files[0].datum_method], ['lat', 'official_grid']);
  assert.deepEqual([files[1].vertical_datum, files[1].datum_method], ['msl', 'model_mdt']);
});

test('water-level file checks: vocabulary, method pair and a missing method each drop only that file', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  // The linked currents source lists these regions, so only the datum/method checks can drop the files.
  withCurrentsRegions(raw, ['P', 'Q', 'R', 'S', 'T']);
  const wl = raw.sources[1];
  const base = wl.files[0];
  wl.files = [
    base,
    { ...base, region_id: 'P', currents_region_id: 'P', url_template: 'https://x.invalid/P_wl_lat.grb2', datum_method: 'raw' },
    { ...base, region_id: 'Q', currents_region_id: 'Q', url_template: 'https://x.invalid/Q_wl_xyz.grb2', vertical_datum: 'xyz' },
    { ...base, region_id: 'R', currents_region_id: 'R', url_template: 'https://x.invalid/R_wl_lat.grb2', datum_method: 'magic' },
    { ...base, region_id: 'S', currents_region_id: 'S', url_template: 'https://x.invalid/S_wl_lat.grb2', datum_method: undefined },
    { ...base, region_id: 'T', url_template: 'https://x.invalid/T_wl_lat.grb2', currents_region_id: undefined },
  ];
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    (document.sources[1].files as any[]).map((f) => f.region_id),
    ['A'],
  );
  const wlWarnings = warnings.filter((w) => /cur-wl/.test(w));
  assert.equal(wlWarnings.length, 5);
  assert.ok(
    wlWarnings.some((w) => /"P".*datum_method "raw" is not allowed/.test(w)),
    wlWarnings.join('\n'),
  );
  assert.ok(
    wlWarnings.some((w) => /"Q".*unknown vertical_datum "xyz"/.test(w)),
    wlWarnings.join('\n'),
  );
  assert.ok(
    wlWarnings.some((w) => /"R".*unknown datum_method "magic"/.test(w)),
    wlWarnings.join('\n'),
  );
  assert.ok(
    wlWarnings.some((w) => /"S".*no datum_method/.test(w)),
    wlWarnings.join('\n'),
  );
  assert.ok(
    wlWarnings.some((w) => /"T".*no currents_region_id/.test(w)),
    wlWarnings.join('\n'),
  );
  assert.ok(!wlWarnings.some((w) => /is not a region of/.test(w)), 'none was dropped by the linked-region rule');
});

test('rule R1 compares the last path segment of the url_template with <region_id>_wl_<tag>.grb2', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  withCurrentsRegions(raw, ['X', 'Y']);
  const wl = raw.sources[1];
  const base = wl.files[0];
  wl.files = [
    {
      ...base,
      region_id: 'X',
      currents_region_id: 'X',
      vertical_datum: 'chs_cd',
      datum_method: 'official_grid',
      url_template: 'https://x.invalid/{HH}/X_wl_cd.grb2',
    },
    {
      ...base,
      region_id: 'Y',
      currents_region_id: 'Y',
      vertical_datum: 'chs_cd',
      datum_method: 'official_grid',
      url_template: 'https://x.invalid/Y_wl_chs_cd.grb2',
    },
  ];
  const { document } = validateCatalogDocument(raw);
  assert.deepEqual(
    (document.sources[1].files as any[]).map((f) => f.region_id),
    ['X'],
  );
});

test('a water-level source is dropped for a bad quantity/units, a link to a non-grib2 source, or no valid file; currents sources stay', () => {
  const mk = (patch: Record<string, unknown>) => {
    const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
    Object.assign(raw.sources[1], patch);
    return validateCatalogDocument(raw);
  };
  for (const patch of [
    { quantity: 'speed' },
    { units: 'cm' },
    { currents_source_id: 'sep-grids' },
    { currents_source_id: 'nope' },
    { currents_source_id: undefined },
    { files: [] },
  ]) {
    const { document, warnings } = mk(patch);
    assert.deepEqual(
      document.sources.map((s) => s.id),
      ['cur-grib', 'sep-grids'],
      JSON.stringify(patch),
    );
    assert.ok(warnings.some((w) => /cur-wl/.test(w)));
    assert.equal(document.sources[0].files.length, 4, 'the currents source is untouched');
  }
});

test('a water-level source listed BEFORE its currents source still resolves the link', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  raw.sources.reverse();
  const { document } = validateCatalogDocument(raw);
  assert.equal(document.sources.length, 3);
});

test('a datum-separation file needs region, two different known datums and a method that is not raw', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const sep = raw.sources[2];
  const base = sep.files[0];
  sep.files = [
    base,
    { ...base, filename: 'a.grb2', region_id: undefined },
    { ...base, filename: 'b.grb2', to_datum: 'model_native' },
    { ...base, filename: 'c.grb2', to_datum: 'nope' },
    { ...base, filename: 'd.grb2', datum_method: 'raw' },
  ];
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    (document.sources[2].files as any[]).map((f) => f.filename),
    [base.filename],
  );
  assert.equal(warnings.filter((w) => /sep-grids/.test(w)).length, 4);
});

test('malformed datum_conversions entries are dropped with a warning, the file stays', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  raw.sources[1].files[1].datum_conversions = [
    { to_datum: 'lat', source_id: 'sep-grids', region_id: 'B' },
    { to_datum: 'nope', source_id: 's', region_id: 'B' },
    7,
  ];
  const { document, warnings } = validateCatalogDocument(raw);
  const b = (document.sources[1].files as any[]).find((f) => f.region_id === 'B');
  assert.equal(b.datum_conversions.length, 1);
  assert.equal(warnings.filter((w) => /datum_conversions/.test(w)).length, 2);
});

test('a schema 1.0 catalog validates exactly as before: only its currents source, no warnings, no water-level fields', () => {
  const { document, warnings } = validateCatalogDocument(rawCatalogFixture('catalog-1.0.0-currents.json'));
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    document.sources.map((s) => s.id),
    ['cur-grib'],
  );
  assert.equal(document.sources[0].quantity, undefined);
  assert.equal(document.sources[0].currents_source_id, undefined);
});

test('a misspelt source type is still reported', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  raw.sources.push({ ...raw.sources[0], id: 'typo', type: 'grib2-waterlevl' });
  const { document, warnings } = validateCatalogDocument(raw);
  assert.equal(document.sources.length, 3);
  assert.deepEqual(
    warnings.filter((w) => /typo/.test(w)),
    ['source "typo": unknown type "grib2-waterlevl" — dropped'],
  );
});

test('rejects the whole document on a catalog_schema_version major mismatch', () => {
  const doc = validDoc([]);
  (doc as any).catalog_schema_version = '2.0.0';
  assert.throws(() => validateCatalogDocument(doc), /major 2/);
});

test('rejects a document without a usable catalog_schema_version', () => {
  assert.throws(() => validateCatalogDocument({}), /missing or unparsable/);
  for (const v of [undefined, null, '', 'garbage', {}]) {
    const doc = { ...validDoc([]), catalog_schema_version: v };
    assert.throws(() => validateCatalogDocument(doc), /missing or unparsable/);
  }
});

test('rejects a document whose sources is not an array', () => {
  for (const v of [undefined, null, 'x', {}]) {
    const doc = { ...validDoc([]), sources: v };
    assert.throws(() => validateCatalogDocument(doc), /no sources array/);
  }
});

test('accepts a valid version with an empty sources array', () => {
  const { document, warnings } = validateCatalogDocument(validDoc([]));
  assert.deepEqual(document.sources, []);
  assert.deepEqual(warnings, []);
});

test('tolerates a source missing url on a static file (real-world catalog gap)', () => {
  const doc = validDoc([
    {
      id: 'utcef-nl',
      source: 'signalk-router-data',
      type: 'utcef',
      name: 'Netherlands',
      description: '…',
      contributor: 'AVISO+',
      url: 'https://example.org',
      tags: [],
      region: region(),
      update_check: updateCheck(),
      files: [staticFile({ url: undefined })],
    },
  ]);
  const { document, warnings } = validateCatalogDocument(doc);
  assert.equal(document.sources.length, 1);
  assert.equal((document.sources[0].files[0] as StaticCatalogFile).url, undefined);
  assert.equal(warnings.length, 0);
});

test('a static file with a negative size_bytes is dropped with a warning; zero stays valid', () => {
  const raw = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const sep = raw.sources[2];
  sep.files = [sep.files[0], { ...sep.files[1], size_bytes: -1 }, { ...sep.files[1], filename: 'zero.grb2', size_bytes: 0 }];
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    (document.sources[2].files as any[]).map((f) => f.filename),
    [sep.files[0].filename, 'zero.grb2'],
  );
  assert.ok(warnings.some((w) => /sep-grids/.test(w)));
  // The same rule for an ordinary static source.
  const cur = validateCatalogDocument(
    validDoc([{ ...rawCatalogFixture('catalog-1.0.0-currents.json').sources[0], files: [staticFile({ size_bytes: -5 })] }]),
  );
  assert.equal(cur.document.sources[0].files.length, 0);
});

test('a water-level file with empty or missing forecast_hours is dropped (a refresh would commit no files)', () => {
  const raw: any = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const files = raw.sources.find((x: any) => x.id === 'cur-wl').files;
  files.find((f: any) => f.region_id === 'A').forecast_hours = [];
  delete files.find((f: any) => f.region_id === 'C').forecast_hours;
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    document.sources.find((x) => x.id === 'cur-wl')!.files.map((f: any) => f.region_id),
    ['B'],
  );
  assert.ok(warnings.some((w) => /empty forecast_hours/.test(w)));
});

test('a water-level or separation source never hides a currents source with the same id (duplicate first in the array)', () => {
  const raw: any = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const wlDup = JSON.parse(JSON.stringify(raw.sources.find((x: any) => x.id === 'cur-wl')));
  wlDup.id = 'cur-grib';
  raw.sources.unshift(wlDup);
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    document.sources.map((s) => `${s.id}:${s.type}`),
    ['cur-grib:grib2', 'cur-wl:grib2-waterlevel', 'sep-grids:grib2-datum-separation'],
  );
  assert.ok(warnings.some((w) => /"cur-grib": id is used by another source/.test(w)));
});

test('a separation file needs a datum_method allowed for its from or to datum', () => {
  const raw: any = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const sep = raw.sources.find((x: any) => x.id === 'sep-grids');
  Object.assign(sep.files[0], { from_datum: 'chs_cd', to_datum: 'lat', datum_method: 'provider_field' });
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    document.sources.find((s) => s.id === 'sep-grids')!.files.map((f: any) => f.filename),
    [sep.files[1].filename],
  );
  assert.ok(warnings.some((w) => /allowed for neither/.test(w)));
});

test('a water-level file must have a unique region_id that equals its currents_region_id', () => {
  const raw: any = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const files = raw.sources.find((x: any) => x.id === 'cur-wl').files;
  files.find((f: any) => f.region_id === 'B').currents_region_id = 'A';
  const dup = JSON.parse(JSON.stringify(files.find((f: any) => f.region_id === 'A')));
  files.push(dup);
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    document.sources.find((s) => s.id === 'cur-wl')!.files.map((f: any) => f.region_id),
    ['A', 'C'],
  );
  assert.ok(warnings.some((w) => /differs from region_id/.test(w)));
  assert.ok(warnings.some((w) => /duplicate region_id/.test(w)));
});

test('water-level files need a polygon boundary, an absolute expandable URL and a region of the linked currents source', () => {
  const raw: any = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  withCurrentsRegions(raw, ['N', 'U', 'Q']);
  const files = raw.sources.find((x: any) => x.id === 'cur-wl').files;
  const base = files.find((f: any) => f.region_id === 'A');
  files.push(
    { ...base, region_id: 'N', currents_region_id: 'N', url_template: 'https://x.invalid/N_wl_lat.grb2', boundary_geometry: undefined },
    { ...base, region_id: 'U', currents_region_id: 'U', url_template: 'not a url/{HH}/U_wl_lat.grb2' },
    { ...base, region_id: 'Q', currents_region_id: 'Q', url_template: 'file:///etc/Q_wl_lat.grb2' },
    { ...base, region_id: 'W', currents_region_id: 'W', url_template: 'https://x.invalid/W_wl_lat.grb2' },
  );
  const { document, warnings } = validateCatalogDocument(raw);
  assert.deepEqual(
    (document.sources.find((x) => x.id === 'cur-wl')!.files as any[]).map((f) => f.region_id),
    ['A', 'B', 'C'],
  );
  assert.ok(warnings.some((w) => /boundary_geometry/.test(w)));
  assert.equal(warnings.filter((w) => /absolute http/.test(w)).length, 2);
  assert.ok(warnings.some((w) => /"W": currents_region_id is not a region/.test(w)));
});

test('a separation source drops a file whose filename is already used in the same source', () => {
  const raw: any = rawCatalogFixture('catalog-1.1.0-waterlevel.json');
  const sep = raw.sources.find((x: any) => x.id === 'sep-grids');
  sep.files.push({ ...sep.files[0], region_id: 'Z2' });
  const { document, warnings } = validateCatalogDocument(raw);
  assert.equal(document.sources.find((x) => x.id === 'sep-grids')!.files.length, 2);
  assert.ok(warnings.some((w) => /duplicate filename/.test(w)));
});

test('drops sources whose id collides with the plugin selector vocabulary, with a warning', () => {
  const src = (id: string) => ({
    id,
    source: 'x',
    type: 'grib2',
    name: id,
    description: '',
    contributor: '',
    url: 'https://example.org',
    tags: [],
    region: region(),
    update_check: updateCheck(),
    files: [staticFile()],
  });
  const { document, warnings } = validateCatalogDocument(
    validDoc([
      src('merged'),
      src('grib:x'),
      src('legacy:harmonic'),
      src('utcef:a'),
      src('orphan:grib:a'),
      src('grib'),
      src('legacy'),
      src('gribx'),
      src('grib-model'),
      src('merged-model'),
      src('good'),
    ]),
  );
  assert.deepEqual(
    document.sources.map((s) => s.id),
    ['gribx', 'grib-model', 'merged-model', 'good'],
  );
  assert.equal(warnings.filter((w) => /reserved/.test(w)).length, 7, warnings.join('; '));
});
