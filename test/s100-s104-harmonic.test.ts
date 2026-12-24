// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Astronomical height grids (UTCEF 1.2.0 §5.4) as S-104 sources: `/coverage`, `/s104` and `s104Levels`, alone and together
 * with a forecast. Synthetic data; the expected heights come from `heightGrid.ts`, whose own values are checked against
 * router-data in `height-grid.test.ts`.
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { after, test } from 'node:test';

import type { ApiState } from '../dist/api.js';
import { BboxWrap, parseBboxWrap } from '../dist/bbox.js';
import { CurrentsApiError } from '../dist/currentsApi.js';
import { createS100Api } from '../dist/currentsS100Api.js';
import type { WaterLevelData } from '../dist/gribwaterlevel.js';
import { levelDataAt } from '../dist/harmonicLevel.js';
import { heightsAt, parseHeightGrid } from '../dist/heightGrid.js';
import pluginConstructor from '../dist/index.js';
import { buildCoverage, coverageSnapshot, waterLevelSourcesOf } from '../dist/s100Coverage.js';
import { snapshotNow } from '../dist/s100Events.js';
import { levelClaimedByHigher, sampleS104Grid } from '../dist/s100SampleLevel.js';
import { S100BudgetError } from '../dist/s100Sample.js';
import { S104Request, parseS104Query, s104Contributing, s104Etag, s104FileName } from '../dist/s100S104.js';
import type { S104Data } from '../dist/s100Types.js';
import { s100WriterAvailable, s100WriterTestHooks as hooks } from '../dist/s100Writer.js';
import { createUtcefSource } from '../dist/utcef.js';
import { WATER_LEVEL_CHECK_MS, createWaterLevelHolder } from '../dist/waterLevelHolder.js';
import { EncodeField, encodeGrib2File } from './grib2-testutil.js';
import { HOUR, ROOT, T0, fld } from './grid-testutil.js';
import { combined, gridDoc } from './utcef-testutil.js';

const avail = await s100WriterAvailable();
const keepAlive = setInterval(() => undefined, 1000);
after(async () => {
  clearInterval(keepAlive);
  await hooks.reset();
});

/** 7 x 5 nodes from 4.9E 52.9N, 0.1 degree apart; no node at grid index 0. Heights differ per node. */
const NX = 7;
const tideDoc = (edit: (d: any) => void = () => {}) =>
  gridDoc((d) => {
    const ks = Array.from({ length: NX * 5 - 1 }, (_, k) => k + 1);
    Object.assign(d.height_grid, {
      grid: { lon0: 4.9, lat0: 52.9, dlon: 0.1, dlat: 0.1, nx: NX, ny: 5 },
      i: ks.map((k) => k % NX),
      j: ks.map((k) => Math.floor(k / NX)),
      mean_sea_level: ks.map((k) => 1000 + k * 10),
      constituents: { M2: { amplitude: ks.map((k) => 500 + k), phase_g: ks.map((k) => k * 10) } },
    });
    edit(d);
  });
const TIDE = parseHeightGrid(JSON.stringify(tideDoc()), 't', []);
/** The tide at a grid index and time; NaN at index 0. */
const tideAt = (k: number, t: number): number => (k === 0 ? NaN : heightsAt(TIDE, t)(k - 1));

/** An hourly forecast on 5 x 5 nodes from 4.9E 52.9N, `value` everywhere but NaN at index 24. */
const forecast = (hours: number[], value: number): EncodeField[] =>
  hours.map((h) => ({
    ...fld(1, 0, 52.9, 4.9, 0.1, 5, h),
    category: 3,
    decScale: 3,
    values: Array.from({ length: 25 }, (_, k) => (k === 24 ? NaN : value)),
  }));

