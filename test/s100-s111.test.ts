// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `/s111` request parsing, weak ETag, file name and If-None-Match (src/s100S111.ts). Synthetic fixtures only.
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import fsCjs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ApiState, DatasetVersion } from '../dist/api.js';
import { createGribSource } from '../dist/gribcurrents.js';
import { loadHarmonicsDir } from '../dist/harmonics.js';
import { isVectorCapable } from '../dist/predict.js';
import { createUtcefSource, dupRecord } from '../dist/utcef.js';
import {
  S111Request,
  ifNoneMatch,
  parseIsoDurationMs,
  parseS111Query,
  s111Contributing,
  s111Versions,
  S111Contributing,
  s111Etag,
  s111FileName,
  s111Issued,
} from '../dist/s100S111.js';
import { HOUR, UtcefStationSpec, gribDirOf, uvFields, writeUtcefDir } from './grid-testutil.js';

type Fields = ReturnType<typeof uvFields>;
const series = (hours: number[]): Fields => hours.flatMap((h) => uvFields(52.9, 4.9, 0.1, 7, { u: 0.4, v: 0.2, forecastHours: h }));
const atDepth = (fields: Fields, m: number): Fields => fields.map((f) => ({ ...f, surfaceType: 160, surfaceValue: m }));
const A = (): Fields => series([0, 1, 2]);

interface StackEntry {
  id: string;
  type: 'grib2' | 'utcef' | 'harmonic';
  files: string[];
}

const NOW = Date.UTC(2026, 0, 10, 13, 41, 7);
const W = '4.5,52.5,6,54';

function stateOf(opts: {
  grib?: Record<string, Fields>;
  utcef?: Record<string, UtcefStationSpec[]>;
  stack?: StackEntry[] | (() => StackEntry[]);
  extra?: Partial<ApiState>;
}): { state: ApiState; gribDir?: string; utcefDir?: string } {
  const stack = opts.stack;
  const gribDir = opts.grib ? gribDirOf(opts.grib) : undefined;
  const utcefDir = opts.utcef ? writeUtcefDir(opts.utcef) : undefined;
  const state: ApiState = {
    data: null,
    error: null,
    preferGrib: true,
    grib: gribDir ? createGribSource(gribDir, 0) : undefined,
    utcef: utcefDir ? createUtcefSource(utcefDir, 0) : undefined,
    datasetRank: stack ? (typeof stack === 'function' ? stack : () => stack) : undefined,
    ...opts.extra,
  };
  return { state, gribDir, utcefDir };
}

function parsed(query: Record<string, unknown>, now = NOW): S111Request {
  const r = parseS111Query(query, now);
  assert.ok(!('status' in r), JSON.stringify(r));
  return r as S111Request;
}
const rejected = (query: Record<string, unknown>, now = NOW): string => {
  const r = parseS111Query(query, now);
  assert.ok('status' in r, `expected a 400 for ${JSON.stringify(query)}`);
  assert.equal((r as { status: number }).status, 400);
  return (r as { error: string }).error;
};

const contrib = (state: ApiState, req: S111Request): S111Contributing => {
  const c = s111Contributing(state, req);
  assert.ok(!('status' in c), JSON.stringify(c));
  return c as S111Contributing;
};
const contribErr = (state: ApiState, req: S111Request): { status: number; error: string } => {
  const c = s111Contributing(state, req);
  assert.ok('status' in c, 'expected an error result');
  return c as { status: 400 | 404; error: string };
};
const touch = (file: string, ms = 5000): void => {
  const st = fs.statSync(file);
  fs.utimesSync(file, st.atime, new Date(st.mtimeMs + ms));
};

// ── parse ──

test('parseS111Query: defaults - start is the current UTC hour, end is +96 h, both flagged', () => {
  const r = parsed({ bbox: W });
  const hour = Date.UTC(2026, 0, 10, 13);
  assert.equal(r.start, hour);
  assert.equal(r.end, hour + 96 * HOUR);
  assert.equal(r.startDefaulted, true);
  assert.equal(r.endDefaulted, true);
  assert.equal(r.layout, 'grid');
  assert.equal(r.source, 'merged');
  assert.equal(r.res, 1);
  assert.equal(r.depth, undefined);
  assert.equal(r.stepMs, undefined);
  assert.deepEqual([r.box.west, r.box.south, r.box.east, r.box.north], [4.5, 52.5, 6, 54]);
  const e = parsed({ bbox: W, start: '2026-01-11T00:00:00Z' });
  assert.equal(e.end, Date.UTC(2026, 0, 11) + 96 * HOUR, 'a given start moves the default end');
  assert.deepEqual([e.startDefaulted, e.endDefaulted], [false, true]);
  const f = parsed({ bbox: W, start: '2026-01-11T00:00:00Z', end: '2026-01-12T00:00:00+01:00', res: '4', depth: '10', source: 'X' });
  assert.deepEqual(
    [f.startDefaulted, f.endDefaulted, f.end, f.res, f.depth, f.source],
    [false, false, Date.UTC(2026, 0, 11, 23), 4, 10, 'X'],
  );
});

