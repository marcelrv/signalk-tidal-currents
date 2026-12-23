// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** UTCEF 1.2.0 height grids: noting them at startup, reading them lazily, predicting. All synthetic. */

import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { CONSTITUENTS } from '../dist/astro.js';
import { heightsAt, parseHeightGrid } from '../dist/heightGrid.js';
import { createUtcefSource, loadUtcefDir, readUtcefMember } from '../dist/utcef.js';
import { WATER_LEVEL_CHECK_MS, createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { loadWaterLevelStore } from '../dist/waterLevelStore.js';
import { ROOT } from './grid-testutil.js';
import { makeZip } from './utcef-testutil.js';

const golden = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'height-grid-golden.json'), 'utf8'),
);

/** A two-node grid document; `edit` changes it. */
function gridDoc(edit: (doc: any) => void = () => {}): any {
  const doc: any = {
    metadata: { schema_version: '1.2.0', content: 'height_grid', vertical: { chart_datum: 'LAT', datum_method: 'official_grid' } },
    height_grid: {
      grid: { lon0: 4, lat0: 52, dlon: 0.01, dlat: 0.01, nx: 3, ny: 2 },
      units: { height: 'millimeters', phase: 'decidegrees' },
      i: [0, 2],
      j: [0, 1],
      mean_sea_level: [1500, 900],
      constituents: { M2: { amplitude: [1000, 0], phase_g: [900, 0] } },
    },
  };
  edit(doc);
  return doc;
}

const currentsDoc = (members?: unknown): any => ({
  metadata: { schema_version: members ? '1.2.0' : '1.1.0', title: 'Currents', ...(members ? { members } : {}) },
  dataset: {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'S1',
        geometry: { type: 'Point', coordinates: [4, 52] },
        properties: {
          prediction_method: 'harmonic_constituents_currents',
          harmonic_constituents: { M2: { u_amplitude: 1, u_phase_g: 0, v_amplitude: 0, v_phase_g: 0 } },
        },
      },
    ],
  },
});

/** A combined currents + heights file; `entry` changes the member declaration. */
function combined(doc: any = gridDoc(), entry: Record<string, unknown> = {}): Buffer {
  const text = JSON.stringify(doc);
  const declared = {
    name: 'a.heights.json',
    content: 'height_grid',
    size_bytes: Buffer.byteLength(text),
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
    ...entry,
  };
  return makeZip({ 'a.json': JSON.stringify(currentsDoc([declared])), 'a.heights.json': text });
}

function dirOf(files: Record<string, Buffer | string>): string {
  const dir = fs.mkdtempSync(path.join(ROOT, 'hg-'));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data);
  return dir;
}

/** What the lazy store makes of a directory, with the console warnings it gave. */
function stored(dir: string): { data: ReturnType<typeof loadWaterLevelStore>; warned: string } {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (m: string) => void lines.push(m);
  try {
    return { data: loadWaterLevelStore(dir, '', loadUtcefDir(dir)?.heightGrids), warned: lines.join('\n') };
  } finally {
    console.warn = original;
  }
}

test('prediction: every known constituent equals the router-data formula within 0.1 mm', () => {
  const names = Object.keys(golden.doc.height_grid.constituents);
  assert.deepEqual(names.sort(), Object.keys(CONSTITUENTS).sort(), 'the fixture covers the whole table');
  const warnings: string[] = [];
  const grid = parseHeightGrid(JSON.stringify(golden.doc), 'g', warnings);
  assert.deepEqual(warnings, []);
  golden.times.forEach((t: number, k: number) => {
    const h = heightsAt(grid, t);
    golden.heights[k].forEach((want: number, n: number) => assert.ok(Math.abs(h[n] - want) < 1e-4, `${t} node ${n}: ${h[n]} vs ${want}`));
  });
});