interface Setup {
  dir: string;
  state: ApiState;
  data(): Promise<WaterLevelData>;
  tick(): void;
  loads(): number;
  /** How often the holder reported changed data. */
  reloads(): number;
}
function setup(
  opts: { tide?: Buffer | null; grib?: Record<string, EncodeField[]>; installs?: unknown[]; throttleMs?: number } = {},
): Setup {
  const dir = fs.mkdtempSync(path.join(ROOT, 'harm-'));
  if (opts.tide !== null) fs.writeFileSync(path.join(dir, 'tide.utcef'), opts.tide ?? combined(tideDoc()));
  for (const [name, fields] of Object.entries(opts.grib ?? {})) {
    fs.mkdirSync(path.join(dir, 'waterlevel'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'waterlevel', name), encodeGrib2File(fields));
  }
  const manifest = path.join(dir, 'install-manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ manifest_version: 1, installs: opts.installs ?? [] }));
  let clock = 0;
  let loads = 0;
  let reloads = 0;
  const utcef = createUtcefSource(dir, opts.throttleMs ?? 0);
  const holder = createWaterLevelHolder(
    dir,
    manifest,
    async () => {
      loads++;
      return import('../dist/waterLevelStore.js');
    },
    () => clock,
    () => void reloads++,
    () => utcef.get()?.heightGrids ?? [],
  );
  return {
    dir,
    state: { data: null, error: null, utcef, waterLevel: holder },
    data: async () => (await holder.get())!,
    tick: () => void (clock += WATER_LEVEL_CHECK_MS),
    loads: () => loads,
    reloads: () => reloads,
  };
}

const ID = 'wl:tide.utcef';
const BOX = '4.8,52.8,5.7,53.4';
const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const boxOf = (s: string): BboxWrap => parseBboxWrap(s) as BboxWrap;
const request = (extra: Record<string, unknown> = {}): S104Request => {
  const r = parseS104Query({ bbox: BOX, start: iso(T0), end: iso(T0 + 6 * HOUR), ...extra }, T0);
  assert.ok(!('status' in r), JSON.stringify(r));
  return r;
};
/** What `/s104` samples for a request. */
async function sampled(data: WaterLevelData, req: S104Request): Promise<S104Data> {
  const level = levelDataAt(data, req.start, req.end, req.stepMs);
  const c = s104Contributing(level, req);
  assert.ok(!('status' in c), JSON.stringify(c));
  return sampleS104Grid({
    ...req,
    stride: req.res,
    series: c.series,
    ids: level.seriesIds,
    verticalDatum: c.verticalDatum,
    owned: c.owned,
  });
}
const etagOf = (data: WaterLevelData, req: S104Request): string => {
  const level = levelDataAt(data, req.start, req.end, req.stepMs);
  const c = s104Contributing(level, req);
  assert.ok(!('status' in c), JSON.stringify(c));
  return s104Etag(level, req, c);
};

test('/s104: the tide at every node on whole steps, with the steps around the window, as an astronomical prediction', async () => {
  const data = await setup().data();
  const d = await sampled(data, request({ start: iso(T0 + 10 * 60_000), end: iso(T0 + 100 * 60_000) }));
  assert.equal(d.verticalDatum, 23);
  assert.equal(d.instances.length, 1);
  const [inst] = d.instances;
  assert.deepEqual([inst.datasetId, inst.dataDynamicity, inst.grid!.columns, inst.grid!.rows], [ID, 2, NX, 5]);
  assert.deepEqual(
    inst.times.map((t) => (t - T0) / 60_000),
    [0, 30, 60, 90, 120],
  );
  inst.times.forEach((t, s) => {
    d.values[0].heights[s].forEach((h, k) => assert.ok(Object.is(h, tideAt(k, t)), `node ${k} at ${iso(t)}`));
  });
  const hourly = await sampled(data, request({ step: 'PT1H' }));
  assert.deepEqual(
    hourly.instances[0].times.map((t) => (t - T0) / HOUR),
    [0, 1, 2, 3, 4, 5, 6],
  );
});

test('/s104 merged: a forecast owns its nodes and times, the tide has the rest', async () => {
  const data = await setup({ grib: { 'z_wl_lat.grb2': forecast([0, 1, 2, 3], 2) } }).data();
  const req = request({ step: 'PT1H' });
  const d = await sampled(data, req);
  assert.deepEqual(
    d.instances.map((i) => [i.datasetId, i.dataDynamicity, i.times.length]),
    [
      ['wl:z_wl_lat.grb2', 5, 4],
      [ID, 2, 7],
    ],
  );
  const level = levelDataAt(data, req.start, req.end, req.stepMs);
  const higher = level.groups[0].series.slice(0, 1);
  let own = 0;
  let given = 0;
  d.instances[1].times.forEach((t, s) => {
    d.values[1].heights[s].forEach((h, k) => {
      const claimed = levelClaimedByHigher(higher, level.groups[0].series[1], 52.9 + Math.floor(k / NX) * 0.1, 4.9 + (k % NX) * 0.1, t);
      assert.ok(Object.is(h, claimed ? NaN : tideAt(k, t)), `node ${k} at ${iso(t)}`);
      if (claimed) given++;
      else own++;
    });
  });
  assert.ok(given >= 4 * 24 && own >= 3 * 34 + 4 * 9, `${given} given to the forecast, ${own} own`);
});

test('/s104 merged: no hole between the last forecast time and the tide, also for a single forecast time or a finer tide', async () => {
  const finer = tideDoc((d) => Object.assign(d.height_grid.grid, { dlon: 0.05, dlat: 0.05 }));
  for (const tide of [combined(tideDoc()), combined(finer)])
    // The last one has a 3 h step (no tide in between) and a gap of 8 h.
    for (const hours of [[0, 1, 2, 3], [2], [0, 3, 11]]) {
      const data = await setup({ tide, grib: { 'z_wl_lat.grb2': forecast(hours, 2) } }).data();
      const d = await sampled(data, request({ bbox: '5.05,53.05,5.15,53.15', end: iso(T0 + 12 * HOUR) })); // around the node at 5.1E 53.1N
      const valued = d.instances.map((inst, i) => inst.times.filter((_, t) => !Number.isNaN(d.values[i].heights[t][0])));
      const inHours = valued.map((ts) => ts.map((t) => (t - T0) / HOUR));
      assert.deepEqual(inHours[0], hours);
      const half = Array.from({ length: 25 }, (_, i) => i / 2);
      assert.deepEqual(
        inHours[1],
        half.filter((h) => h < hours[0] || h > hours[hours.length - 1] || (hours.length === 3 && h > 3 && h < 11)),
      );
    }
});

test('/s104 merged: where a forecast is empty at one of its times, the tide is served', async () => {
  // Around 5.1E 53.1N there is no value at 1 h.
  const holed = forecast([0, 1, 2, 3], 2).map((f, h) => ({ ...f, values: f.values.map((v, k) => (h === 1 && k > 0 ? NaN : v)) }));
  const data = await setup({ grib: { 'z_wl_lat.grb2': holed } }).data();
  const d = await sampled(data, request({ bbox: '5.05,53.05,5.15,53.15' }));
  const valued = d.instances.map((inst, i) => inst.times.filter((_, t) => !Number.isNaN(d.values[i].heights[t][0])));
  assert.deepEqual(
    valued.map((ts) => ts.map((t) => (t - T0) / HOUR)),
    [
      [0, 2, 3],
      [0.5, 1, 1.5, 3.5, 4, 4.5, 5, 5.5, 6],
    ],
  );
});

test('/s104 merged: between forecasts the clamp slack still counts', async () => {
  const grib = {
    'a_wl_lat.grb2': forecast([2], 2),
    'b_wl_lat.grb2': forecast([0, 1, 2, 3, 4, 5, 6], 1).map((f) => ({ ...f, la1: 52.95 })),
  };
  const d = await sampled(await setup({ tide: null, grib }).data(), request());
  const b = d.instances.findIndex((i) => i.datasetId === 'wl:b_wl_lat.grb2');
  const times = d.instances[b].times.filter((_, t) => !Number.isNaN(d.values[b].heights[t][6]));
  assert.deepEqual(
    times.map((t) => (t - T0) / HOUR),
    [5, 6],
    'a single time reaches 2 h either way',
  );
});

test('/s104: windows before 1970 and a grid around the world', async () => {
  const data = await setup().data();
  const t = Date.UTC(1969, 11, 31, 1);
  const d = await sampled(data, request({ start: iso(t + 60_000), end: iso(t + 2 * 60_000) }));
  assert.deepEqual(d.instances[0].times, [t, t + 30 * 60_000]);
  assert.ok(Object.is(d.values[0].heights[0][8], tideAt(8, t)));

  const world = tideDoc((doc) => Object.assign(doc.height_grid.grid, { lon0: 0, dlon: 360 / NX }));
  const global = await setup({ tide: combined(world) }).data();
  assert.equal(waterLevelSourcesOf(global, boxOf('-180,50,180,60'))[0].nodesInBox, 34);
  assert.deepEqual(waterLevelSourcesOf(global, boxOf('-180,50,180,60'))[0].extent.west, -180);
  // Between the last column and the first: only a wrapping grid has a cell there.
  const view = levelDataAt(global, T0, T0, HOUR).series[0];
  assert.ok(levelClaimedByHigher([view], view, 53.05, 350, T0));
});

test('/s104 merged: two overlapping height grids, the first by rank owns the shared nodes', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.dir, 'z.utcef'), combined(tideDoc()));
  const data = await s.data();
  const d = await sampled(data, request());
  assert.deepEqual(
    d.instances.map((i) => i.datasetId),
    [ID],
    'the second has nothing left to give',
  );
  // s104Levels too: the first grid has nodes from 5.2E only, so it does not answer at 5.09E, but it owns the nearest node
  // of the second (5.12E, between 5.1E and 5.2E).
  const eastern = tideDoc((d) => {
    const g = d.height_grid;
    const keep = (a: number[]) => a.filter((_, n) => g.i[n] >= 3);
    const m2 = g.constituents.M2;
    Object.assign(m2, { amplitude: keep(m2.amplitude), phase_g: keep(m2.phase_g) });
    Object.assign(g, { mean_sea_level: keep(g.mean_sea_level), j: keep(g.j), i: keep(g.i) });
  });
  const two = setup({ tide: combined(eastern) });
  fs.writeFileSync(path.join(two.dir, 'z.utcef'), combined(tideDoc((d) => (d.height_grid.grid.lon0 = 4.92))));
  const lv = await createS100Api(two.state, () => true).s104Levels(
    [
      [5.09, 53.12],
      [5.01, 53.12],
    ],
    iso(T0),
    iso(T0 + HOUR),
  );
  assert.deepEqual(
    lv.points.map((p) => p.source),
    [null, 'wl:z.utcef'],
  );
  const cutOff = await createS100Api(two.state, () => true).s104Levels([[5.09, 53.12]], iso(T0), iso(T0 + 24 * HOUR), { step: 'PT1S' });
  assert.equal(cutOff.points[0].source, null, 'also when the window has more steps than a tide gets: no 413');
  assert.equal((await sampled(data, request({ source: 'wl:z.utcef' }))).instances[0].datasetId, 'wl:z.utcef');
});