test('parseS111Query: stations layout defaults the step to PT30M and parses durations', () => {
  const s = parsed({ bbox: W, layout: 'stations' });
  assert.equal(s.stepMs, 30 * 60_000);
  assert.equal(s.res, 1);
  assert.equal(parsed({ bbox: W, layout: 'stations', step: 'PT1H' }).stepMs, HOUR);
  assert.equal(parsed({ bbox: W, layout: 'stations', step: 'P1DT2H' }).stepMs, 26 * HOUR);
  assert.equal(parseIsoDurationMs('PT30M'), 1_800_000);
  assert.equal(parseIsoDurationMs('PT90S'), 90_000);
  for (const b of ['PT0.5S', 'PT1.5H', 'P1M', 'P1Y', 'P1W', 'P', 'PT', 'P1DT', 'PT0S', '1H', 'pt1h', '', 'PT-1H', 'PT1H30'])
    assert.equal(parseIsoDurationMs(b), null, b);
});

test('parseS111Query: every bad request is a 400', () => {
  const base = { bbox: W };
  for (const q of [
    {},
    { bbox: ['1,1,2,2', '1,1,2,2'] },
    { bbox: '1,2,3' },
    { bbox: '5,50,5,51' },
    { ...base, start: ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'] },
    { ...base, layout: ['grid', 'grid'] },
    { ...base, start: 'yesterday' },
    { ...base, start: '2026-01-01' },
    { ...base, start: '2026-01-01T00:00:00' },
    { ...base, end: '2026-13-01T00:00:00Z' },
    { ...base, start: '+275761-09-13T00:00:00Z' },
    { ...base, start: '2026-01-02T00:00:00Z', end: '2026-01-01T00:00:00Z' },
    { ...base, step: 'PT30M' },
    { ...base, layout: 'stations', res: '2' },
    { ...base, layout: 'stations', depth: '0' },
    { ...base, layout: 'stations', step: 'PT0.5S' },
    { ...base, layout: 'stations', step: '30' },
    { ...base, layout: 'stations', start: '2026-01-01T00:00:00.500Z' },
    { ...base, res: '0' },
    { ...base, res: '1.5' },
    { ...base, res: '-1' },
    { ...base, res: 'x' },
    { ...base, res: '' },
    { ...base, depth: '-1' },
    { ...base, depth: 'deep' },
    { ...base, depth: 'Infinity' },
    { ...base, depth: '' },
    { ...base, depth: '0x1A' },
    { ...base, depth: ' 5' },
    { ...base, depth: '1e2' },
    { ...base, depth: '.5' },
    { ...base, depth: '5.' },
    { ...base, depth: '+5' },
    { ...base, start: '2026-02-30T00:00:00Z' },
    { ...base, start: '2026-02-29T00:00:00Z' },
    { ...base, start: '2026-04-31T00:00:00Z' },
    { ...base, start: '2026-01-01T24:00:01Z' },
    { ...base, start: '2026-01-01T23:59:60Z' },
    { ...base, start: '2026-01-01T25:00:00Z' },
    { ...base, start: '2026-01-01T00:60:00Z' },
    { ...base, start: '2026-01-01T00:00:00+24:00' },
    { ...base, layout: 'both' },
    { ...base, source: '' },
  ])
    rejected(q as Record<string, unknown>);
  assert.match(rejected({ ...base, step: 'PT30M' }), /step/);
  parsed({ ...base, unknown: 'ignored', other: ['a', 'b'] });
});

// ── ETag ──

const STACK: StackEntry[] = [
  { id: 'A', type: 'grib2', files: ['a.grb2'] },
  { id: 'B', type: 'grib2', files: ['b.grb2'] },
];

test('s111Etag: weak format, stable, parameter order irrelevant, follows the hour only with an omitted start', () => {
  const { state } = stateOf({ grib: { 'a.grb2': A(), 'b.grb2': A() }, stack: STACK });
  const e = s111Etag(state, parsed({ bbox: W }));
  assert.match(e, /^W\/"s111-[0-9a-f]{16,}"$/);
  assert.equal(s111Etag(state, parsed({ bbox: W })), e);
  assert.equal(s111Etag(state, parsed({ bbox: W }, NOW + 10 * 60_000)), e, 'same hour');
  assert.equal(s111Etag(state, parsed({ depth: '0', res: '2', bbox: W })), s111Etag(state, parsed({ bbox: W, res: '2', depth: '0' })));
  assert.notEqual(s111Etag(state, parsed({ bbox: W }, NOW + HOUR)), e, 'the hour rolls over');
  const fixed = { bbox: W, start: '2026-01-10T00:00:00Z', end: '2026-01-11T00:00:00Z' };
  assert.equal(s111Etag(state, parsed(fixed, NOW)), s111Etag(state, parsed(fixed, NOW + 5 * HOUR)), 'a given window ignores the clock');
  assert.notEqual(s111Etag(state, parsed({ bbox: W, res: '2' })), e);
  assert.notEqual(s111Etag(state, parsed({ bbox: W, depth: '0' })), e);
  assert.notEqual(s111Etag(state, parsed({ bbox: '4.5,52.5,5.9,54' })), e);
  assert.notEqual(s111Etag(state, parsed({ bbox: W, source: 'A' })), e);
});

test('s111Etag: a rewritten file, an added or removed dataset, the priority and the reach move it', () => {
  let stack = STACK;
  const { state, gribDir } = stateOf({ grib: { 'a.grb2': A(), 'b.grb2': A() }, stack: () => stack });
  const versions = new Map<string, DatasetVersion>();
  state.datasetVersions = () => versions;
  const req = parsed({ bbox: W });
  const base = s111Etag(state, req);

  const file = path.join(gribDir!, 'a.grb2');
  const st = fs.statSync(file);
  fs.utimesSync(file, st.atime, new Date(st.mtimeMs + 5000));
  const touched = s111Etag(state, req);
  assert.notEqual(touched, base, 'mtime');

  versions.set('A', { sha256: 'a'.repeat(64) });
  const versioned = s111Etag(state, req);
  assert.notEqual(versioned, touched, 'manifest version');

  stack = [STACK[1], STACK[0]];
  const reordered = s111Etag(state, req);
  assert.notEqual(reordered, versioned, 'priority');
  stack = STACK;
  assert.equal(s111Etag(state, req), versioned, 'back to the same state');

  state.maxStationKm = 5;
  assert.notEqual(s111Etag(state, req), versioned, 'reach');
  state.maxStationKm = undefined;
  state.sourcePriority = ['utcef', 'harmonic', 'grib2'];
  assert.notEqual(s111Etag(state, req), versioned, 'type order');
  state.sourcePriority = undefined;

  fs.rmSync(path.join(gribDir!, 'b.grb2'));
  stack = [STACK[0]];
  assert.notEqual(s111Etag(state, req), versioned, 'a dataset removed');
});

test('s111Etag: a dataset added to the stack moves a merged ETag', () => {
  let stack = [STACK[0]];
  const { state } = stateOf({ grib: { 'a.grb2': A(), 'b.grb2': A() }, stack: () => stack });
  const req = parsed({ bbox: W });
  const one = s111Etag(state, req);
  stack = STACK;
  assert.notEqual(s111Etag(state, req), one);
});

test('s111Etag: merged follows a higher-priority station dataset in reach (even outside the box); an explicit source does not follow others', () => {
  const stations: Record<string, UtcefStationSpec[]> = { 'u.utcef': [['S1', 53.0, 5.0]] };
  const stack = (extra: StackEntry[]): StackEntry[] => [...extra, { id: 'A', type: 'grib2', files: ['a.grb2'] }];
  const ustack: StackEntry[] = [{ id: 'UA', type: 'utcef', files: ['u.utcef'] }];
  const mk = () => stateOf({ grib: { 'a.grb2': A() }, utcef: stations, stack: stack(ustack) });
  const inBox = '4.5,52.5,6,54';
  const outside = '5.05,53.05,5.45,53.45'; // grid nodes inside, the station (53.0, 5.0) outside but within reach
  const { state, utcefDir } = mk();

  // The station dataset is a contributor of the merged request in both boxes, and of no explicit one.
  for (const bbox of [inBox, outside]) {
    const ids = contrib(state, parsed({ bbox })).contributors.map((c) => c.id);
    assert.deepEqual(ids.slice(0, 2), ['UA', 'A'], bbox);
    assert.deepEqual(
      contrib(state, parsed({ bbox, source: 'A' })).contributors.map((c) => c.id),
      ['A'],
    );
  }

  const mergedIn = s111Etag(state, parsed({ bbox: outside }));
  const explicit = s111Etag(state, parsed({ bbox: outside, source: 'A' }));
  const stationsEtag = s111Etag(state, parsed({ bbox: outside, layout: 'stations' }));
  // The UTCEF file is rewritten (mtime): the merged grid answer can change, the explicit one cannot.
  const f = path.join(utcefDir!, 'u.utcef');
  const st = fs.statSync(f);
  fs.utimesSync(f, st.atime, new Date(st.mtimeMs + 5000));
  assert.notEqual(s111Etag(state, parsed({ bbox: outside })), mergedIn, 'merged grid follows the higher-priority station dataset');
  assert.notEqual(s111Etag(state, parsed({ bbox: outside, layout: 'stations' })), stationsEtag);
  assert.equal(s111Etag(state, parsed({ bbox: outside, source: 'A' })), explicit, 'explicit source: unrelated dataset');
});

test('s111Etag: an explicit source moves with its own files only', () => {
  const { state, gribDir } = stateOf({ grib: { 'a.grb2': A(), 'b.grb2': A() }, stack: STACK });
  const a = parsed({ bbox: W, source: 'A' });
  const b = parsed({ bbox: W, source: 'B' });
  const [ea, eb] = [s111Etag(state, a), s111Etag(state, b)];
  const file = path.join(gribDir!, 'b.grb2');
  const st = fs.statSync(file);
  fs.utimesSync(file, st.atime, new Date(st.mtimeMs + 5000));
  assert.equal(s111Etag(state, a), ea);
  assert.notEqual(s111Etag(state, b), eb);
});

// ── File name ──

test('s111FileName: stable for defaulted windows, distinct for explicit ones, groups and sources; filename-safe', () => {
  const { state } = stateOf({
    grib: { 'a.grb2': A(), 'd.grb2': atDepth(A(), 10) },
    utcef: { 'u.utcef': [['S1', 53.0, 5.0]] },
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'UA', type: 'utcef', files: ['u.utcef'] },
      { id: 'D', type: 'grib2', files: ['d.grb2'] },
    ],
  });
  const name = (q: Record<string, unknown>, now = NOW): string => {
    const r = parsed({ bbox: W, ...q }, now);
    return s111FileName(r, contrib(state, r).depths);
  };
  const base = name({});
  assert.match(base, /^111TCSK_GRID_DAUTO_MERGED_[0-9A-F]{8}\.h5$/, 'two depths are candidates');
  assert.equal(name({}, NOW + 7 * HOUR), base, 'defaulted window: same name across hours');
  assert.equal(name({ end: '2026-01-20T00:00:00Z' }, NOW), name({ end: '2026-01-20T00:00:00Z' }, NOW + 7 * HOUR), 'a given end is stable');
  const w1 = name({ start: '2026-01-10T00:00:00Z' });
  assert.notEqual(w1, base);
  assert.notEqual(name({ start: '2026-01-10T00:00:00Z', end: '2026-01-11T00:00:00Z' }), w1);
  assert.notEqual(name({ start: '2026-01-11T00:00:00Z' }), w1);

  const groups = [name({ depth: '0' }), name({ depth: '10' }), name({ layout: 'stations' }), name({ depth: '2.5' })];
  assert.match(groups[0], /_GRID_SURFACE_/);
  assert.match(groups[1], /_GRID_D10_/);
  assert.match(groups[2], /_STATIONS_SURFACE_MERGED_/);
  assert.match(groups[3], /_GRID_D2P5_/);
  assert.equal(new Set([base, ...groups]).size, 5, 'the files[] groups of one box have distinct names');
  assert.notEqual(name({ source: 'A' }), name({ source: 'D' }));
  assert.notEqual(name({ res: '2' }), base);
  assert.notEqual(name({ layout: 'stations', step: 'PT1H' }), groups[2], 'distinct per step');
  assert.notEqual(name({ bbox: '4.5,52.5,5.9,54' }), base);

  // One candidate depth: its slug; the name does not need the depth parameter.
  const only = stateOf({ grib: { 'd.grb2': atDepth(A(), 10) }, stack: [{ id: 'D', type: 'grib2', files: ['d.grb2'] }] }).state;
  const r = parsed({ bbox: W });
  assert.match(s111FileName(r, contrib(only, r).depths), /_GRID_D10_MERGED_/);

  const weird = parsed({ bbox: W, source: '  Grib:Sub/Dir/ÄÖ file (v2).grb2 ' + 'x'.repeat(80) });
  const n = s111FileName(weird, []);
  assert.match(n, /^111TCSK_GRID_SURFACE_[A-Z0-9_]{1,40}_[0-9A-F]{8}\.h5$/);
  // S-100 dataset naming: product number, producer code, then only upper case A-Z 0-9 and single underscores.
  for (const f of [base, ...groups, n]) assert.match(f, /^111TCSK(_[A-Z0-9]+)+\.h5$/, f);
});

