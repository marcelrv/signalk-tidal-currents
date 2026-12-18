// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** The lazy water-level holder and /coverage over real water-level files (8b). All synthetic. */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { ApiState, registerS100Routes } from '../dist/api.js';
import { CoverageDto } from '../dist/currentsS100Api.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadWaterLevelDir, waterLevelGroups } from '../dist/gribwaterlevel.js';
import { writeManifestAtomic } from '../dist/manifest.js';
import { createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { loadWaterLevelStore } from '../dist/waterLevelStore.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { ROOT, fld, gribDirOf, uvFields } from './grid-testutil.js';

function level(value: number | number[], opts: { n?: number; d?: number; h?: number; la1?: number } = {}): EncodeField {
  const n = opts.n ?? 5;
  const f = fld(1, 0, opts.la1 ?? 52.9, 4.9, opts.d ?? 0.1, n, opts.h ?? 0);
  return { ...f, category: 3, decScale: 3, values: Array.isArray(value) ? value : new Array(n * n).fill(value) };
}

/** A data directory with `waterlevel/<files>` (and a manifest when given). */
function dataDirOf(files: Record<string, EncodeField[]>, installs: any[] = []): { dataDir: string; manifestPath: string } {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'wd-'));
  for (const [rel, fields] of Object.entries(files)) {
    const target = path.join(dataDir, 'waterlevel', rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, encodeGrib2File(fields));
  }
  const manifestPath = path.join(dataDir, 'install-manifest.json');
  writeManifestAtomic(manifestPath, { manifest_version: 1, installs });
  return { dataDir, manifestPath };
}

const install = (id: string, type: string, file: string, extra: Record<string, unknown>) => ({
  id,
  catalogSourceId: id.split(':')[0],
  type,
  files: [`waterlevel/${file}`],
  size_bytes: 1,
  downloaded_at: '2026-01-01T00:00:00Z',
  ...extra,
});

const SEP = `datum/s-1/B_sep_native_lat_${'a'.repeat(12)}.grb2`;
const BOX = '4.5,52.5,6,54';

// ── holder ──

test('holder: no waterlevel/ folder returns null and never imports the store', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'wd-'));
  let imports = 0;
  const holder = createWaterLevelHolder(dataDir, '', async () => {
    imports++;
    return { loadWaterLevelStore };
  });
  assert.equal(await holder.get(), null);
  assert.equal(await holder.get(), null);
  assert.equal(imports, 0);
});

test('holder: concurrent callers share one load, the result is kept, invalidate() reloads, a removed folder gives null', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  let loads = 0;
  const holder = createWaterLevelHolder(dataDir, manifestPath, async () => ({
    loadWaterLevelStore(d: string, m: string) {
      loads++;
      return loadWaterLevelStore(d, m);
    },
  }));
  const [a, b] = await Promise.all([holder.get(), holder.get()]);
  assert.ok(a && a === b);
  assert.equal(loads, 1);
  assert.equal(await holder.get(), a, 'kept');
  assert.equal(loads, 1);
  holder.invalidate();
  const c = await holder.get();
  assert.ok(c && c !== a);
  assert.equal(loads, 2);
  fs.rmSync(path.join(dataDir, 'waterlevel'), { recursive: true });
  assert.equal(await holder.get(), null);
});

test('holder: a failed load is not cached', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  let fail = true;
  const holder = createWaterLevelHolder(dataDir, manifestPath, async () => {
    if (fail) throw new Error('boom');
    return { loadWaterLevelStore };
  });
  await assert.rejects(holder.get(), /boom/);
  fail = false;
  assert.ok(await holder.get());
});

test('the loader modules are not imported statically by index.ts, api.ts or the holder', () => {
  const src = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src');
  for (const f of ['index.ts', 'api.ts', 'waterLevelHolder.ts']) {
    const code = fs.readFileSync(path.join(src, f), 'utf8');
    const stmts = code.match(/^\s*(?:import|export)\b[^;]*?from\s*['"][^'"]+['"]/gm) ?? [];
    for (const s of stmts) {
      if (/^\s*(?:import|export)\s+type\b/.test(s)) continue;
      assert.ok(!/waterLevelStore|gribwaterlevel/.test(s), `${f}: ${s.trim()}`);
    }
  }
});

// ── /coverage ──

function stateWith(dataDir: string, manifestPath: string): ApiState {
  return {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(gribDirOf({ 'a.grb2': uvFields(52.9, 4.9, 0.1, 5) }), 0),
    waterLevel: createWaterLevelHolder(dataDir, manifestPath),
  };
}

async function coverage(state: ApiState, query: Record<string, string>): Promise<{ code: number; body: any }> {
  const routes = new Map<string, (req: any, res: any) => void>();
  registerS100Routes({ get: (p, h) => routes.set(p, h) }, state);
  return new Promise((resolve) => {
    let code = 200;
    const res = {
      status(c: number) {
        code = c;
        return res;
      },
      json(body: unknown) {
        resolve({ code, body: JSON.parse(JSON.stringify(body)) });
      },
    };
    routes.get('/coverage')!({ query, params: {} }, res);
  });
}