test('/s104: a forecast of another datum is never mixed with the tide', async () => {
  const data = await setup({ grib: { 'F_wl_msl.grb2': forecast([0, 1, 2, 3], 2) } }).data();
  const lat = await sampled(data, request());
  assert.deepEqual([lat.verticalDatum, lat.instances.map((i) => i.datasetId)], [23, [ID]]);
  const msl = await sampled(data, request({ verticalDatum: '3' }));
  assert.deepEqual([msl.verticalDatum, msl.instances.map((i) => i.datasetId)], [3, ['wl:F_wl_msl.grb2']]);
});

test('/s104: step in the ETag and the name; refused for a forecast source, ignored where no tide is involved', async () => {
  const data = await setup({ grib: { 'z_wl_lat.grb2': forecast([0, 1, 2, 3], 2) } }).data();
  const plain = request();
  assert.equal(etagOf(data, plain), etagOf(data, request({ step: 'PT30M' })), 'the default step, spelled out');
  assert.notEqual(etagOf(data, plain), etagOf(data, request({ step: 'PT1H' })));
  assert.notEqual(s104FileName(plain, 'lat'), s104FileName(request({ step: 'PT1H' }), 'lat'));

  const refused = s104Contributing(data, request({ source: 'wl:z_wl_lat.grb2', step: 'PT1H' }));
  assert.ok('status' in refused);
  assert.equal(refused.status, 400);
  assert.match(refused.error, /step is not allowed/);

  const only = await setup({ tide: null, grib: { 'z_wl_lat.grb2': forecast([0, 1, 2, 3], 2) } }).data();
  assert.equal(etagOf(only, plain), etagOf(only, request({ step: 'PT1H' })));
});