// ── If-None-Match ──

test('ifNoneMatch: weak comparison, lists, *, arrays, quoted commas, malformed', () => {
  const e = 'W/"s111-abc"';
  assert.equal(ifNoneMatch('W/"s111-abc"', e), true);
  assert.equal(ifNoneMatch('"s111-abc"', e), true, 'W/ on the header side missing');
  assert.equal(ifNoneMatch('* garbage', e), false, 'trailing junk after *');
  assert.equal(ifNoneMatch('"s111-abc" junk', e), false, 'trailing junk after a tag');
  assert.equal(ifNoneMatch('"s111-abc"  ,"x"', e), true, 'spaces before the comma are fine');
  assert.equal(ifNoneMatch('"x", *', e), false, '* is only valid alone');
  assert.equal(ifNoneMatch('*, "s111-abc"', e), false);
  assert.equal(ifNoneMatch(' * ', e), true);
  assert.equal(ifNoneMatch('"x" , "s111-abc" \t', e), true);
  assert.equal(ifNoneMatch('W/"s111-abc"', '"s111-abc"'), true, 'W/ on the tag side missing');
  assert.equal(ifNoneMatch('"s111-abc"', '"s111-abc"'), true);
  assert.equal(ifNoneMatch('"x", W/"s111-abc" ,"y"', e), true, 'list');
  assert.equal(ifNoneMatch('"x","y"', e), false);
  assert.equal(ifNoneMatch('*', e), true);
  assert.equal(ifNoneMatch(' * ', e), true);
  assert.equal(ifNoneMatch('"x", *', e), false);
  assert.equal(ifNoneMatch('"*"', e), false, 'a quoted star is an ordinary tag');
  assert.equal(ifNoneMatch(['"x"', 'W/"s111-abc"'], e), true, 'array of header lines');
  assert.equal(ifNoneMatch(['"x"', '"y"'], e), false);
  assert.equal(ifNoneMatch(undefined, e), false);
  assert.equal(ifNoneMatch(5, e), false);
  assert.equal(ifNoneMatch('', e), false);
  assert.equal(ifNoneMatch('"a,b", "s111-abc"', e), true, 'a comma inside quotes is no separator');
  assert.equal(ifNoneMatch('"s111-abc,x"', e), false);
  assert.equal(ifNoneMatch('"a,s111-abc"', e), false);
  assert.equal(ifNoneMatch('"a,b"', 'W/"a,b"'), true, 'the tag may hold a comma');
  // Malformed entries never match, and do not hide a good one after the next comma.
  for (const m of ['s111-abc', 'W/s111-abc', '"s111-abc', 's111-abc"', 'W/', '"s111-abc"x', '**', 'W/*', ',,', 'w/"s111-abc"'])
    assert.equal(ifNoneMatch(m, e), false, m);
  assert.equal(ifNoneMatch('bogus, "s111-abc"', e), true);
  assert.equal(ifNoneMatch('"s111-abc', '"s111-abc"'), false);
});

