// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /s111` request handling, the pure parts (subproject 6 of docs/s100-design.md): the query parser, the weak
 * ETag, the file name and the `If-None-Match` comparison. No route, no queue and no writer call lives here.
 *
 * Loaded lazily with the other S-100 code; keeps no state but two memoised version strings (they cannot change without
 * a restart).
 *
 * The ETag is WEAK (`W/"s111-..."`): the HDF5 writer embeds one-second object-header timestamps, so two writes of the same
 * data are not byte-identical, but they are semantically the same file. It is computed from metadata only (the
 * `/coverage` source ETags of every dataset that can claim nodes, plus the normalised request): nothing is sampled.
 */

import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';

import type { ApiState } from './api.js';
import { BboxWrap, parseBboxWrap } from './bbox.js';
import { S111Contributor, s111Contributors, sourceTypeOrder } from './s100Coverage.js';
import { MAX_EPOCH_MS, S100_DEFAULT_BUDGET, S100_MAX_STEPS } from './s100Sample.js';
import { S100_DEFAULT_STEP_MS } from './s100SampleStations.js';
import { S111_PRECISION } from './s100Types.js';

/** Bump only when the file layout logic changes (what is written for the same samples). Part of every ETag. */
export const S111_SCHEMA = 1;

const HOUR_MS = 3_600_000;
/** `end` default: this long after `start`. */
export const S111_DEFAULT_WINDOW_MS = 96 * HOUR_MS;

export type S111Layout = 'grid' | 'stations';

/** A validated `/s111` request. */
export interface S111Request {
  box: BboxWrap;
  /** Epoch ms. */
  start: number;
  end: number;
  /** The caller omitted the parameter: the window then follows the clock (the hour, +96 h). */
  startDefaulted: boolean;
  endDefaulted: boolean;
  layout: S111Layout;
  /** `'merged'` or a dataset id as `/coverage` lists it. */
  source: string;
  /** Metres below the surface; absent = the source's own depth(s). Grid only. */
  depth?: number;
  /** Node stride (1 = every node). Grid only; 1 for stations. */
  res: number;
  /** Stations only. */
  stepMs?: number;
}

export interface S111QueryError {
  status: 400;
  error: string;
}

const bad = (error: string): S111QueryError => ({ status: 400, error });

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

function parseTime(raw: string, name: string): number | S111QueryError {
  if (!DATE_TIME.test(raw)) return bad(`${name} must be an ISO 8601 date-time with a time zone, such as 2026-01-01T00:00:00Z`);
  const t = Date.parse(raw);
  if (!Number.isFinite(t) || Math.abs(t) > MAX_EPOCH_MS) return bad(`${name} must be a representable time`);
  return t;
}

const DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/** ISO 8601 duration of whole seconds (days, hours, minutes, seconds; no weeks, months or years) in ms, or null. */
export function parseIsoDurationMs(raw: string): number | null {
  const m = DURATION.exec(raw);
  if (!m || raw === 'P' || raw.endsWith('T')) return null;
  const n = (s: string | undefined): number => (s === undefined ? 0 : Number(s));
  const ms = (n(m[1]) * 86400 + n(m[2]) * 3600 + n(m[3]) * 60 + n(m[4])) * 1000;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * Parses and normalises the `/s111` query. `nowMs` only matters for an omitted `start` (the current UTC hour).
 * A repeated parameter is a 400; unknown parameters are ignored.
 */
export function parseS111Query(query: Record<string, unknown>, nowMs: number): S111Request | S111QueryError {
  const get = (name: string): string | undefined | S111QueryError => {
    const v = query[name];
    if (v === undefined) return undefined;
    if (Array.isArray(v)) return bad(`${name} must be given once`);
    if (typeof v !== 'string') return bad(`${name} must be a string`);
    return v;
  };
  const raw: Record<string, string | undefined> = {};
  for (const name of ['bbox', 'start', 'end', 'step', 'res', 'source', 'layout', 'depth']) {
    const v = get(name);
    if (typeof v === 'object') return v;
    raw[name] = v;
  }

  if (raw.bbox === undefined) return bad('bbox is required: "west,south,east,north"');
  const box = parseBboxWrap(raw.bbox);
  if ('error' in box) return bad(box.error);

  const layout = raw.layout ?? 'grid';
  if (layout !== 'grid' && layout !== 'stations') return bad('layout must be "grid" or "stations"');

  const source = raw.source ?? 'merged';
  if (source === '') return bad('source must not be empty');

  let start: number;
  const startDefaulted = raw.start === undefined;
  if (raw.start === undefined) {
    if (!Number.isFinite(nowMs)) return bad('the clock is not a time');
    start = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  } else {
    const t = parseTime(raw.start, 'start');
    if (typeof t === 'object') return t;
    start = t;
  }
  let end: number;
  const endDefaulted = raw.end === undefined;
  if (raw.end === undefined) {
    end = start + S111_DEFAULT_WINDOW_MS;
  } else {
    const t = parseTime(raw.end, 'end');
    if (typeof t === 'object') return t;
    end = t;
  }
  if (Math.abs(end) > MAX_EPOCH_MS) return bad('end must be a representable time');
  if (end < start) return bad('end must not be before start');

  if (layout === 'grid') {
    if (raw.step !== undefined) return bad("step is not allowed with layout=grid (a grid file uses the source's own times)");
    let res = 1;
    if (raw.res !== undefined) {
      if (!/^\d+$/.test(raw.res) || !Number.isSafeInteger(Number(raw.res)) || Number(raw.res) < 1)
        return bad('res must be an integer >= 1');
      res = Number(raw.res);
    }
    let depth: number | undefined;
    if (raw.depth !== undefined) {
      const d = raw.depth.trim() === '' ? NaN : Number(raw.depth);
      if (!Number.isFinite(d) || d < 0) return bad('depth must be a number >= 0 (metres below the surface)');
      depth = d + 0; // no -0
    }
    return { box, start, end, startDefaulted, endDefaulted, layout, source, ...(depth !== undefined ? { depth } : {}), res };
  }

  if (raw.res !== undefined) return bad('res is not allowed with layout=stations');
  if (raw.depth !== undefined) return bad('depth is not allowed with layout=stations');
  let stepMs = S100_DEFAULT_STEP_MS;
  if (raw.step !== undefined) {
    const s = parseIsoDurationMs(raw.step);
    if (s === null) return bad('step must be an ISO 8601 duration of whole seconds, such as PT30M or PT1H');
    stepMs = s;
  }
  if (start % 1000 !== 0) return bad('start must be a whole second with layout=stations');
  return { box, start, end, startDefaulted, endDefaulted, layout, source, res: 1, stepMs };
}

// ── Versions (read once per module load) ──

let versions: { plugin: string; s100: string } | undefined;

function readVersions(): { plugin: string; s100: string } {
  if (versions) return versions;
  const req = createRequire(import.meta.url);
  let plugin = 'unknown';
  let s100 = 'none';
  try {
    plugin = String(req('../package.json').version);
  } catch {
    /* keep 'unknown' */
  }
  try {
    s100 = String(req('@dirkwa/s-100/package.json').version);
  } catch {
    /* not installed or not resolvable: 'none' */
  }
  return (versions = { plugin, s100 });
}

const sha = (s: string): string => crypto.createHash('sha1').update(s).digest('hex');

const boxNumbers = (b: BboxWrap): number[] => [b.west, b.south, b.east, b.north];

/** The datasets whose bytes can end up in the file (see {@link s111Etag}), in priority order, and what orders them. */
export interface S111Contributing {
  contributors: S111Contributor[];
  datasetOrder: Array<string | null>;
  reach: number;
}

/**
 * Merged: EVERY dataset of the box's resolve context, any type (a higher-priority source of the other layout, or a station
 * outside the box but within reach, claims nodes and changes the bytes). An explicit source: only that dataset.
 */
export function s111Contributing(state: ApiState, req: S111Request): S111Contributing {
  const { ctx, reach, contributors } = s111Contributors(state, req.box);
  return {
    contributors: req.source === 'merged' ? contributors : contributors.filter((c) => c.id === req.source),
    datasetOrder: ctx.snapshot.map((l) => l.datasetId ?? null),
    reach,
  };
}

/** The request as hashed: numbers, no clock-derived defaults beyond what the caller sees in `start` / `end`. */
const requestKey = (req: S111Request): unknown[] => [
  boxNumbers(req.box),
  req.start,
  req.end,
  req.layout,
  req.source,
  req.depth ?? null,
  req.res,
  req.stepMs ?? null,
];

/**
 * Weak ETag of the file for this request: `W/"s111-<hex>"`. Sync and cheap (a few stats, nothing sampled); call it
 * again right before sampling to detect a change during the wait. `pre` reuses an earlier {@link s111Contributing}.
 */
export function s111Etag(state: ApiState, req: S111Request, pre: S111Contributing = s111Contributing(state, req)): string {
  const v = readVersions();
  const h = sha(
    JSON.stringify([
      S111_SCHEMA,
      v.plugin,
      v.s100,
      S111_PRECISION,
      S100_DEFAULT_BUDGET,
      S100_MAX_STEPS,
      pre.contributors.map((c) => [c.id, c.layout, c.depth, c.etag]),
      pre.datasetOrder,
      sourceTypeOrder(state),
      pre.reach,
      requestKey(req),
    ]),
  );
  return `W/"s111-${h.slice(0, 20)}"`;
}

// ── File name ──

/** Metres, compact and filename-safe: 10 -> `10`, 2.5 -> `2.5`. */
const compactMetres = (m: number): string => String(Number(m.toFixed(3))).replace(/[^0-9.]/g, '-');

const depthSlug = (m: number): string => (m === 0 ? 'surface' : `d${compactMetres(m)}`);

function sourceSlug(source: string): string {
  if (source === 'merged') return 'merged';
  const s = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s === '' ? 'source' : s;
}

/** The depths (metres; 0 = surface) of the grid entries that could answer this request, from {@link s111Contributing}. */
export function s111DepthEntries(contributing: S111Contributing): number[] {
  const set = new Set<number>();
  for (const c of contributing.contributors) if (c.layout === 'grid') set.add(c.depth ?? 0);
  return [...set].sort((a, b) => a - b);
}

/**
 * `S111_tidal-currents_<grid|stations>_<depth>_<source>_<hash8>.h5`. Built from the request and the candidate depth entries
 * only (nothing sampled), so a 304 and a 200 carry the same name. A window the caller did not give stays out of the hash:
 * the name is stable from hour to hour, and a client's next download replaces the file.
 */
export function s111FileName(req: S111Request, depthEntries: readonly number[]): string {
  let slug: string;
  if (req.layout === 'stations') slug = 'surface';
  else if (req.depth !== undefined) slug = depthSlug(req.depth);
  else {
    const distinct = new Set(depthEntries);
    slug = distinct.size > 1 ? 'dauto' : distinct.size === 1 ? depthSlug([...distinct][0]) : 'surface';
  }
  const hash = sha(
    JSON.stringify([
      boxNumbers(req.box),
      req.layout,
      req.source,
      req.depth ?? null,
      req.res,
      req.stepMs ?? null,
      req.startDefaulted ? null : req.start,
      req.endDefaulted ? null : req.end,
    ]),
  ).slice(0, 8);
  return `S111_tidal-currents_${req.layout}_${slug}_${sourceSlug(req.source)}_${hash}.h5`;
}

// ── If-None-Match ──

/** Opaque tags of an entity-tag list header, a bare `*` as null; malformed entries are skipped. */
function opaqueTags(header: string): Array<string | null> {
  const out: Array<string | null> = [];
  let i = 0;
  const n = header.length;
  while (i < n) {
    while (i < n && (header[i] === ' ' || header[i] === '\t' || header[i] === ',')) i++;
    if (i >= n) break;
    const itemStart = i;
    if (header[i] === '*') {
      i++;
      if (i >= n || /[ \t,]/.test(header[i])) out.push(null);
    } else {
      if (header.startsWith('W/', i)) i += 2;
      if (header[i] === '"') {
        const close = header.indexOf('"', i + 1);
        if (close > 0) {
          const tag = header.slice(i + 1, close);
          i = close + 1;
          if (i >= n || /[ \t,]/.test(header[i])) out.push(tag);
        }
      }
    }
    // Skip the rest of a malformed item: to the next comma outside quotes.
    if (i === itemStart) i++;
    let quoted = false;
    while (i < n && (quoted || header[i] !== ',')) {
      if (header[i] === '"') quoted = !quoted;
      i++;
    }
  }
  return out;
}

/**
 * RFC 9110 `If-None-Match` with the weak comparison: true when the header lists the tag (the `W/` prefix on either side is
 * ignored) or is `*`. A string, or an array of header lines (joined as a list).
 */
export function ifNoneMatch(header: unknown, etag: string): boolean {
  const text = Array.isArray(header) ? header.filter((h): h is string => typeof h === 'string').join(',') : header;
  if (typeof text !== 'string' || text === '') return false;
  const mine = opaqueTags(etag).filter((t): t is string => t !== null);
  return opaqueTags(text).some((t) => t === null || mine.includes(t));
}

// ── Issue time ──

/**
 * The data's issue time (epoch ms): the newest `lastUpdated` among the contributing datasets, else `fallbackMs`
 * (the request start).
 */
export function s111Issued(contributing: ReadonlyArray<Pick<S111Contributor, 'lastUpdated'>>, fallbackMs: number): number {
  let max = -Infinity;
  for (const c of contributing) {
    const t = c.lastUpdated === null ? NaN : Date.parse(c.lastUpdated);
    if (Number.isFinite(t) && t > max) max = t;
  }
  return Number.isFinite(max) ? max : fallbackMs;
}