test('/s104: too many steps is a 413 with the real number and an end that works; a tide without nodes in the box never causes one', async () => {
  const setupBoth = setup({ grib: { 'z_wl_lat.grb2': forecast([0, 1, 2, 3], 2) } });
  const data = await setupBoth.data();
  const long = { end: iso(T0 + 100_000 * 1000), step: 'PT1S' };
  await assert.rejects(sampled(data, request({ ...long, source: ID })), (e: unknown) => {
    assert.ok(e instanceof S100BudgetError);
    assert.equal(e.steps, 100_001);
    assert.equal(e.values, 100_001 * 35);
    assert.equal(e.suggestion.end, T0 + 19_999 * 1000);
    return true;
  });
  const retry = await sampled(data, request({ ...long, source: ID, end: iso(T0 + 19_999 * 1000) }));
  assert.equal(retry.instances[0].times.length, 20_000);
  // Around the one position without a node.
  const corner = await sampled(data, request({ ...long, bbox: '4.85,52.85,4.95,52.95' }));
  assert.deepEqual(
    corner.instances.map((i) => i.datasetId),
    ['wl:z_wl_lat.grb2'],
  );
});

test('/coverage: an astronomical source: any time, no run, the install id it shares with the currents of the file', async () => {
  const install = { id: 'nl-hd', type: 'utcef', files: ['tide.utcef'], size_bytes: 1, downloaded_at: '2026-01-01T00:00:00Z' };
  const s = setup({ installs: [install], grib: { 'z_wl_lat.grb2': forecast([0, 1], 2) } });
  const data = await s.data();
  const wide = boxOf('3.9,51.9,5.7,53.4'); // with the station at 4E 52N
  const cov = buildCoverage(s.state, wide, { waterLevelSources: waterLevelSourcesOf(data, wide) });
  const levels = cov.sources.filter((x) => x.quantity === 'waterLevel');
  assert.deepEqual(
    levels.map((x) => x.id),
    ['wl:z_wl_lat.grb2', 'nl-hd'],
    'the forecast first',
  );
  const { rank: _rank, etag, lastUpdated, ...tide } = levels[1];
  assert.deepEqual(tide, {
    id: 'nl-hd',
    kind: 'harmonicPrediction',
    quantity: 'waterLevel',
    dataDynamicity: 2,
    layout: 'grid',
    dataCodingFormat: 2,
    extent: { west: 4.9, south: 52.9, east: 5.5, north: 53.3 },
    resolution: { dLon: 0.1, dLat: 0.1 },
    time: { start: null, end: null, steps: ['PT30M'], defaultStep: 'PT30M' },
    nodesInBox: 34,
    datum: 'lat',
    datumMethod: 'official_grid',
    servedDatum: 'lat',
    datumValidated: false,
    s100VerticalDatum: 23,
    s104Eligible: true,
  });
  assert.equal(lastUpdated, new Date(fs.statSync(path.join(s.dir, 'tide.utcef')).mtimeMs).toISOString());
  assert.deepEqual(
    cov.files.filter((f) => f.product === 'S-104').map((f) => f.sources),
    [['wl:z_wl_lat.grb2', 'nl-hd']],
  );
  assert.equal(cov.sources.filter((x) => x.quantity === 'current')[0].layout, 'stations', 'the currents of the same file');

  // Change events compare the same ETag, which follows the file and not the window of some request.
  const snap = coverageSnapshot(s.state, data).find((x) => x.quantity === 'waterLevel' && x.id === 'nl-hd')!;
  assert.equal(snap.etag, etag);
  const seen = waterLevelSourcesOf(levelDataAt(data, T0, T0 + HOUR, HOUR), wide).find((x) => x.id === 'nl-hd')!;
  assert.equal(seen.etag, etag);
  fs.writeFileSync(path.join(s.dir, 'tide.utcef'), combined(tideDoc((d) => (d.height_grid.mean_sea_level[0] = 5))));
  s.tick();
  const changed = coverageSnapshot(s.state, await s.data()).find((x) => x.quantity === 'waterLevel' && x.id === 'nl-hd')!;
  assert.notEqual(changed.etag, etag);
});