// ── Issued ──

test('s111Issued: newest lastUpdated of the contributors, else the request start', () => {
  const t1 = '2026-01-01T00:00:00.000Z';
  const t2 = '2026-01-05T12:00:00.000Z';
  assert.equal(s111Issued([{ updatedMs: Date.parse(t1) }, { updatedMs: Date.parse(t2) }, { updatedMs: null }], 42), Date.parse(t2));
  assert.equal(s111Issued([{ updatedMs: null }], 42), 42);
  assert.equal(s111Issued([], 42), 42);
  const { state } = stateOf({ grib: { 'a.grb2': A() }, stack: [STACK[0]] });
  const c = contrib(state, parsed({ bbox: W })).contributors;
  assert.ok(s111Issued(c, 1) > 1e12, 'a real file mtime');
});

test('parseS111Query: calendar validation, depth decimals, a non-finite clock throws', () => {
  assert.equal(parsed({ bbox: W, start: '2024-02-29T00:00:00Z' }).start, Date.UTC(2024, 1, 29), 'a leap day');
  assert.equal(parsed({ bbox: W, start: '2026-01-01T24:00:00Z' }).start, Date.UTC(2026, 0, 2), '24:00:00 is the end of the day');
  assert.equal(parsed({ bbox: W, start: '2026-01-01T00:00:00.250+05:30' }).start, Date.UTC(2025, 11, 31, 18, 30, 0, 250));
  for (const d of ['0', '5', '2.5', '0.5', '10.25']) assert.equal(parsed({ bbox: W, depth: d }).depth, Number(d));
  assert.throws(() => parseS111Query({ bbox: W }, NaN), RangeError);
  assert.throws(() => parseS111Query({ bbox: W }, Infinity), RangeError);
});