test('startup: a combined file gives its currents and a note of the grid, never the grid itself', () => {
  const dir = dirOf({ 'a.utcef': combined(gridDoc(), { size_bytes: 1 }), 'b.utcef': JSON.stringify(currentsDoc()) });
  let inflated = 0;
  const original = zlib.inflateRawSync;
  zlib.inflateRawSync = ((...a: Parameters<typeof original>) => (inflated++, original(...a))) as typeof original;
  syncBuiltinESMExports();
  let data: NonNullable<ReturnType<typeof loadUtcefDir>>;
  try {
    data = loadUtcefDir(dir)!;
  } finally {
    zlib.inflateRawSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(inflated, 1, 'only the primary member is inflated');
  assert.equal(data.currentStations.length, 1, 'same station id in both files: one kept');
  assert.equal(data.heightGrids?.length, 1);
  assert.deepEqual(
    { ...data.heightGrids![0], sha256: '' },
    { file: 'a.utcef', sig: data.fileSigs!.get('a.utcef'), member: 'a.heights.json', sizeBytes: 1, sha256: '' },
  );
  assert.equal(loadUtcefDir(dirOf({ 'b.utcef': JSON.stringify(currentsDoc()) }))!.heightGrids, undefined, 'a 1.1 file');
});

test('startup: an unusable declaration is warned about and costs no currents', () => {
  for (const entry of [{ name: '../a.json' }, { name: 'a.txt' }, { size_bytes: 'x' }, { size_bytes: 0 }, { sha256: 5 }]) {
    const data = loadUtcefDir(dirOf({ 'a.utcef': combined(gridDoc(), entry) }))!;
    assert.equal(data.currentStations.length, 1);
    assert.equal(data.heightGrids, undefined);
    assert.match(data.warnings.join('\n'), /invalid height grid declaration/);
  }
});

test('store: heights without a waterlevel/ folder, from a member or from a heights-only file', () => {
  const heightsOnly = gridDoc((d) => (d.dataset = { type: 'FeatureCollection', features: [] }));
  const dir = dirOf({ 'a.utcef': combined(), 'z.utcef': makeZip({ 'z.json': JSON.stringify(heightsOnly) }) });
  const { data, warned } = stored(dir);
  assert.equal(warned, '');
  assert.deepEqual(
    data!.heightGrids!.map((g) => [g.file, g.datum.servedDatum, g.datum.s100VerticalDatum, g.datum.eligible, [...g.i], [...g.j]]),
    [
      ['a.utcef', 'lat', 23, true, [0, 2], [0, 1]],
      ['z.utcef', 'lat', 23, true, [0, 2], [0, 1]],
    ],
  );
  assert.deepEqual(data!.series, []);
  assert.equal(heightsAt(data!.heightGrids![0], 0)[1], Math.fround(0.9), 'amplitude 0: the mean level');
  // The heights-only file is no currents data: its metadata and file name stay out.
  const utcef = loadUtcefDir(dir)!;
  assert.deepEqual([utcef.title, utcef.files], ['Currents', ['a.utcef']]);
});

test('startup: a height grid file that also has currents (invalid) keeps them', () => {
  const doc = gridDoc((d) => (d.dataset = currentsDoc().dataset));
  assert.equal(loadUtcefDir(dirOf({ 'a.utcef': JSON.stringify(doc) }))!.currentStations.length, 1);
});

test('store: a member that does not match its declaration is left out with the reason', () => {
  const size = Buffer.byteLength(JSON.stringify(gridDoc()));
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ size_bytes: size + 1 }, /declared/],
    [{ size_bytes: size - 1 }, /larger than/],
    [{ sha256: 'ab' }, /sha256/],
    [{ name: 'other.json' }, /no member 'other.json'/],
    [{ size_bytes: 2 ** 40 }, /too large/],
  ];
  for (const [entry, reason] of cases) {
    const { data, warned } = stored(dirOf({ 'a.utcef': combined(gridDoc(), entry) }));
    assert.equal(data, null);
    assert.match(warned, reason);
  }
});

test('container: the size limit holds for compressed and for stored members', () => {
  const zip = makeZip({ 'a.json': '[1,2,3]' });
  const stored = makeZip({ 'a.json': '[1,2,3]' }, false);
  for (const buf of [zip, stored]) {
    assert.equal(readUtcefMember(buf, 'a.json', 7).toString(), '[1,2,3]');
    assert.throws(() => readUtcefMember(buf, 'a.json', 6), /larger than/);
  }
});

test('store: a file replaced since it was noted is left out', () => {
  const dir = dirOf({ 'a.utcef': combined() });
  const refs = loadUtcefDir(dir)!.heightGrids!;
  const warnings = console.warn;
  console.warn = () => {};
  try {
    assert.equal(loadWaterLevelStore(dir, '', [{ ...refs[0], sig: '1:1' }]), null);
  } finally {
    console.warn = warnings;
  }
});