test('change events: a UTCEF file replaced by hand shows its new tide in the next snapshot, whatever the UTCEF throttle', async () => {
  const s = setup({ throttleMs: 3_600_000 });
  const tideOf = async () => [...(await snapshotNow(s.state)).values()].find((x) => x.quantity === 'waterLevel')!.etag;
  const before = await tideOf();
  assert.equal(await tideOf(), before);
  fs.writeFileSync(path.join(s.dir, 'tide.utcef'), combined(tideDoc((d) => (d.height_grid.mean_sea_level[0] = 12345))));
  assert.notEqual(await tideOf(), before);
});

test('s104Levels: the heights of the file, as an astronomical source without a run', async () => {
  const s = setup({ grib: { 'z_wl_lat.grb2': forecast([0, 1, 2, 3], 2) } });
  const api = createS100Api(s.state, () => true);
  const end = iso(T0 + 6 * HOUR);
  const r = await api.s104Levels(
    [
      [5.41, 53.12], // tide only
      [5.02, 53.02], // forecast
      [4.905, 52.905], // the cell with the missing node
    ],
    iso(T0),
    end,
    { step: 'PT1H' },
  );
  assert.deepEqual(
    r.points.map((p) => [p.source, p.times.length]),
    [
      [ID, 7],
      ['wl:z_wl_lat.grb2', 4],
      ['wl:z_wl_lat.grb2', 4],
    ],
  );
  const k = 2 * NX + 5;
  assert.deepEqual(
    r.points[0].heights,
    r.points[0].times.map((t) => Number((Math.round(tideAt(k, Date.parse(t)) / 0.01) * 0.01).toFixed(2))),
  );
  assert.deepEqual(
    r.sources.map((x) => [x.id, x.dataDynamicity, 'issued' in x]),
    [
      ['wl:z_wl_lat.grb2', 5, r.sources[0].issued !== undefined],
      [ID, 2, false],
    ],
  );
  const after = await api.s104Levels([[5.02, 53.02]], iso(T0 + 12 * HOUR), iso(T0 + 13 * HOUR));
  assert.deepEqual([after.points[0].source, after.points[0].times.length], [ID, 3], 'past the forecast, half-hourly by default');
  const from = (ms: number) => api.s104Levels([[5.02, 53.02]], iso(T0 + 3 * HOUR + ms), end);
  assert.equal((await from(0)).points[0].source, 'wl:z_wl_lat.grb2', 'its last time is still the forecast');
  assert.equal((await from(1000)).points[0].source, ID, 'a second later the tide');
  const corner = await api.s104Levels([[4.905, 52.905]], iso(T0 + 12 * HOUR), iso(T0 + 13 * HOUR));
  assert.deepEqual(
    corner.points[0].node!.map((x) => x.toFixed(1)),
    ['5.0', '52.9'],
    'the nearest corner with a node',
  );
  const etagAt = async (step: string) => (await api.s104Levels([[5.41, 53.12]], iso(T0), end, { step })).etag;
  assert.notEqual(await etagAt('PT1H'), await etagAt('PT2H'));
  await assert.rejects(api.s104Levels([[5.41, 53.12]], iso(T0), end, { step: 'P2D' }), /at most a day/);
  await assert.rejects(api.s104Levels([[5.41, 53.12]], iso(T0), end, { step: 'hourly' }), /ISO 8601 duration/);
  await assert.rejects(api.s104Levels([[5.41, 53.12]], iso(T0), end, { step: 'PT1S' }), (e: unknown) => {
    assert.ok(e instanceof CurrentsApiError);
    assert.deepEqual([e.status, (e.body as any).suggestion], [413, { end: iso(T0 + 999 * 1000) }]);
    return true;
  });
});

