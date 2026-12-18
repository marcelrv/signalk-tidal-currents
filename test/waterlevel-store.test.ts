// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/** The lazy water-level holder and /coverage over real water-level files (8b). All synthetic. */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { ApiState, handleCoverage, registerS100Routes } from '../dist/api.js';
import { BboxWrap, parseBboxWrap } from '../dist/bbox.js';
import { CoverageDto } from '../dist/currentsS100Api.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadWaterLevelDir, waterLevelGroups } from '../dist/gribwaterlevel.js';
import { writeManifestAtomic } from '../dist/manifest.js';
import { waterLevelSourceEtag, waterLevelSourcesOf } from '../dist/s100Coverage.js';
import { WATER_LEVEL_CHECK_MS, createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { loadWaterLevelStore } from '../dist/waterLevelStore.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { ROOT, T0, fld, gribDirOf, uvFields } from './grid-testutil.js';

function level(value: number | number[], opts: { n?: number; d?: number; h?: number; la1?: number; ref?: number } = {}): EncodeField {
  const n = opts.n ?? 5;
  const f = fld(1, 0, opts.la1 ?? 52.9, 4.9, opts.d ?? 0.1, n, opts.h ?? 0, opts.ref ?? T0);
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
      install('cur-wl:B:forecast', 'grib2-waterlevel', 'B/B_wl_native.grb2', {
        verticalDatum: 'model_native',
        datumMethod: 'raw',
        regionId: 'B',
      }),
      install('sep-grids:B_native_to_lat', 'grib2-datum-separation', SEP, {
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
  const native = wl.find((s) => s.id === 'cur-wl:B:forecast')!;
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

test('coverage: with water level only (no current data) the default and waterLevel answer 200, quantity=current answers 503', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  const state: ApiState = { data: null, error: null, waterLevel: createWaterLevelHolder(dataDir, manifestPath) };
  const dflt = await coverage(state, { bbox: BOX });
  assert.equal(dflt.code, 200, JSON.stringify(dflt.body));
  assert.equal(dflt.body.sources.length, 1);
  assert.equal((await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).code, 200);
  assert.equal((await coverage(state, { bbox: BOX, quantity: 'current' })).code, 503);
  const bare: ApiState = { data: null, error: null };
  assert.equal((await coverage(bare, { bbox: BOX })).code, 503);
});

test('coverage: a data change is picked up by invalidate() or, with no wait, by the throttled folder check; a land-only box lists nothing', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(new Array(25).fill(NaN))] });
  let t = 1_000_000;
  const state = stateWith(dataDir, manifestPath);
  state.waterLevel = createWaterLevelHolder(dataDir, manifestPath, undefined, () => t);
  const sources = async () => ((await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto).sources;
  assert.deepEqual(await sources(), []);
  fs.writeFileSync(path.join(dataDir, 'waterlevel', 'A_wl_lat.grb2'), encodeGrib2File([level(1)]));
  assert.deepEqual(await sources(), [], 'kept until the check interval has passed or invalidate()');
  state.waterLevel.invalidate();
  assert.equal((await sources()).length, 1);
  // A file replaced by hand (different size) is seen once the interval has passed, with no invalidate().
  fs.writeFileSync(path.join(dataDir, 'waterlevel', 'A_wl_lat.grb2'), encodeGrib2File([level(1), level(2, { h: 1 })]));
  assert.equal((await sources())[0].time.count, 1, 'inside the interval');
  t += WATER_LEVEL_CHECK_MS;
  assert.equal((await sources())[0].time.count, 2);
  // A file dropped into a folder that held nothing is seen too (a null result is not kept forever).
  const empty = fs.mkdtempSync(path.join(ROOT, 'wd-'));
  fs.mkdirSync(path.join(empty, 'waterlevel'));
  let t2 = 5;
  const h2 = createWaterLevelHolder(empty, '', undefined, () => t2);
  assert.equal(await h2.get(), null);
  fs.writeFileSync(path.join(empty, 'waterlevel', 'B_wl_lat.grb2'), encodeGrib2File([level(1)]));
  t2 += WATER_LEVEL_CHECK_MS;
  assert.ok(await h2.get());
});

