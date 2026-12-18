// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** Datum per water-level file (8b): manifest / R1 tag, separation grids, series per served datum. All synthetic. */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { loadWaterLevelDir, waterLevelAt, waterLevelGroups } from '../dist/gribwaterlevel.js';
import type { ManifestInstall } from '../dist/manifest.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { ROOT, T0, fld } from './grid-testutil.js';

/** A water-level field (discipline 10, category 3, parameter 1) on an n x n grid at `d` degrees from (52.9, 4.9). */
function level(value: number | number[], opts: { n?: number; d?: number; h?: number } = {}): EncodeField {
  const n = opts.n ?? 5;
  const f = fld(1, 0, 52.9, 4.9, opts.d ?? 0.1, n, opts.h ?? 0);
  return { ...f, category: 3, decScale: 3, values: Array.isArray(value) ? value : new Array(n * n).fill(value) };
}

/** A `waterlevel/` folder with the given files (paths relative to it, subfolders created). */
function wlDir(files: Record<string, EncodeField[]>): string {
  const dir = path.join(fs.mkdtempSync(path.join(ROOT, 'wl-')), 'waterlevel');
  for (const [rel, fields] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, encodeGrib2File(fields));
  }
  return dir;
}

const HASH = '0123456789ab';
const SEP = `datum/src-1/B_sep_native_lat_${HASH}.grb2`;