test('s104Levels: a tide node owned by a forecast in all of a cut-off window is a 413, not no data', async () => {
  // The point is just outside the forecast grid, its nearest tide node just inside.
  const finer = combined(tideDoc((d) => Object.assign(d.height_grid.grid, { lon0: 5.08, lat0: 53.05 })));
  const s = setup({ tide: finer, grib: { 'z_wl_lat.grb2': forecast([0, 1, 2, 3, 4, 5, 6], 2) } });
  const api = createS100Api(s.state, () => true);
  const ask = (step: string) => api.s104Levels([[5.301, 53.16]], iso(T0), iso(T0 + 24 * HOUR), { step });
  assert.equal((await ask('PT30M')).points[0].source, ID);
  await assert.rejects(ask('PT1S'), (e: unknown) => e instanceof CurrentsApiError && e.status === 413);
  // With a point on the forecast, a shorter window works and is suggested.
  const both = api.s104Levels(
    [
      [5.02, 53.02],
      [5.301, 53.16],
    ],
    iso(T0),
    iso(T0 + 24 * HOUR),
    { step: 'PT1S' },
  );
  await assert.rejects(both, (e: unknown) => {
    assert.ok(e instanceof CurrentsApiError);
    assert.ok(Date.parse((e.body as any).suggestion.end) > T0 + 5 * HOUR, JSON.stringify(e.body));
    return true;
  });
});