test('s111Versions: the plugin version and (when installed) the @dirkwa/s-100 version are read', () => {
  const v = s111Versions();
  assert.match(v.plugin, /^\d+\.\d+\.\d+/);
  // The package is optional: 'none' when it is not installed.
  if (v.s100 !== 'none') assert.match(v.s100, /^\d+\.\d+\.\d+/);
  assert.equal(s111Versions(), v, 'memoised');
});

// ── Contributors: what the samplers consult ──

test('s111Contributing: a coarse higher-priority grid with no node in the box contributes, for both layouts', () => {
  const coarse = uvFields(50, 2, 2, 6, { u: 0.4, v: 0.2, forecastHours: 0 }); // nodes at 2,4,6,...: none inside the box below
  const { state, gribDir } = stateOf({
    grib: { 'c.grb2': coarse, 'a.grb2': A() },
    stack: [
      { id: 'C', type: 'grib2', files: ['c.grb2'] },
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
    ],
  });
  const small = '5.12,53.12,5.18,53.18';
  const grid = contrib(state, parsed({ bbox: small }));
  assert.ok(
    grid.contributors.some((x) => x.id === 'C'),
    'C reaches the box without a node in it',
  );
  assert.ok(grid.contributors.some((x) => x.id === 'A'));
  const req = parsed({ bbox: small });
  const before = s111Etag(state, req);
  touch(path.join(gribDir!, 'c.grb2'));
  assert.notEqual(s111Etag(state, req), before, 'rewriting the coarse file moves the ETag');

  // With a station dataset too: both layouts see C.
  const mixed = stateOf({
    grib: { 'c.grb2': coarse },
    utcef: { 'u.utcef': [['S1', 53.15, 5.15]] },
    stack: [
      { id: 'C', type: 'grib2', files: ['c.grb2'] },
      { id: 'UA', type: 'utcef', files: ['u.utcef'] },
    ],
  });
  for (const layout of ['grid', 'stations'] as const) {
    const ids = contrib(mixed.state, parsed({ bbox: small, layout })).contributors.map((x) => x.id);
    assert.ok(ids.includes('C') && ids.includes('UA'), `${layout}: ${ids}`);
  }
});