test('loadWaterLevelDir without installs still works on a store folder', () => {
  const { dataDir } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  assert.ok(loadWaterLevelDir(path.join(dataDir, 'waterlevel')));
});

// ── review items ──

test('a water-level load failure never breaks /coverage for currents (logged once)', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  const state = stateWith(dataDir, manifestPath);
  state.waterLevel = createWaterLevelHolder(dataDir, manifestPath, async () => {
    throw new Error('store import failed');
  });
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => void warnings.push(a.join(' '));
  try {
    for (let k = 0; k < 2; k++) {
      const r = await coverage(state, { bbox: BOX });
      assert.equal(r.code, 200, JSON.stringify(r.body));
      assert.ok(r.body.sources.length > 0 && r.body.sources.every((x: any) => x.quantity === 'current'));
    }
    assert.equal((await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).code, 200);
  } finally {
    console.warn = orig;
  }
  assert.equal(warnings.filter((w) => w.includes('store import failed')).length, 1, warnings.join('\n'));
});

test('a damaged manifest (non-string file entries, odd field types) does not stop the loader', () => {
  const dir = path.join(dataDirOf({ 'A_wl_lat.grb2': [level(1)] }).dataDir, 'waterlevel');
  const bad: any[] = [
    { id: 'x', type: 'grib2-waterlevel', files: [5, null] },
    { id: 'y', type: 'grib2-waterlevel', files: 'A_wl_lat.grb2' },
    null,
    7,
    { id: 'z', type: 'grib2-waterlevel', files: ['waterlevel/A_wl_lat.grb2'], verticalDatum: 3, datumDeps: 'q' },
  ];
  const data = loadWaterLevelDir(dir, { installs: bad })!;
  assert.equal(data.series[0].datum.servedDatum, 'lat');
});

test('/coverage after stop: the plugin stopping during the water-level load answers 503', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  let running = true;
  const state = stateWith(dataDir, manifestPath);
  state.waterLevel = createWaterLevelHolder(dataDir, manifestPath, async () => {
    running = false;
    return { loadWaterLevelStore };
  });
  const r = await new Promise<{ code: number; body: any }>((resolve) => {
    let code = 200;
    const res: any = {
      status(c: number) {
        code = c;
        return res;
      },
      json(body: unknown) {
        resolve({ code, body: JSON.parse(JSON.stringify(body)) });
      },
    };
    void handleCoverage(state, { query: { bbox: BOX }, params: {} } as any, res, () => running);
  });
  assert.equal(r.code, 503);
  assert.match(r.body.error, /not running/);
});

test('invalidate() during an in-flight load: the stale result is not kept, the next get() loads afresh', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const holder = createWaterLevelHolder(dataDir, manifestPath, async () => {
    if (++calls === 1) await gate;
    return { loadWaterLevelStore };
  });
  const first = holder.get();
  holder.invalidate();
  const second = await holder.get();
  release();
  const firstResult = await first;
  assert.equal(calls, 2);
  assert.ok(second && firstResult && second !== firstResult);
  assert.equal(await holder.get(), second, 'the result of the later load is the kept one');
});