test('s104Levels: a point without a tide node costs no predictions', async () => {
  const s = setup();
  const data = await s.data();
  let predicted = 0;
  const harmonic = data.series[0].harmonic!;
  const original = harmonic.heightsAt;
  harmonic.heightsAt = (t) => (predicted++, original(t));
  const api = createS100Api(s.state, () => true);
  const land = await api.s104Levels([[30, 10]], iso(T0), iso(T0 + 5 * HOUR), { step: 'PT1S' });
  assert.deepEqual([land.points[0].source, predicted], [null, 0]);
  const sea = await api.s104Levels([[4.905, 52.905]], iso(T0), iso(T0 + 5 * HOUR));
  assert.deepEqual([sea.points[0].source, predicted], [ID, 11], 'once per time');
});

test('holder: a reload does not read an unchanged grid again; one that could not be read is tried again', async () => {
  const s = setup();
  const file = path.join(s.dir, 'tide.utcef');
  const readFileSync = fs.readFileSync;
  const warn = console.warn;
  const warned: string[] = [];
  let reads = 0;
  let broken = true;
  s.state.utcef!.get(); // the startup read
  (fs as any).readFileSync = (p: any, ...a: any[]) => {
    if (p === file) {
      reads++;
      if (broken) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' });
    }
    return (readFileSync as any)(p, ...a);
  };
  syncBuiltinESMExports();
  console.warn = (m: string) => void warned.push(m);
  try {
    assert.equal(await s.state.waterLevel!.get(), null);
    assert.equal(await s.state.waterLevel!.get(), null);
    assert.equal(s.loads(), 1, 'not on every request');
    // A change listener asks again on every run (refresh()): a file that stays unreadable must not report a change, which would start the next run.
    for (let i = 0; i < 5; i++) {
      s.tick();
      s.state.waterLevel!.refresh!();
      assert.equal(await s.state.waterLevel!.get(), null);
    }
    assert.deepEqual([s.loads(), s.reloads(), warned.length], [1, 0, 1], 'only the file is tried, not the load');
    s.state.waterLevel!.invalidate();
    assert.equal(await s.state.waterLevel!.get(), null);
    assert.deepEqual([s.loads(), warned.length], [2, 1], 'the same warning is given once');
    broken = false;
    s.state.waterLevel!.refresh!();
    assert.equal(await s.state.waterLevel!.get(), null, 'refresh() does not hurry it');
    s.tick();
    const first = await s.data();
    assert.deepEqual([first.series.length, s.loads(), s.reloads()], [1, 3, 1]);
    reads = 0;
    s.state.waterLevel!.invalidate();
    const second = await s.data();
    assert.notEqual(second, first);
    assert.deepEqual([second.series.length, reads], [1, 0]);
    s.tick();
    assert.equal(await s.data(), second, 'no more retries');
  } finally {
    (fs as any).readFileSync = readFileSync;
    syncBuiltinESMExports();
    console.warn = warn;
  }
});

