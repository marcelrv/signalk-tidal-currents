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
 * data are not byte-identical, but they are semantically the same file. It is computed from metadata only (the load
 * signatures of the files the samplers consult, the manifest versions, the duplicate-station digest and the normalised
 * request): nothing is sampled.
 */

import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';

import type { ApiState } from './api.js';
import { BboxWrap, createResolveCtxForBox, parseBboxWrap, resolverBbox } from './bbox.js';
import { isVectorCapable } from './predict.js';
import { ResolveCtx, stationReachKm, utcefLayerFilesReaching } from './resolve.js';
import { sourceTypeOrder } from './s100Coverage.js';
import { MAX_EPOCH_MS, S100_DEFAULT_BUDGET, S100_MAX_STEPS } from './s100Sample.js';
import { S100_DEFAULT_STEP_MS, ranksIn } from './s100SampleStations.js';
import { selectExplicitSource } from './s100Source.js';
import { S100_PRODUCER_CODE, S111_PRECISION, legacyHarmonicLabel, s100NameSlug } from './s100Types.js';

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

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))$/i;

const daysIn = (y: number, m: number): number =>
  m === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;

export function parseTime(raw: string, name: string): number | S111QueryError {
  const m = DATE_TIME.exec(raw);
  const msg = `${name} must be an ISO 8601 date-time with a time zone, such as 2026-01-01T00:00:00Z`;
  if (!m) return bad(msg);
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const sec = m[6] === undefined ? 0 : Number(m[6]);
  const fracZero = m[7] === undefined || /^\.0+$/.test(m[7]);
  // Calendar and clock ranges: 2026-02-30 is not a date, 24:00:00 (end of day) is valid ISO 8601, a leap second is refused.
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return bad(msg);
  if (mi > 59 || sec > 59 || h > 24 || (h === 24 && (mi !== 0 || sec !== 0 || !fracZero))) return bad(msg);
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return bad(msg);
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
  // A server fault (the caller's clock), not a bad request: the endpoint answers it with a 500.
  if (!Number.isFinite(nowMs)) throw new RangeError('parseS111Query: nowMs must be a finite time');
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
      // Plain decimals only: 5, 2.5, 0.5 (no sign, exponent, hex, spaces, ".5" or "5.").
      const d = /^\d+(\.\d+)?$/.test(raw.depth) ? Number(raw.depth) : NaN;
      if (!Number.isFinite(d)) return bad('depth must be a number >= 0 (metres below the surface)');
      depth = d;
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

/** The plugin version and the installed `@dirkwa/s-100` version ('none' when it cannot be resolved); read once, they cannot change without a restart. */
export function s111Versions(): { plugin: string; s100: string } {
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

// ── Contributors ──

/**
 * One dataset (or the reaching files of a fallback layer) the samplers consult for a request. What it contributes to the
 * ETag is what is LOADED (the load signature of each file, `size:mtime` as the loader saw it), never the live disk: the
 * loaded data lags the disk by up to the re-check interval, and the bytes come from the loaded data.
 */
export interface S111Contributor {
  kind: 'grib' | 'utcef' | 'legacy';
  /** Stack dataset id, the explicit source, or the legacy label; null for the files of a type-rank fallback layer. */
  id: string | null;
  /** [dataset-relative file, load signature], sorted by file. */
  files: Array<[string, string]>;
  /** Manifest version fields of a stack dataset (cycle, downloadedAt, sha256), when it has some. */
  version: [string, string, string] | null;
  /** Newest of the loaded files' mtimes and the manifest `downloadedAt`, epoch ms; null when neither is known. */
  updatedMs: number | null;
}

/** What the samplers will consult for a request, and what orders it. */
export interface S111Contributing {
  contributors: S111Contributor[];
  /** The distinct depths (m, 0 = surface) of the grid entries that can answer; empty for layout=stations. */
  depths: number[];
  datasetOrder: Array<string | null>;
  reach: number;
  /** The loaded UTCEF data's duplicate-id digest when a UTCEF contributor is present, else null (a far file can drop a station of a near one). */
  dupSig: string | null;
}

/** The request cannot be answered: 400 for an unknown id or the other layout's id, 404 for known data with nothing in the box. */
export interface S111ContributingError {
  status: 400 | 404;
  error: string;
}

/** Newest mtime of a load signature: `size:mtime`, or several of them joined by `|` (the legacy HARMONIC + IDX pair). */
const mtimeOf = (sig: string | undefined): number | null => {
  if (sig?.startsWith('unstable:')) return null; // files that changed while read: no known file version, no issue time
  let best: number | null = null;
  for (const part of sig === undefined ? [] : sig.split('|')) {
    const m = Number(part.split(':')[1]);
    if (Number.isFinite(m) && (best === null || m > best)) best = m;
  }
  return best;
};

/**
 * The contributors of a request, from exactly what the samplers consult (`createResolveCtxForBox`):
 * - merged: every layer of the context, any type. A stack layer is its dataset; a type-rank fallback layer is the files
 *   that can reach the box (GRIB: the series the resolver kept for the box; UTCEF: the files whose station reach meets it).
 *   A higher-priority source claims positions without having a node in the box, so it counts.
 * - explicit source: the one the samplers' own selection (`selectExplicitSource`) resolves, with its files.
 * Sync and cheap: no sampling, no disk access. `prebuilt` = the resolve context to read instead of building one.
 */
export function s111Contributing(state: ApiState, req: S111Request, prebuilt?: ResolveCtx): S111Contributing | S111ContributingError {
  const reach = stationReachKm(state);
  // `prebuilt` must be a context made for this box in the same synchronous block (the job passes the one it samples from).
  const ctx = prebuilt ?? createResolveCtxForBox(state, reach, req.box);
  const vmap = state.datasetVersions?.();
  const out: S111Contributor[] = [];
  const depths = new Set<number>();

  const make = (
    kind: S111Contributor['kind'],
    id: string | null,
    names: Iterable<string>,
    sigs: ReadonlyMap<string, string> | undefined,
  ): void => {
    const files = [...new Set(names)]
      .filter((f) => f !== '')
      .sort()
      .map((f): [string, string] => [f, sigs?.get(f) ?? 'unloaded']);
    const v = id === null ? undefined : vmap?.get(id);
    const str = (x: unknown): string => (typeof x === 'string' ? x : '');
    const version: S111Contributor['version'] = v ? [str(v.cycle), str(v.downloadedAt), str(v.sha256)] : null;
    let updated: number | null = null;
    const bump = (t: number | null): void => {
      if (t !== null && (updated === null || t > updated)) updated = t;
    };
    for (const [, sig] of files) bump(mtimeOf(sig));
    const dl = version ? Date.parse(version[1]) : NaN;
    if (Number.isFinite(dl)) bump(dl);
    out.push({ kind, id, files, version, updatedMs: updated });
  };
  const gribFiles = (layers: ReadonlyArray<{ series?: ReadonlyArray<{ files: readonly string[] }> }>): string[] =>
    layers.flatMap((l) => (l.series ?? []).flatMap((s) => s.files));
  const noteDepths = (layers: ReadonlyArray<{ series?: ReadonlyArray<{ slots: ReadonlyArray<{ depth: number }> }> }>): void => {
    for (const l of layers)
      for (const s of l.series ?? []) for (const sl of s.slots) depths.add(Math.max(0, Math.round(sl.depth * 1e6) / 1e6));
  };
  const legacy = (id: string): void => {
    const h = ctx.harmonics!;
    const files = h.loadedFiles ? [h.loadedFiles.harmonic, h.loadedFiles.idx] : [];
    make('legacy', id, files, new Map(files.map((f) => [f, h.loadedSig ?? 'unloaded'])));
  };

  if (req.source === 'merged') {
    for (const l of ctx.layers) {
      if (l.type === 'grib2') {
        make('grib', l.datasetId ?? null, gribFiles([l]), ctx.grib?.fileSigs);
        if (req.layout === 'grid') noteDepths([l]);
      } else if (l.type === 'utcef') {
        const files = ctx.utcef ? utcefLayerFilesReaching(ctx.utcef, ctx.snapshot, l, resolverBbox(req.box)) : [];
        make('utcef', l.datasetId ?? null, files, ctx.utcef?.fileSigs);
      } else legacy(legacyHarmonicLabel(ctx.snapshot));
    }
    if (req.layout === 'grid' && !ctx.layers.some((l) => l.type === 'grib2'))
      return { status: 404, error: 'no GRIB data in the requested box' };
    if (req.layout === 'stations' && !ctx.layers.some((l) => l.type !== 'grib2'))
      return { status: 404, error: 'no UTCEF or legacy current stations in the requested box' };
  } else {
    const sel = selectExplicitSource(ctx, req.source, req.layout);
    if ('error' in sel) return { status: sel.reason === 'nodata' ? 404 : 400, error: sel.error };
    const none = (): S111ContributingError => ({ status: 404, error: `source '${req.source}' has no data in the requested box` });
    if (sel.kind === 'grib') {
      make('grib', req.source, gribFiles(sel.layers), ctx.grib?.fileSigs);
      noteDepths(sel.layers);
    } else if (sel.kind === 'utcef') {
      if (!ctx.utcef || !ctx.utcefIndex) return none();
      const items = ctx.utcef.currentStations;
      const inBox = ranksIn(ctx.utcefIndex.points, req.box).some((r) => items[r].file !== undefined && sel.files.has(items[r].file!));
      if (!inBox) return none();
      make(
        'utcef',
        req.source,
        [...sel.files].filter((f) => ctx.utcef!.fileSigs?.has(f)),
        ctx.utcef.fileSigs,
      );
    } else {
      if (!ctx.harmonics || !ctx.legacyIndex) return none();
      const index = ctx.legacyIndex.index;
      if (!ranksIn(index, req.box).some((r) => isVectorCapable(index.items[r]))) return none();
      legacy(req.source);
    }
  }
  return {
    contributors: out,
    depths: [...depths].sort((a, b) => a - b),
    datasetOrder: ctx.snapshot.map((l) => l.datasetId ?? null),
    reach,
    dupSig: out.some((x) => x.kind === 'utcef') ? (ctx.utcef?.dupSig ?? '') : null,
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
 * Weak ETag of the file for this request: `W/"s111-<hex>"`. Sync and cheap (nothing sampled, no disk access); call it
 * again right before sampling to detect a change during the wait. `pre` reuses an earlier {@link s111Contributing}
 * (without it, an unanswerable request throws: check `s111Contributing` first).
 */
export function s111Etag(state: ApiState, req: S111Request, pre?: S111Contributing): string {
  const c = pre ?? s111Contributing(state, req);
  if ('status' in c) throw new Error(`s111Etag: ${c.error}`);
  const v = s111Versions();
  const h = sha(
    JSON.stringify([
      S111_SCHEMA,
      v.plugin,
      v.s100,
      S111_PRECISION,
      S100_DEFAULT_BUDGET,
      S100_MAX_STEPS,
      c.contributors.map((x) => [x.kind, x.id, x.files, x.version]),
      c.datasetOrder,
      sourceTypeOrder(state),
      c.reach,
      c.dupSig,
      requestKey(req),
    ]),
  );
  return `W/"s111-${h.slice(0, 20)}"`;
}

// ── File name ──

/** Metres with the decimal point as `P` (12.5 → `12P5`), so the name keeps to `A-Z 0-9 _`. */
const compactMetres = (m: number): string => s100NameSlug(String(Number(m.toFixed(3))).replace('.', 'P'));

const depthSlug = (m: number): string => (m === 0 ? 'SURFACE' : `D${compactMetres(m)}`);

export function sourceSlug(source: string): string {
  if (source === 'merged') return 'merged';
  const s = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s === '' ? 'source' : s;
}

/**
 * `111TCSK_<GRID|STATIONS>_<depth>_<SOURCE>_<HASH8>.h5` (S-100 dataset naming: product number, producer code, then
 * upper case `A-Z 0-9 _`). Built from the request and the candidate depth entries
 * only (nothing sampled), so a 304 and a 200 carry the same name. A window the caller did not give stays out of the hash:
 * the name is stable from hour to hour, and a client's next download replaces the file.
 * (`depths` includes claim-only grids, so a merged request may give `DAUTO` where the written file has one depth:
 * deliberate, stable and conservative.)
 */
export function s111FileName(req: S111Request, depthEntries: readonly number[]): string {
  let slug: string;
  if (req.layout === 'stations') slug = 'SURFACE';
  else if (req.depth !== undefined) slug = depthSlug(req.depth);
  else {
    const distinct = new Set(depthEntries);
    slug = distinct.size > 1 ? 'DAUTO' : distinct.size === 1 ? depthSlug([...distinct][0]) : 'SURFACE';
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
  )
    .slice(0, 8)
    .toUpperCase();
  return `111${S100_PRODUCER_CODE}_${s100NameSlug(req.layout)}_${slug}_${s100NameSlug(sourceSlug(req.source))}_${hash}.h5`;
}

// ── If-None-Match ──

/** Opaque tags of an entity-tag list header; malformed entries (including a `*` inside a list) are skipped. */
function opaqueTags(header: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = header.length;
  while (i < n) {
    while (i < n && (header[i] === ' ' || header[i] === '\t' || header[i] === ',')) i++;
    if (i >= n) break;
    const itemStart = i;
    if (header[i] === '*') {
      i++; // `*` is a wildcard only as the whole field value (ifNoneMatch checks that): inside a list it is malformed
    } else {
      if (header.startsWith('W/', i)) i += 2;
      if (header[i] === '"') {
        const close = header.indexOf('"', i + 1);
        if (close > 0) {
          const tag = header.slice(i + 1, close);
          i = close + 1;
          while (i < n && (header[i] === ' ' || header[i] === '\t')) i++;
          if (i >= n || header[i] === ',') out.push(tag); // `"tag" junk` is malformed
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
 * ignored) or the whole field value is `*` (`*, "x"` is invalid: no match). A string, or an array of header lines (joined as a list).
 */
export function ifNoneMatch(header: unknown, etag: string): boolean {
  const text = Array.isArray(header) ? header.filter((h): h is string => typeof h === 'string').join(',') : header;
  if (typeof text !== 'string' || text === '') return false;
  if (text.trim() === '*') return true;
  if (/\*/.test(text.replace(/"[^"]*"/g, ''))) return false; // a `*` inside a list makes the whole field invalid
  const mine = opaqueTags(etag);
  return opaqueTags(text).some((t) => mine.includes(t));
}

// ── Issue time ──

/**
 * The data's issue time (epoch ms; claim-only contributors, such as a coarse grid that only claims positions, feed it too:
 * deliberate, it keeps `issued` stable and conservative): the newest loaded file mtime / manifest `downloadedAt` among the contributors (the
 * same inputs as the ETag), else `fallbackMs` (the request start).
 */
export function s111Issued(contributors: ReadonlyArray<Pick<S111Contributor, 'updatedMs'>>, fallbackMs: number): number {
  let max = -Infinity;
  for (const c of contributors) if (c.updatedMs !== null && c.updatedMs > max) max = c.updatedMs;
  return Number.isFinite(max) ? max : fallbackMs;
}