test('parse: a grid an engine must reject', () => {
  const cases: Array<[string, (d: any) => void, RegExp]> = [
    ['content', (d) => (d.metadata.content = 'x'), /not a height grid/],
    ['major version', (d) => (d.metadata.schema_version = '2.0.0'), /schema_version/],
    ['no datum', (d) => delete d.metadata.vertical.chart_datum, /chart_datum/],
    ['no vertical', (d) => delete d.metadata.vertical, /chart_datum/],
    ['datum not allowed', (d) => (d.metadata.vertical.chart_datum = 'MLWS'), /chart_datum/],
    ['no method', (d) => delete d.metadata.vertical.datum_method, /datum_method/],
    ['method not for LAT', (d) => (d.metadata.vertical.datum_method = 'model_mdt'), /datum_method/],
    ['height unit', (d) => (d.height_grid.units.height = 'feet'), /units/],
    ['no units', (d) => delete d.height_grid.units, /units/],
    ['amplitude unit', (d) => (d.height_grid.units.amplitude = 'meters'), /units/],
    ['lengths', (d) => d.height_grid.j.pop(), /j is missing or has the wrong length/],
    ['outside the lattice', (d) => (d.height_grid.i[1] = 3), /i has an invalid value/],
    ['twice', (d) => ((d.height_grid.i[1] = 0), (d.height_grid.j[1] = 0)), /twice/],
    ['no nodes', (d) => (d.height_grid.i = []), /no nodes/],
    ['lattice size', (d) => ((d.height_grid.grid.nx = 30000), (d.height_grid.grid.ny = 3000)), /grid/],
    ['phase', (d) => (d.height_grid.constituents.M2.phase_g[0] = 3600), /phase_g/],
    ['NaN amplitude', (d) => (d.height_grid.constituents.M2.amplitude[0] = null), /amplitude/],
    ['mean level', (d) => delete d.height_grid.mean_sea_level, /mean_sea_level/],
    ['flags', (d) => (d.height_grid.flags = [1]), /flags/],
    ['datum_source without sources', (d) => (d.height_grid.datum_source = [0, 0]), /datum_source/],
  ];
  for (const [what, edit, reason] of cases) assert.throws(() => parseHeightGrid(JSON.stringify(gridDoc(edit)), 'g', []), reason, what);
});

test('parse: unknown constituents are reported, and refuse the grid above 2 mm together', () => {
  const withUnknown = (a: number, b: number) =>
    JSON.stringify(
      gridDoc((d) => {
        d.height_grid.constituents.XX1 = { amplitude: [0, a], phase_g: [0, 0] };
        d.height_grid.constituents.XX2 = { amplitude: [0, b], phase_g: [0, 0] };
      }),
    );
  const warnings: string[] = [];
  const grid = parseHeightGrid(withUnknown(1, 1), 'g', warnings);
  assert.deepEqual(
    grid.constituents.map((c) => c.name),
    ['M2'],
  );
  assert.match(warnings.join(), /XX1, XX2, together up to 2\.0 mm/);
  assert.throws(() => parseHeightGrid(withUnknown(1, 2), 'g', []), /3\.0 mm/);
});

test('parse: several datum surfaces in one grid', () => {
  const mixed = (methods: string[], method?: string, source = [0, 1]) =>
    JSON.stringify(
      gridDoc((d) => {
        d.metadata.vertical = {
          chart_datum: 'LAT',
          datum_sources: methods.map((m) => ({ note: m, datum_method: m })),
          datum_method: method,
        };
        d.height_grid.datum_source = source;
      }),
    );
  const two = parseHeightGrid(mixed(['official_grid', 'tide_model_grid']), 'g', []);
  assert.deepEqual([[...two.datumSource!], two.datum.eligible, two.datum.method], [[0, 1], true, null]);
  assert.equal(parseHeightGrid(mixed(['official_grid', 'official_grid'], 'official_grid'), 'g', []).datum.method, 'official_grid');
  assert.throws(() => parseHeightGrid(mixed(['official_grid', 'tide_model_grid'], 'official_grid'), 'g', []), /agree/);
  assert.throws(() => parseHeightGrid(mixed(['official_grid', 'raw']), 'g', []), /'raw'/);
  assert.throws(() => parseHeightGrid(mixed(['official_grid', 'tide_model_grid'], undefined, [0, 2]), 'g', []), /datum_source/);
});

test('holder: loads on the first get(), reloads when a UTCEF file with a grid changes, and forgets a removed one', async () => {
  const dir = dirOf({ 'b.utcef': JSON.stringify(currentsDoc()) });
  const utcef = createUtcefSource(dir, 0);
  let loads = 0;
  let clock = 0;
  let reloads = 0;
  const holder = createWaterLevelHolder(
    dir,
    '',
    async () => ({ loadWaterLevelStore: (...a: Parameters<typeof loadWaterLevelStore>) => (loads++, loadWaterLevelStore(...a)) }),
    () => clock,
    () => reloads++,
    () => utcef.get()?.heightGrids ?? [],
  );
  assert.equal(await holder.get(), null);
  assert.equal(loads, 0, 'no grid, no waterlevel/ folder: the store is not even imported');

  fs.writeFileSync(path.join(dir, 'a.utcef'), combined());
  const first = await holder.get();
  assert.equal(first!.heightGrids!.length, 1);
  assert.equal(await holder.get(), first);
  assert.deepEqual([loads, reloads], [1, 1], 'kept, and the new data was reported');

  fs.writeFileSync(path.join(dir, 'a.utcef'), combined(gridDoc((d) => (d.height_grid.mean_sea_level = [1501, 90]))));
  clock += WATER_LEVEL_CHECK_MS;
  const second = await holder.get();
  assert.equal(second!.heightGrids![0].meanLevel[0], Math.fround(1.501));
  assert.deepEqual([loads, reloads], [2, 2]);

  fs.rmSync(path.join(dir, 'a.utcef'));
  assert.equal(await holder.get(), null);
  assert.deepEqual([loads, reloads], [2, 3]);
});