test('s111Etag: source=grib:<file> and source=utcef:<file> of an owned file follow that file', () => {
  const { state, gribDir, utcefDir } = stateOf({
    grib: { 'a.grb2': A() },
    utcef: { 'u.utcef': [['S1', 53.0, 5.0]] },
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'UA', type: 'utcef', files: ['u.utcef'] },
    ],
  });
  const g = parsed({ bbox: W, source: 'grib:a.grb2' });
  const u = parsed({ bbox: W, source: 'utcef:u.utcef', layout: 'stations' });
  assert.deepEqual(
    contrib(state, g).contributors.map((c) => c.files.map((f) => f[0])),
    [['a.grb2']],
  );
  assert.deepEqual(
    contrib(state, u).contributors.map((c) => c.files.map((f) => f[0])),
    [['u.utcef']],
  );
  const [eg, eu] = [s111Etag(state, g), s111Etag(state, u)];
  touch(path.join(gribDir!, 'a.grb2'));
  assert.notEqual(s111Etag(state, g), eg);
  assert.equal(s111Etag(state, u), eu);
  touch(path.join(utcefDir!, 'u.utcef'));
  assert.notEqual(s111Etag(state, u), eu);
});

test('s111Contributing: unknown ids, the other layout and an empty box are error results, not ETags', () => {
  const { state } = stateOf({
    grib: { 'a.grb2': A() },
    utcef: { 'u.utcef': [['S1', 53.0, 5.0]] },
    stack: [
      { id: 'A', type: 'grib2', files: ['a.grb2'] },
      { id: 'UA', type: 'utcef', files: ['u.utcef'] },
    ],
  });
  const err = (q: Record<string, unknown>) => contribErr(state, parsed({ bbox: W, ...q }));
  assert.equal(err({ source: 'nope' }).status, 400);
  assert.match(err({ source: 'nope' }).error, /unknown source 'nope'/);
  assert.equal(err({ source: 'grib:zzz.grb2' }).status, 400);
  assert.equal(err({ source: 'UA' }).status, 400, 'a station dataset as layout=grid');
  assert.match(err({ source: 'UA' }).error, /not a GRIB dataset/);
  assert.equal(err({ source: 'utcef:u.utcef' }).status, 400);
  assert.equal(err({ source: 'A', layout: 'stations' }).status, 400, 'a GRIB dataset as layout=stations');
  assert.match(err({ source: 'A', layout: 'stations' }).error, /layout=grid/);
  assert.equal(err({ source: 'grib:a.grb2', layout: 'stations' }).status, 400);
  assert.equal(err({ source: 'utcef:zzz', layout: 'stations' }).status, 400);
  // Known data, nothing in the box: 404.
  const far = { bbox: '100,10,101,11' };
  assert.equal(contribErr(state, parsed({ ...far, source: 'A' })).status, 404);
  assert.equal(contribErr(state, parsed({ ...far })).status, 404, 'merged grid, no GRIB near');
  assert.equal(contribErr(state, parsed({ ...far, layout: 'stations' })).status, 404);
  assert.equal(contribErr(state, parsed({ ...far, source: 'UA', layout: 'stations' })).status, 404);
  assert.throws(() => s111Etag(state, parsed({ bbox: W, source: 'nope' })));
});

test('s111Etag: a far-away unowned UTCEF file does not move it; a near one does', () => {
  const { state, utcefDir } = stateOf({
    grib: { 'a.grb2': A() },
    utcef: { 'far.utcef': [['F1', -40, 150]], 'near.utcef': [['N1', 53.0, 5.0]] },
    stack: [{ id: 'A', type: 'grib2', files: ['a.grb2'] }],
  });
  for (const layout of ['grid', 'stations'] as const) {
    const req = parsed({ bbox: W, layout });
    const files = contrib(state, req).contributors.flatMap((c) => (c.kind === 'utcef' ? c.files.map((f) => f[0]) : []));
    assert.deepEqual(files, ['near.utcef'], layout);
  }
  const req = parsed({ bbox: W });
  const base = s111Etag(state, req);
  const issued = s111Issued(contrib(state, req).contributors, 0);
  touch(path.join(utcefDir!, 'far.utcef'), 3_600_000);
  assert.equal(s111Etag(state, req), base, 'an unrelated file');
  assert.equal(s111Issued(contrib(state, req).contributors, 0), issued, 'and it is not the issue time');
  touch(path.join(utcefDir!, 'near.utcef'));
  assert.notEqual(s111Etag(state, req), base);
});