test('nodesInBox: a series is not omitted because its first slot is NaN in the box; a not-eligible series keeps a mask of any slot', async () => {
  const nan = new Array<number>(25).fill(NaN);
  const some = new Array<number>(25).fill(NaN);
  some[12] = 1;
  some[13] = 1;
  const { dataDir, manifestPath } = dataDirOf({
    'A/A_wl_lat_f000.grb2': [level(nan, { h: 0 }), level(some, { h: 1 })],
    'U/plain_f000.grb2': [level(nan, { h: 0 }), level(some, { h: 1 })],
  });
  const state = stateWith(dataDir, manifestPath);
  const c = (await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto;
  assert.equal(c.sources.length, 2);
  for (const src of c.sources) assert.equal(src.nodesInBox, 2, src.id);
  assert.deepEqual(c.sources.map((x) => x.s104Eligible).sort(), [false, true]);
  const data = (await state.waterLevel!.get())!;
  const ineligible = data.series.find((x) => !x.datum.eligible)!;
  assert.ok(ineligible.valuedMask, 'mask kept');
  assert.ok(
    ineligible.slots.every((sl) => sl.values.length === 0),
    'values dropped',
  );
  assert.equal(ineligible.slots.length, 2, 'times kept');
  const eligible = data.series.find((x) => x.datum.eligible)!;
  assert.equal(eligible.valuedMask, undefined);
  assert.equal(eligible.slots[0].values.length, 25);
  // The plain loader keeps everything unless asked to compact.
  const full = loadWaterLevelDir(path.join(dataDir, 'waterlevel'))!;
  assert.ok(full.series.every((x) => x.slots.every((sl) => sl.values.length === 25)));
});

test('source ids: the install id when there is one (suffixed when it yields several series), wl:<file> for orphans; box does not move them', async () => {
  const { dataDir, manifestPath } = dataDirOf(
    {
      'B/B_wl_native_f000.grb2': [level(1)],
      'B/B_wl_native_f001.grb2': [level(2, { n: 5, d: 0.2 })],
      'O/O_wl_msl.grb2': [level(3)],
    },
    [
      {
        ...install('cur-wl:B:forecast', 'grib2-waterlevel', 'B/B_wl_native_f000.grb2', {
          verticalDatum: 'model_native',
          datumMethod: 'raw',
        }),
        files: ['waterlevel/B/B_wl_native_f000.grb2', 'waterlevel/B/B_wl_native_f001.grb2'],
      },
    ],
  );
  const state = stateWith(dataDir, manifestPath);
  const all = (await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto;
  const ids = all.sources.map((x) => x.id).sort();
  assert.equal(ids.length, 3);
  assert.ok(ids.includes('wl:O/O_wl_msl.grb2'), ids.join());
  const mine = ids.filter((i) => i.startsWith('cur-wl:B:forecast'));
  assert.equal(mine.length, 2);
  assert.ok(
    mine.every((i) => i.includes('@model_native:')),
    mine.join(),
  );
  // A smaller box that only reaches the fine grid keeps its id.
  const small = (await coverage(state, { bbox: '4.9,52.9,5.0,53.0', quantity: 'waterLevel' })).body as CoverageDto;
  for (const src of small.sources) assert.ok(ids.includes(src.id), src.id);
});

test('ETag and lastUpdated follow the applied separation grid; a direct series does not depend on it', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'B/B_wl_native.grb2': [level(1)], 'A_wl_lat.grb2': [level(1)], [SEP]: [level(0.5)] }, [
    install('cur-wl:B:forecast', 'grib2-waterlevel', 'B/B_wl_native.grb2', {
      verticalDatum: 'model_native',
      datumMethod: 'raw',
      regionId: 'B',
    }),
    install('sep-grids:B', 'grib2-datum-separation', SEP, {
      regionId: 'B',
      fromDatum: 'model_native',
      toDatum: 'lat',
      datumMethod: 'official_grid',
    }),
  ]);
  const read = async () => {
    const state = stateWith(dataDir, manifestPath);
    const c = (await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto;
    return { conv: c.sources.find((x) => x.id === 'cur-wl:B:forecast')!, direct: c.sources.find((x) => x.id.startsWith('wl:A_wl_lat'))! };
  };
  const before = await read();
  const sepFile = path.join(dataDir, 'waterlevel', SEP);
  fs.writeFileSync(sepFile, encodeGrib2File([level(0.75)]));
  fs.utimesSync(sepFile, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  const after = await read();
  assert.notEqual(after.conv.etag, before.conv.etag);
  assert.notEqual(after.conv.lastUpdated, before.conv.lastUpdated);
  assert.equal(after.direct.etag, before.direct.etag);
});

test('waterLevelGroups: direct before converted, then the finest grid, then the id', () => {
  const dir = path.join(
    dataDirOf({
      'B/B_wl_native.grb2': [level(1)],
      [SEP]: [level(0.5)],
      'A/A_wl_lat.grb2': [level(2, { n: 5, d: 0.2 })],
      'C/C_wl_lat.grb2': [level(3, { n: 5, d: 0.3 })],
    }).dataDir,
    'waterlevel',
  );
  const data = loadWaterLevelDir(dir, {
    installs: [
      install('wl-b', 'grib2-waterlevel', 'B/B_wl_native.grb2', {
        verticalDatum: 'model_native',
        datumMethod: 'raw',
        regionId: 'B',
      }) as any,
      install('sep-b', 'grib2-datum-separation', SEP, {
        regionId: 'B',
        fromDatum: 'model_native',
        toDatum: 'lat',
        datumMethod: 'official_grid',
      }) as any,
    ],
  })!;
  const [g] = waterLevelGroups(data);
  assert.equal(g.verticalDatum, 23);
  assert.deepEqual(
    g.series.map((x) => data.seriesIds.get(x)),
    ['wl:A/A_wl_lat.grb2', 'wl:C/C_wl_lat.grb2', 'wl-b'],
  );
});

test('a file named like a separation grid outside datum/ is skipped as water level with a warning', () => {
  const dir = path.join(
    dataDirOf({ 'A_wl_lat.grb2': [level(1)], [`X/B_sep_native_lat_${'c'.repeat(12)}.grb2`]: [level(9)] }).dataDir,
    'waterlevel',
  );
  const data = loadWaterLevelDir(dir)!;
  assert.deepEqual(data.files, ['A_wl_lat.grb2']);
  assert.ok(
    data.warnings.some((w) => w.startsWith('X/B_sep_native_lat_') && w.includes('not under datum/')),
    data.warnings.join('\n'),
  );
});

test('end to end: a downloaded name (tag + install with regionId) plus its grid install is converted', () => {
  const name = 'B/cur-wl_B_forecast_wl_native_2026010100_f000.grb2';
  const { dataDir } = dataDirOf({ [name]: [level(1)], [SEP]: [level(0.5)] });
  const data = loadWaterLevelDir(path.join(dataDir, 'waterlevel'), {
    installs: [
      install('cur-wl:B:forecast', 'grib2-waterlevel', name, {
        verticalDatum: 'model_native',
        datumMethod: 'raw',
        regionId: 'B',
        datumDeps: ['sep-grids:B'],
      }) as any,
      install('sep-grids:B', 'grib2-datum-separation', SEP, {
        regionId: 'B',
        fromDatum: 'model_native',
        toDatum: 'lat',
        datumMethod: 'official_grid',
      }) as any,
    ],
  })!;
  const d = data.series[0].datum;
  assert.equal(d.eligible, true);
  assert.equal(d.servedDatum, 'lat');
  assert.equal(data.seriesIds.get(data.series[0]), 'cur-wl:B:forecast');
  assert.ok(Math.abs(data.series[0].slots[0].values[0] - 1.5) < 2e-3);
});

test('a manifest datum with an unknown tag in the name is refused, with the reason', () => {
  const { dataDir } = dataDirOf({ 'Q/Q_wl_zzz.grb2': [level(1)] });
  const data = loadWaterLevelDir(path.join(dataDir, 'waterlevel'), {
    installs: [install('wl-q', 'grib2-waterlevel', 'Q/Q_wl_zzz.grb2', { verticalDatum: 'lat', datumMethod: 'official_grid' }) as any],
  })!;
  assert.equal(data.series[0].datum.eligible, false);
  assert.equal(data.series[0].datum.reason, "unknown datum tag 'zzz' in the file name (the manifest says 'lat')");
});

// ── CodeRabbit findings ──

test('overlapping _wl_ markers: a variant "wl" still gives the real datum tag', () => {
  const { dataDir } = dataDirOf({ 'A/cur_A_forecast_wl_wl_lat_2026121800_f000.grb2': [level(1)] });
  const data = loadWaterLevelDir(path.join(dataDir, 'waterlevel'))!;
  assert.equal(data.series[0].datum.servedDatum, 'lat');
  assert.equal(data.series[0].datum.eligible, true);
  // Genuinely unknown tags are still refused.
  const bad = dataDirOf({ 'A/cur_wl_wl_zzz_2026121800_f000.grb2': [level(1)] }).dataDir;
  assert.match(loadWaterLevelDir(path.join(bad, 'waterlevel'))!.series[0].datum.reason!, /unknown datum tag 'zzz'/);
});

test('a file listed by a separation-grid install is never read as water level, even outside datum/', () => {
  const stray = 'X/stray_grid.grb2';
  const { dataDir } = dataDirOf({ 'A_wl_lat.grb2': [level(1)], [stray]: [level(9)] });
  const data = loadWaterLevelDir(path.join(dataDir, 'waterlevel'), {
    installs: [install('sep-grids:X', 'grib2-datum-separation', stray, { fromDatum: 'model_native', toDatum: 'lat' }) as any],
  })!;
  assert.deepEqual(data.files, ['A_wl_lat.grb2']);
  assert.ok(
    data.warnings.some((w) => w.startsWith(stray) && w.includes('not under datum/')),
    data.warnings.join('\n'),
  );
});

test('a not-eligible series counts only the slots that survive the per-time dedup: an all-NaN newer cycle hides the older valued one', async () => {
  const some = new Array<number>(25).fill(NaN);
  some[12] = 1;
  const files = {
    'old_f006.grb2': [level(some, { ref: T0 - 6 * 3600_000, h: 6 })],
    'new_f000.grb2': [level(new Array(25).fill(NaN), { ref: T0, h: 0 })],
  };
  const { dataDir, manifestPath } = dataDirOf(files);
  const state = stateWith(dataDir, manifestPath);
  const c = (await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto;
  assert.deepEqual(c.sources, [], 'same as the non-compacted path');
  const full = loadWaterLevelDir(path.join(dataDir, 'waterlevel'))!;
  assert.equal(full.series.length, 1);
  assert.equal(full.series[0].slots.length, 1);
  assert.equal(full.series[0].slots[0].file, 'new_f000.grb2');
});

test('/coverage lists eligible sources in the waterLevelGroups order (direct before converted), the others after', async () => {
  const { dataDir, manifestPath } = dataDirOf(
    {
      'B/B_wl_native.grb2': [level(1)],
      [SEP]: [level(0.5)],
      'A/A_wl_lat.grb2': [level(2, { n: 5, d: 0.2 })],
      'Z/plain.grb2': [level(3)],
    },
    [
      install('cur-wl:B:forecast', 'grib2-waterlevel', 'B/B_wl_native.grb2', {
        verticalDatum: 'model_native',
        datumMethod: 'raw',
        regionId: 'B',
      }),
      install('sep-grids:B', 'grib2-datum-separation', SEP, {
        regionId: 'B',
        fromDatum: 'model_native',
        toDatum: 'lat',
        datumMethod: 'official_grid',
      }),
    ],
  );
  const state = stateWith(dataDir, manifestPath);
  const c = (await coverage(state, { bbox: BOX, quantity: 'waterLevel' })).body as CoverageDto;
  assert.deepEqual(
    c.sources.map((x) => x.id),
    ['wl:A/A_wl_lat.grb2', 'cur-wl:B:forecast', 'wl:Z/plain.grb2'],
  );
  const data = (await state.waterLevel!.get())!;
  assert.deepEqual(
    waterLevelGroups(data).flatMap((g) => g.series.map((x) => data.seriesIds.get(x))),
    ['wl:A/A_wl_lat.grb2', 'cur-wl:B:forecast'],
  );
  const lat = c.files.find((f) => f.product === 'S-104')!;
  assert.deepEqual(lat.sources, ['wl:A/A_wl_lat.grb2', 'cur-wl:B:forecast']);
});

test('source ETag and lastUpdated come from the load signatures: touching a file after the load changes neither', async () => {
  const { dataDir, manifestPath } = dataDirOf({ 'A_wl_lat.grb2': [level(1)] });
  const data = loadWaterLevelStore(dataDir, manifestPath)!;
  const box = parseBboxWrap(BOX) as BboxWrap;
  const before = waterLevelSourcesOf(data, box)[0];
  const file = path.join(dataDir, 'waterlevel', 'A_wl_lat.grb2');
  fs.writeFileSync(file, encodeGrib2File([level(2)]));
  fs.utimesSync(file, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  const same = waterLevelSourcesOf(data, box)[0];
  assert.equal(same.etag, before.etag);
  assert.equal(same.lastUpdated, before.lastUpdated);
  assert.equal(waterLevelSourceEtag(data, data.series[0]), before.etag, 'the one shared function');
  const reloaded = waterLevelSourcesOf(loadWaterLevelStore(dataDir, manifestPath)!, box)[0];
  assert.notEqual(reloaded.etag, before.etag);
  assert.notEqual(reloaded.lastUpdated, before.lastUpdated);
});