function waterInstall(file: string, extra: Partial<ManifestInstall> = {}): ManifestInstall {
  return {
    id: `wl:${file}`,
    catalogSourceId: 'wl',
    type: 'grib2-waterlevel',
    files: [`waterlevel/${file}`],
    size_bytes: 1,
    downloaded_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

function sepInstall(file: string, extra: Partial<ManifestInstall> = {}): ManifestInstall {
  return {
    id: `sep:${file}`,
    catalogSourceId: 'sep',
    type: 'grib2-datum-separation',
    files: [`waterlevel/${file}`],
    size_bytes: 1,
    downloaded_at: '2026-01-01T00:00:00Z',
    regionId: 'B',
    fromDatum: 'model_native',
    toDatum: 'lat',
    datumMethod: 'official_grid',
    ...extra,
  };
}

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 2e-3, `${a} vs ${b}`);

test('a model-native file with a matching separation grid is served as lat: values = level + separation, NaN stays NaN', () => {
  const wl = Array.from({ length: 25 }, (_, k) => 1 + 0.01 * k);
  wl[3] = NaN;
  const sep = new Array<number>(25).fill(0.5);
  sep[7] = NaN;
  const dir = wlDir({ 'B/B_wl_native.grb2': [level(wl)], [SEP]: [level(sep)] });
  const data = loadWaterLevelDir(dir, {
    installs: [waterInstall('B/B_wl_native.grb2', { verticalDatum: 'model_native', datumMethod: 'raw' }), sepInstall(SEP)],
  })!;
  assert.deepEqual(data.files, ['B/B_wl_native.grb2'], 'the separation grid is not a water-level file');
  assert.deepEqual(data.datumGrids, [SEP]);
  const [series] = data.series;
  assert.equal(series.datum.eligible, true);
  assert.equal(series.datum.servedDatum, 'lat');
  assert.equal(series.datum.s100VerticalDatum, 23);
  assert.equal(series.datum.fileDatum, 'model_native');
  assert.equal(series.datum.method, 'raw');
  assert.deepEqual(series.datum.via, { toDatum: 'lat', grid: SEP });
  const v = series.slots[0].values;
  assert.ok(v instanceof Float32Array);
  for (let k = 0; k < 25; k++) {
    if (k === 3 || k === 7) assert.ok(Number.isNaN(v[k]), `node ${k}`);
    else near(v[k], wl[k] + 0.5);
  }
  assert.deepEqual(
    waterLevelGroups(data).map((g) => [g.verticalDatum, g.series.length]),
    [[23, 1]],
  );
  near(waterLevelAt(data, 52.9, 5.0, T0)!, wl[1] + 0.5);
});

test('a hand-dropped grid known only from its name (no manifest) is applied, method null', () => {
  const dir = wlDir({ 'B_wl_native.grb2': [level(1)], [SEP]: [level(0.5)] });
  const data = loadWaterLevelDir(dir)!;
  const d = data.series[0].datum;
  assert.equal(d.eligible, true);
  assert.equal(d.servedDatum, 'lat');
  assert.deepEqual(d.via, { toDatum: 'lat', grid: SEP });
  near(data.series[0].slots[0].values[0], 1.5);
});

test('a pre-8b grid install (no datumMethod, fromDatum, toDatum or regionId) takes its metadata from the file name and is applied', () => {
  const dir = wlDir({ 'B/B_wl_native.grb2': [level(1)], [SEP]: [level(0.5)] });
  const old = sepInstall(SEP);
  delete old.datumMethod;
  delete old.fromDatum;
  delete old.toDatum;
  delete old.regionId;
  const data = loadWaterLevelDir(dir, { installs: [old] })!;
  assert.equal(data.series[0].datum.eligible, true);
  assert.equal(data.series[0].datum.via!.grid, SEP);
  near(data.series[0].slots[0].values[0], 1.5);
});

test('a grid whose recorded method is raw or unknown is refused with a reason', () => {
  const dir = wlDir({ 'B/B_wl_native.grb2': [level(1)], [SEP]: [level(0.5)] });
  for (const m of ['raw', 'magic']) {
    const data = loadWaterLevelDir(dir, { installs: [sepInstall(SEP, { datumMethod: m })] })!;
    assert.equal(data.series[0].datum.eligible, false);
    assert.match(data.series[0].datum.reason!, new RegExp(`datum_method '${m}'`));
    near(data.series[0].slots[0].values[0], 1);
  }
});

test('a separation grid on another grid geometry is refused, not applied, with the reason', () => {
  const dir = wlDir({ 'B/B_wl_native.grb2': [level(1)], [SEP]: [level(0.5, { d: 0.2 })] });
  const data = loadWaterLevelDir(dir, { installs: [sepInstall(SEP)] })!;
  const s = data.series[0];
  assert.equal(s.datum.eligible, false);
  assert.equal(s.datum.reason, 'separation grid does not match the water-level grid');
  assert.equal(s.datum.via, undefined);
  near(s.slots[0].values[0], 1);
  assert.deepEqual(waterLevelGroups(data), []);
});

test('no separation grid: a model-native file is not eligible (the direct rule)', () => {
  const data = loadWaterLevelDir(wlDir({ 'B_wl_native.grb2': [level(1)] }))!;
  assert.equal(data.series[0].datum.eligible, false);
  assert.match(data.series[0].datum.reason!, /router-data#28/);
  assert.deepEqual(waterLevelGroups(data), []);
});

test('a grid of another region or another from-datum is not a candidate', () => {
  const dir = wlDir({ 'B_wl_native.grb2': [level(1)], [SEP]: [level(0.5)] });
  const otherRegion = loadWaterLevelDir(dir, { installs: [sepInstall(SEP, { regionId: 'Z' })] })!;
  assert.equal(otherRegion.series[0].datum.eligible, false);
  assert.match(otherRegion.series[0].datum.reason!, /router-data#28/, 'not a candidate: the direct reason');
  const otherFrom = loadWaterLevelDir(dir, { installs: [sepInstall(SEP, { fromDatum: 'msl', toDatum: 'lat' })] })!;
  assert.equal(otherFrom.series[0].datum.eligible, false);
});

test('a missing, unknown or contradicting datum is refused and never defaulted', () => {
  const dir = wlDir({
    'plain.grb2': [level(1)],
    'X_wl_zzz.grb2': [level(1)],
    'C/C_wl_lat_2026010100_f000.grb2': [level(1)],
  });
  const data = loadWaterLevelDir(dir, {
    installs: [waterInstall('C/C_wl_lat_2026010100_f000.grb2', { verticalDatum: 'msl', datumMethod: 'model_mdt' })],
  })!;
  const byFile = (f: string) => data.series.find((s) => s.files.includes(f))!.datum;
  assert.equal(byFile('plain.grb2').eligible, false);
  assert.equal(byFile('plain.grb2').fileDatum, null);
  assert.match(byFile('plain.grb2').reason!, /vertical datum unknown/);
  assert.match(byFile('X_wl_zzz.grb2').reason!, /unknown datum tag 'zzz'/);
  assert.equal(byFile('C/C_wl_lat_2026010100_f000.grb2').eligible, false);
  assert.match(byFile('C/C_wl_lat_2026010100_f000.grb2').reason!, /disagrees with the manifest/);
  assert.ok(data.warnings.some((w) => w.includes('disagrees')));
  assert.deepEqual(waterLevelGroups(data), []);
  // They are still loaded and reported, only refused.
  assert.equal(data.files.length, 3);
});

test('msl and lat pass through unchanged, each in its own series on the same grid; one group per S-100 datum', () => {
  const dir = wlDir({
    'A/A_wl_lat_2026010100_f000.grb2': [level(1.25)],
    'M/M_wl_msl.grb2': [level(-0.75)],
    'U/U_wl_lat.grb2': [level(2.5, { h: 1 })],
  });
  const data = loadWaterLevelDir(dir)!;
  assert.equal(data.series.length, 2, 'lat and msl on one geometry never share a series');
  const lat = data.series.find((s) => s.datum.servedDatum === 'lat')!;
  const msl = data.series.find((s) => s.datum.servedDatum === 'msl')!;
  assert.deepEqual(lat.files, ['A/A_wl_lat_2026010100_f000.grb2', 'U/U_wl_lat.grb2']);
  assert.deepEqual(
    lat.slots.map((s) => s.time - T0),
    [0, 3600_000],
  );
  near(lat.slots[0].values[0], 1.25);
  near(msl.slots[0].values[0], -0.75);
  assert.equal(lat.datum.via, undefined);
  assert.deepEqual(
    waterLevelGroups(data).map((g) => [g.verticalDatum, g.series.length]),
    [
      [23, 1],
      [3, 1],
    ],
  );
  // Ordered by the first series of each group (file name order at equal resolution).
});

test('several water-level files share one separation grid, which is read and parsed once', () => {
  const dir = wlDir({
    'B/B_wl_native_f000.grb2': [level(1, { h: 0 })],
    'B/B_wl_native_f001.grb2': [level(2, { h: 1 })],
    'B/B_wl_native_f002.grb2': [level(3, { h: 2 })],
    [SEP]: [level(0.25)],
  });
  const reads: string[] = [];
  const data = loadWaterLevelDir(dir, {
    installs: [sepInstall(SEP)],
    readFile: (p) => {
      reads.push(path.relative(dir, p).split(path.sep).join('/'));
      return fs.readFileSync(p);
    },
  })!;
  assert.equal(reads.filter((r) => r === SEP).length, 1);
  assert.equal(data.series.length, 1);
  assert.equal(data.series[0].slots.length, 3);
  near(data.series[0].slots[2].values[4], 3.25);
});

test('nothing under waterlevel/datum/ is ever loaded as water level (any case), even though it decodes as a level field', () => {
  const only = wlDir({ [SEP]: [level(0.5)], 'Datum/other/x.grb2': [level(9)] });
  assert.equal(loadWaterLevelDir(only), null);
  const dir = wlDir({ 'A_wl_lat.grb2': [level(1)], [SEP]: [level(0.5)], 'DATUM/y/Q_sep_native_lat_ffffffffffff.grb2': [level(7)] });
  const data = loadWaterLevelDir(dir)!;
  assert.deepEqual(data.files, ['A_wl_lat.grb2']);
  assert.equal(data.series.length, 1);
  assert.equal(data.series[0].slots.length, 1);
  near(data.series[0].slots[0].values[0], 1);
});

test('an unparseable separation file is ignored with a warning', () => {
  const dir = wlDir({ 'A_wl_lat.grb2': [level(1)], 'datum/s/whatever.grb2': [level(0.5)] });
  const data = loadWaterLevelDir(dir)!;
  assert.ok(
    data.warnings.some((w) => w.startsWith('datum/s/whatever.grb2') && w.includes('ignored')),
    data.warnings.join('\n'),
  );
});

test('two usable grids for one target datum: the one in datumDeps wins, else the lexically last name', () => {
  const g1 = `datum/s-a/B_sep_native_lat_${'1'.repeat(12)}.grb2`;
  const g2 = `datum/s-b/B_sep_native_lat_${'2'.repeat(12)}.grb2`;
  const dir = wlDir({ 'B/B_wl_native.grb2': [level(1)], [g1]: [level(0.1)], [g2]: [level(0.2)] });
  const meta = { verticalDatum: 'model_native', datumMethod: 'raw' };
  const sep = [sepInstall(g1), sepInstall(g2)];
  const last = loadWaterLevelDir(dir, { installs: [waterInstall('B/B_wl_native.grb2', meta), ...sep] })!;
  assert.equal(last.series[0].datum.via!.grid, g2);
  near(last.series[0].slots[0].values[0], 1.2);
  const pinned = loadWaterLevelDir(dir, { installs: [waterInstall('B/B_wl_native.grb2', { ...meta, datumDeps: [`sep:${g1}`] }), ...sep] })!;
  assert.equal(pinned.series[0].datum.via!.grid, g1);
  near(pinned.series[0].slots[0].values[0], 1.1);
});

test('groups are ordered by the served datum (lat, mllw, msl), not by grid resolution or load order', () => {
  // The MSL file has the finest grid and the lexically first name: it must still come after the LAT and MLLW groups.
  const dir = wlDir({
    'A_wl_msl.grb2': [level(1, { n: 9, d: 0.05 })],
    'B_wl_mllw.grb2': [level(2, { n: 5, d: 0.1 })],
    'C_wl_lat.grb2': [level(3, { n: 5, d: 0.2 })],
  });
  const data = loadWaterLevelDir(dir)!;
  assert.deepEqual(
    waterLevelGroups(data).map((g) => g.verticalDatum),
    [23, 12, 3],
  );
  assert.deepEqual(
    data.groups.map((g) => g.series.map((s) => s.datum.servedDatum)),
    [['lat'], ['mllw'], ['msl']],
  );
});

test('fileSigs: size:mtime of every water-level file and separation grid that was read, as loaded', () => {
  const dir = wlDir({ 'B/B_wl_native.grb2': [level(1)], 'A_wl_lat.grb2': [level(2)], [SEP]: [level(0.5)] });
  const data = loadWaterLevelDir(dir, {
    installs: [waterInstall('B/B_wl_native.grb2', { verticalDatum: 'model_native', datumMethod: 'raw' }), sepInstall(SEP)],
  })!;
  assert.deepEqual([...data.fileSigs.keys()].sort(), ['A_wl_lat.grb2', 'B/B_wl_native.grb2', SEP]);
  const st = fs.statSync(path.join(dir, SEP));
  assert.equal(data.fileSigs.get(SEP), `${st.size}:${st.mtimeMs}`);
  fs.utimesSync(path.join(dir, SEP), new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  assert.equal(data.fileSigs.get(SEP), `${st.size}:${st.mtimeMs}`, 'the signature is the one recorded at load, not the live disk');
});

test('a water-level file replaced during the read is re-read; one that keeps changing gets an unstable signature', () => {
  const dir = wlDir({ 'A_wl_lat.grb2': [level(1)] });
  const abs = path.join(dir, 'A_wl_lat.grb2');
  const bump = (v: number, mtime: number): void => {
    fs.writeFileSync(abs, encodeGrib2File([level(v)]));
    fs.utimesSync(abs, mtime, mtime);
  };
  // Replaced once during the first read: read again, the signature describes the new bytes.
  let reads = 0;
  const once = loadWaterLevelDir(dir, {
    readFile: (p) => {
      const buf = fs.readFileSync(p);
      if (++reads === 1) bump(2, 1_700_000_000);
      return buf;
    },
  })!;
  assert.equal(reads, 2);
  near(once.series[0].slots[0].values[0], 2);
  const st = fs.statSync(abs);
  assert.equal(once.fileSigs.get('A_wl_lat.grb2'), `${st.size}:${st.mtimeMs}`);
  // Replaced during every read: the last bytes are used, the signature can never equal a real one.
  let n = 0;
  const always = loadWaterLevelDir(dir, {
    readFile: (p) => {
      const buf = fs.readFileSync(p);
      bump(3 + n, 1_700_000_100 + n++);
      return buf;
    },
  })!;
  assert.ok(always.fileSigs.get('A_wl_lat.grb2')!.startsWith('unstable:'), String(always.fileSigs.get('A_wl_lat.grb2')));
});