test('s111Issued: the legacy harmonic pair (two signatures in one string) gives the newest file mtime', () => {
  const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const data = loadHarmonicsDir(fixtures);
  assert.ok(data.loadedSig?.includes('|'), 'the premise: one signature per file, joined');
  const st = data.stations.find((x) => x.isCurrent && isVectorCapable(x))!;
  const state: ApiState = { data, error: null };
  const req = parsed({ bbox: `${st.longitude - 0.2},${st.latitude - 0.2},${st.longitude + 0.2},${st.latitude + 0.2}`, layout: 'stations' });
  const c = contrib(state, req).contributors.filter((x) => x.kind === 'legacy');
  assert.equal(c.length, 1);
  const newest = Math.max(...data.loadedSig!.split('|').map((p) => Number(p.split(':')[1])));
  assert.equal(c[0].updatedMs, newest);
  assert.equal(s111Issued(c, 7), newest);
});

test('s111Etag: it follows the LOADED data, not the live disk (a replaced file counts after the reload)', () => {
  const dir = gribDirOf({ 'a.grb2': A() });
  const state: ApiState = {
    data: null,
    error: null,
    preferGrib: true,
    grib: createGribSource(dir, 3_600_000), // never re-checks by itself
    datasetRank: () => [{ id: 'A', type: 'grib2', files: ['a.grb2'] }],
  };
  const req = parsed({ bbox: W });
  const base = s111Etag(state, req); // loads
  const issued = s111Issued(contrib(state, req).contributors, 0);
  fs.writeFileSync(path.join(dir, 'a.grb2'), fs.readFileSync(path.join(dir, 'a.grb2')));
  touch(path.join(dir, 'a.grb2'), 60_000);
  assert.equal(s111Etag(state, req), base, 'replaced on disk, not reloaded: old bytes, old ETag');
  assert.equal(s111Issued(contrib(state, req).contributors, 0), issued);
  state.grib!.invalidate();
  state.grib!.get();
  assert.notEqual(s111Etag(state, req), base, 'after the reload');
  assert.ok(s111Issued(contrib(state, req).contributors, 0) > issued);
});

test('s111Etag: a file that fails to parse is no contributor: touching it moves neither the ETag nor issued', () => {
  const { state, utcefDir } = stateOf({
    utcef: { 'near.utcef': [['N1', 53.0, 5.0]] },
    stack: [{ id: 'B', type: 'utcef', files: ['near.utcef', 'broken.utcef'] }],
  });
  fs.writeFileSync(path.join(utcefDir!, 'broken.utcef'), '{ not json');
  const req = parsed({ bbox: W, layout: 'stations', source: 'B' });
  const files = (): string[] => contrib(state, req).contributors.flatMap((c) => c.files.map((f) => f[0]));
  const base = s111Etag(state, req);
  const issued = s111Issued(contrib(state, req).contributors, 0);
  assert.deepEqual(files(), ['near.utcef'], 'the broken file has no load signature, so it is not listed');
  touch(path.join(utcefDir!, 'broken.utcef'), 3_600_000);
  assert.equal(s111Etag(state, req), base);
  assert.equal(s111Issued(contrib(state, req).contributors, 0), issued);
});

test('duplicate-drop records are tuples: ids or file names containing "|" cannot collide', () => {
  // The old `id|loser|winner` text read both of these as `x|b|c.utcef|a.utcef`.
  assert.notEqual(dupRecord('x|b', 'c.utcef', 'a.utcef'), dupRecord('x', 'b|c.utcef', 'a.utcef'));
  assert.equal(dupRecord('x', 'b', 'a'), dupRecord('x', 'b', 'a'));
  assert.deepEqual(JSON.parse(dupRecord('x', 'b', 'a')), ['x', 'b', 'a']);
  // And a real load with two dropped ids digests to something non-empty, none to ''.
  const { state } = stateOf({ utcef: { 'a.utcef': [['x', 53, 5]], 'c.utcef': [['x', 53.1, 5.1]] } });
  assert.notEqual(state.utcef!.get()!.dupSig, '');
  assert.equal(stateOf({ utcef: { 'a.utcef': [['x', 53, 5]] } }).state.utcef!.get()!.dupSig, '');
});

test('s111Etag: a far file that drops a duplicate station id of a near file moves the ETag (and the stations answer)', () => {
  const near: UtcefStationSpec[] = [
    ['N1', 53.0, 5.0],
    ['N2', 53.1, 5.1],
  ];
  const { state, utcefDir } = stateOf({ utcef: { 'b-near.utcef': near, 'a-far.utcef': [['F1', -40, 150]] } });
  const req = parsed({ bbox: W, layout: 'stations' });
  const base = s111Etag(state, req);
  // The far file (listed first) now also carries id N1, elsewhere: it wins and the near file loses its N1.
  const doc = JSON.parse(fs.readFileSync(path.join(utcefDir!, 'a-far.utcef'), 'utf8'));
  doc.dataset.features.push({ ...doc.dataset.features[0], id: 'N1', geometry: { type: 'Point', coordinates: [151, -41] } });
  fs.writeFileSync(path.join(utcefDir!, 'a-far.utcef'), JSON.stringify(doc));
  assert.notEqual(s111Etag(state, req), base, 'the duplicate drop is part of the ETag');
});