test('coverage over real files: eligibility, served datum and S-104 grouping match the loader; converted level is eligible via lat', async () => {
  const { dataDir, manifestPath } = dataDirOf(
    {
      'A/A_wl_lat_2026010100_f000.grb2': [level(1)],
      'M/M_wl_msl.grb2': [level(2)],
      'B/B_wl_native.grb2': [level(3)],
      'X/plain.grb2': [level(4)],
      [SEP]: [level(0.5)],
    },
    [
      install('wl:B', 'grib2-waterlevel', 'B/B_wl_native.grb2', { verticalDatum: 'model_native', datumMethod: 'raw', regionId: 'B' }),
      install('sep:B', 'grib2-datum-separation', SEP, {
        regionId: 'B',
        fromDatum: 'model_native',
        toDatum: 'lat',
        datumMethod: 'official_grid',
      }),
    ],
  );
  const { code, body } = await coverage(stateWith(dataDir, manifestPath), { bbox: BOX, quantity: 'waterLevel' });
  assert.equal(code, 200, JSON.stringify(body));
  const c = body as CoverageDto;
  const wl = c.sources.filter((s) => s.quantity === 'waterLevel');
  assert.equal(wl.length, c.sources.length);
  const byFile = (f: string) => wl.find((s) => s.id === `wl:${f}`)!;
  const native = byFile('B/B_wl_native.grb2');
  assert.deepEqual(
    [native.datum, native.datumMethod, native.servedDatum, native.s100VerticalDatum, native.s104Eligible, native.datumValidated],
    ['model_native', 'raw', 'lat', 23, true, false],
  );
  assert.deepEqual(native.via, { toDatum: 'lat', grid: SEP });
  const msl = byFile('M/M_wl_msl.grb2');
  assert.deepEqual([msl.datum, msl.servedDatum, msl.s100VerticalDatum, msl.s104Eligible, msl.via], ['msl', 'msl', 3, true, undefined]);
  const plain = byFile('X/plain.grb2');
  assert.deepEqual([plain.datum, plain.servedDatum, plain.s104Eligible], [null, null, false]);
  assert.match(plain.notEligibleReason!, /vertical datum unknown/);
  assert.ok(!wl.some((s) => s.id.includes('sep_')), 'the separation grid is not a source');
  assert.equal(native.nodesInBox, 25);
  assert.equal(native.resolution!.dLon, 0.1);
  assert.equal(native.time.count, 1);
  // Same answer as the loader.
  const data = loadWaterLevelStore(dataDir, manifestPath)!;
  const groups = waterLevelGroups(data);
  const files = c.files.filter((f) => f.product === 'S-104').map((f) => [(f as any).verticalDatum, f.sources.length]);
  assert.deepEqual(
    files,
    groups.map((g) => [g.verticalDatum, g.series.length]),
  );
  assert.deepEqual(new Set(files.map((f) => f[0])), new Set([23, 3]));
  const lat = c.files.find((f) => f.product === 'S-104' && (f as any).verticalDatum === 23)!;
  assert.equal(lat.sources.length, 2, 'the direct lat file and the converted one share the lat file group');
  // Quantity "current" does not look at water level.
  const cur = (await coverage(stateWith(dataDir, manifestPath), { bbox: BOX, quantity: 'current' })).body as CoverageDto;
  assert.ok(cur.sources.every((s) => s.quantity === 'current'));
});

test('coverage: no waterlevel/ folder answers as before (no water-level sources); a box outside the data lists none', async () => {
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'wd-'));
  const none = (await coverage(stateWith(dataDir, ''), { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto;
  assert.deepEqual(none.sources, []);
  const { dataDir: d2, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  const far = (await coverage(stateWith(d2, manifestPath), { bbox: '100,10,101,11', quantity: 'waterLevel' })).body as CoverageDto;
  assert.deepEqual(far.sources, []);
});

test('coverage: with water level only (no current data) quantity waterLevel answers 200, the default and current answer 503', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  const state: ApiState = { data: null, error: null, waterLevel: createWaterLevelHolder(dataDir, manifestPath) };
  assert.equal((await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).code, 200);
  assert.equal((await coverage(state, { bbox: BOX, quantity: 'current' })).code, 503);
});

test('coverage: a data change (invalidate) is picked up; a land-only box lists nothing', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(new Array(25).fill(NaN))] });
  const state = stateWith(dataDir, manifestPath);
  assert.deepEqual(((await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto).sources, []);
  fs.writeFileSync(path.join(dataDir, 'waterlevel', 'A_wl_lat.grb2'), encodeGrib2File([level(1)]));
  assert.deepEqual(
    ((await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto).sources,
    [],
    'kept until invalidated',
  );
  state.waterLevel!.invalidate();
  assert.equal(((await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto).sources.length, 1);
});

test('loadWaterLevelDir without installs still works on a store folder', () => {
  const { dataDir } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  assert.ok(loadWaterLevelDir(path.join(dataDir, 'waterlevel')));
});