test('the written file says which instance is a forecast and which a prediction', { skip: !avail.ok }, async () => {
  const s = setup({ grib: { 'z_wl_lat.grb2': forecast([0, 1, 2, 3], 2) } });
  const out = await createS100Api(s.state, () => true).s104(
    { west: 4.8, south: 52.8, east: 5.7, north: 53.4 },
    { start: iso(T0), end: iso(T0 + 6 * HOUR), step: 'PT1H' },
  );
  assert.ok(!out.notModified);
  if (out.notModified) return;
  const bytes = await out.bytes();
  const { openS104 } = (await import('@dirkwa/s-100/s104' as string)) as any;
  const ds = await openS104(bytes);
  try {
    assert.deepEqual([ds.verticalDatum, ds.series.length], [23, 2]);
    const last = ds.series[1].read(6).height as Float32Array;
    last.forEach((h, k) => assert.ok(k === 0 ? Number.isNaN(h) : Math.abs(h - tideAt(k, T0 + 6 * HOUR)) <= 0.0051, `node ${k}`));
  } finally {
    ds.close();
  }
  const again = await createS100Api(s.state, () => true).s104(
    { west: 4.8, south: 52.8, east: 5.7, north: 53.4 },
    { start: iso(T0), end: iso(T0 + 6 * HOUR), step: 'PT1H', ifNoneMatch: out.etag },
  );
  assert.deepEqual(again, { notModified: true, etag: out.etag, fileName: out.fileName });
  const { openH5 } = (await import('@dirkwa/s-100/hdf5' as string)) as any;
  const h5 = await openH5(bytes);
  try {
    const of = (n: string) => Number(h5.file.get(`WaterLevel/WaterLevel.${n}`).attrs.dataDynamicity.value);
    assert.deepEqual([of('01'), of('02')], [5, 2]);
  } finally {
    h5.close();
  }
});

test('plugin: a combined file gives /coverage and s104Levels its tide without a waterlevel/ folder', async () => {
  const { dir } = setup();
  const statuses: string[] = [];
  const props = new Map<string, any>();
  const plugin = pluginConstructor({
    setPluginStatus: (m: string) => void statuses.push(m),
    setPluginError: () => {},
    handleMessage: () => {},
    emitPropertyValue: (name: string, value: unknown) => void props.set(name, value),
  });
  plugin.start({ dataDir: dir, publishDelta: false, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
  try {
    const api = props.get('tidalCurrentsS100');
    const cov = await api.coverage({ west: 4.8, south: 52.8, east: 5.7, north: 53.4 }, { quantity: 'waterLevel' });
    assert.deepEqual(
      cov.sources.map((x: any) => [x.id, x.kind]),
      [[ID, 'harmonicPrediction']],
    );
    const r = await api.s104Levels([[5.41, 53.12]], iso(T0), iso(T0 + HOUR));
    assert.equal(r.points[0].source, ID);
    assert.ok(
      statuses.some((m) => /1 tidal height grid\(s\)/.test(m)),
      statuses.join('\n'),
    );
  } finally {
    plugin.stop();
  }
});