test('UTCEF: a file replaced while it is read is skipped, and the source reloads at its next check', () => {
  const { state, utcefDir } = stateOf({ utcef: { 'u.utcef': [['S1', 53.2, 5.2]] } });
  const target = path.join(utcefDir!, 'u.utcef');
  const real = fsCjs.statSync;
  let calls = 0;
  // The directory scan (first stat) sees the real file; inside the load every stat differs from the one before: it keeps
  // changing under the loader. The next scan sees the real file again, so only the retry flag can force the reload.
  (fsCjs as any).statSync = (p: unknown, ...rest: unknown[]) => {
    const st = (real as any)(p, ...rest);
    if (p !== target) return st;
    return ++calls === 1 ? st : Object.assign(Object.create(st), { size: st.size, mtimeMs: st.mtimeMs + calls });
  };
  syncBuiltinESMExports();
  try {
    const unstable = state.utcef!.get();
    assert.ok(unstable?.retry, 'the load reports a skipped file');
    assert.equal(unstable!.currentStations.length, 0, 'left out this round');
  } finally {
    (fsCjs as any).statSync = real;
    syncBuiltinESMExports();
  }
  const settled = state.utcef!.get();
  assert.equal(settled?.currentStations.length, 1, 'the next check reloads even though the directory signature did not change');
  assert.equal(settled!.retry, undefined);
});

test('UTCEF: an unstable file skipped, then every file deleted: the next check reloads to nothing (retry is not the empty signature)', () => {
  const { state, utcefDir } = stateOf({ utcef: { 'u.utcef': [['S1', 53.2, 5.2]] } });
  const target = path.join(utcefDir!, 'u.utcef');
  const real = fsCjs.statSync;
  let calls = 0;
  (fsCjs as any).statSync = (p: unknown, ...rest: unknown[]) => {
    const st = (real as any)(p, ...rest);
    if (p !== target) return st;
    return ++calls === 1 ? st : Object.assign(Object.create(st), { size: st.size, mtimeMs: st.mtimeMs + calls });
  };
  syncBuiltinESMExports();
  try {
    assert.ok(state.utcef!.get()?.retry);
  } finally {
    (fsCjs as any).statSync = real;
    syncBuiltinESMExports();
  }
  fs.rmSync(target);
  const after = state.utcef!.get();
  assert.equal(after?.currentStations.length ?? 0, 0, 'the deleted station is gone');
  assert.equal(after?.retry, undefined, 'the reload cleared the retry flag');
});

test('GRIB source: a file that keeps changing while read is skipped (GRIB retries at the next check)', () => {
  const { state, gribDir } = stateOf({ grib: { 'a.grb2': series([0, 1, 2, 3]) } });
  const target = path.join(gribDir!, 'a.grb2');
  const real = fsCjs.statSync;
  let calls = 0;
  (fsCjs as any).statSync = (p: unknown, ...rest: unknown[]) => {
    const st = (real as any)(p, ...rest);
    if (p !== target) return st;
    return ++calls === 1 ? st : Object.assign(Object.create(st), { size: st.size, mtimeMs: st.mtimeMs + calls });
  };
  syncBuiltinESMExports();
  try {
    const unstable = state.grib!.get();
    assert.ok(unstable?.retry, 'reports the skipped file');
    assert.equal(unstable!.files.length, 0);
  } finally {
    (fsCjs as any).statSync = real;
    syncBuiltinESMExports();
  }
  const settled = state.grib!.get();
  assert.equal(settled?.files.length, 1, 'reloaded although the directory signature matches');
  assert.equal(settled!.retry, undefined);
});

test('legacy harmonics: files that keep changing while read load with an unstable: signature; ETag and issued cope', () => {
  const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const real = fsCjs.statSync;
  let calls = 0;
  (fsCjs as any).statSync = (p: unknown, ...rest: unknown[]) => {
    const st = (real as any)(p, ...rest);
    if (typeof p !== 'string' || !/HARMONIC/i.test(p)) return st;
    return Object.assign(Object.create(st), { size: st.size, mtimeMs: st.mtimeMs + ++calls });
  };
  syncBuiltinESMExports();
  let data;
  try {
    data = loadHarmonicsDir(fixtures);
  } finally {
    (fsCjs as any).statSync = real;
    syncBuiltinESMExports();
  }
  assert.ok(data.loadedSig?.startsWith('unstable:'), data.loadedSig);
  assert.ok(data.stations.length > 0, 'the bytes were still parsed');
  const st = data.stations.find((x) => x.isCurrent && isVectorCapable(x))!;
  const state: ApiState = { data, error: null };
  const req = parsed({ bbox: `${st.longitude - 0.2},${st.latitude - 0.2},${st.longitude + 0.2},${st.latitude + 0.2}`, layout: 'stations' });
  const c = contrib(state, req).contributors.filter((x) => x.kind === 'legacy');
  assert.equal(c.length, 1);
  assert.equal(c[0].updatedMs, null);
  assert.equal(s111Issued(c, 7), 7, 'no NaN: falls back to the request start');
  assert.match(s111Etag(state, req), /^W\/"s111-[0-9a-f]{20}"$/);
});
