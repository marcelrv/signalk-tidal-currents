// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * UTCEF (Unified Tidal and Current Exchange Format) source.
 *
 * A modern JSON/GeoJSON tidal-exchange format (see specs/utcef-specification).
 * Unlike the legacy HARMONIC station files, a UTCEF feature carries the
 * per-constituent amplitude and Greenwich phase lag directly and expects the
 * engine to derive the astronomical terms (ω, V₀, f, u) itself — see astro.ts.
 *
 * Scope of this implementation:
 *   - `harmonic_constituents_currents` — full 2D (u/v) harmonic currents.
 *     These are true vectors, so — unlike legacy reference stations — every
 *     UTCEF current station is direction-capable (a real set/drift vector).
 *   - `harmonic_constituents_heights` — parsed and retained but NOT published
 *     (this is a currents plugin; heights only exist here to support a future
 *     `relative_time_offset` implementation, which needs reference-port HW).
 *   - `relative_time_offset` — not yet implemented (needs HW/range-ratio from
 *     a reference height station); such features are counted but skipped.
 *   - height grids (UTCEF 1.2.0 §5.4) — only NOTED here (`UtcefData.heightGrids`);
 *     a grid in an additional member is never inflated (one that is the primary
 *     document is parsed and dropped). `heightGrid.ts` reads them lazily.
 *
 * A `.utcef` file is a standard ZIP archive (like `.apk`/`.docx`) whose first
 * `*.json` member is the payload; the container is detected by magic bytes, so
 * a raw-JSON `.utcef` and the deprecated gzip `.utcef.gz` are also accepted.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

import { astronomicalArgs, equilibriumArg, isKnownConstituent, nodeFactors } from './astro.js';
import { createCellIndex, distanceKm } from './geoindex.js';
import { CurrentSample, KNOTS_TO_MS } from './predict.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** Highest UTCEF schema major version this parser understands (spec §2). */
export const SUPPORTED_SCHEMA_MAJOR = 1;

/** UTCEF 1.1.0 §5.3 normative `chart_datum` vocabulary -> IHO S-100 vertical datum code. */
export const UTCEF_CHART_DATUMS: Readonly<Record<string, number>> = {
  LAT: 23,
  MLLW: 12,
  MLW: 5,
  MLWS: 1,
  MLLWS: 2,
  MSL: 3,
  LOCAL_CD: 24,
};

/** Optional, non-normative regular-grid descriptor (`metadata.grid`, UTCEF 1.1.0 §4.1). */
export interface UtcefGridDescriptor {
  lon0: number;
  lat0: number;
  dlon: number;
  dlat: number;
  nx: number;
  ny: number;
}

/** Where the height grid (UTCEF 1.2.0 §5.4) of one file is: what the startup load notes. */
export interface HeightGridRef {
  /** ZIP member that holds it; null = the primary document itself (a heights-only file). */
  member: string | null;
  /** Declared size of the uncompressed member (`members[].size_bytes`); absent for a heights-only file. */
  sizeBytes?: number;
  /** Declared hex SHA-256 of the uncompressed member, when given. */
  sha256?: string;
}

/** A height grid of a loaded directory: its file (relative path) and that file's `size:mtime` as this load saw it. */
export interface HeightGridFile extends HeightGridRef {
  file: string;
  sig: string;
}

export const UTCEF_EXT_RE = /\.utcef(\.gz)?$/i;

interface CurrentConstituent {
  name: string;
  uAmp: number; // m/s
  uPhaseG: number; // Greenwich phase lag, deg
  vAmp: number; // m/s
  vPhaseG: number; // Greenwich phase lag, deg
}

/** An internal current station distilled from a `harmonic_constituents_currents` feature. */
export interface UtcefCurrentStation {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  meanU: number; // m/s east
  meanV: number; // m/s north
  constituents: CurrentConstituent[];
  /** GeoJSON Polygon rings [ [ [lon,lat], … ] ] where the prediction is valid, if given. */
  representativeArea?: number[][][];
  /** Lon/lat bounds of the area's outer ring (computed at parse time; null = no usable area). */
  areaBounds?: { west: number; south: number; east: number; north: number } | null;
  /** Provenance: which file in the UTCEF dir this station came from (set by loadUtcefDir) — the hook per-dataset priority filters on. */
  file?: string;
}

/** A `metadata.data_sources[]` entry (spec §4.1). */
export interface UtcefDataSource {
  name: string;
  url?: string;
  role?: string;
}

/** One duplicate-id drop as a digest record: a JSON tuple, so ids and file names containing any separator cannot collide. */
export const dupRecord = (id: string, loser: string, winner: string): string => JSON.stringify([id, loser, winner]);

export interface UtcefData {
  dir: string;
  files: string[];
  /** Size:mtime of each listed file as observed by THIS load (what the loaded data is built from, not the live disk), for the files that parsed and contributed stations (a broken file has none). Absent on hand-built data. */
  fileSigs?: ReadonlyMap<string, string>;
  /** Digest of the duplicate-station-id drops of this load (JSON tuples `[id, loser file, winner file]`, sorted); '' when none. A file can lose a station to a file that never reaches a given box, so the `/s111` ETag hashes it. */
  dupSig?: string;
  /** A file changed while it was read and was left out of this load: the source reloads at its next check even if the directory signature matches. */
  retry?: boolean;
  title?: string;
  /** Legal copyright/attribution statement (`metadata.copyright`). */
  copyright?: string;
  /** Data-sharing terms, e.g. "CC-BY-4.0" (`metadata.license`). */
  license?: string;
  /** Link to the full license text, when the dataset provides one (`metadata.license_url`). */
  licenseUrl?: string;
  /** Citation text required by the underlying data source, if any (`metadata.citation_required`). */
  citationRequired?: string;
  /** Source organizations/models feeding this dataset (`metadata.data_sources`). */
  dataSources?: UtcefDataSource[];
  /** Optional regular-grid descriptors by relative filename (`metadata.grid`, UTCEF 1.1.0 §4.1). */
  grids?: Record<string, UtcefGridDescriptor>;
  /** Files that hold a height grid, in file order (see `HeightGridRef`); absent when none does. Such a file may have no current station at all. */
  heightGrids?: HeightGridFile[];
  currentStations: UtcefCurrentStation[];
  /** Count of parsed height features (retained for future use, not published). */
  heightStationCount: number;
  /** Count of features skipped because their method is not yet implemented. */
  unsupportedFeatureCount: number;
  warnings: string[];
}

function toMsPerSecond(unit: string | undefined): number {
  const u = (unit ?? 'meters_per_second').toLowerCase();
  if (u === 'knots' || u === 'knot' || u === 'kn') return KNOTS_TO_MS;
  if (u === 'meters_per_second' || u === 'm/s' || u === 'mps') return 1;
  // Unknown unit — assume m/s but let the caller surface a warning.
  return 1;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A valid lattice descriptor (`metadata.grid`, §4.1; `height_grid.grid`, §5.4), or null. */
export function parseGridDescriptor(g: any): UtcefGridDescriptor | null {
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
  if (!g || typeof g !== 'object' || !num(g.lon0) || !num(g.lat0) || !num(g.dlon) || !num(g.dlat) || !count(g.nx) || !count(g.ny))
    return null;
  if (g.lon0 < -180 || g.lon0 > 360 || g.lat0 < -90 || g.lat0 > 90 || g.dlon <= 0 || g.dlat <= 0) return null;
  if (g.lat0 + g.dlat * (g.ny - 1) > 90 + 1e-6 || g.dlon * (g.nx - 1) > 360 + 1e-6) return null;
  return { lon0: g.lon0, lat0: g.lat0, dlon: g.dlon, dlat: g.dlat, nx: g.nx, ny: g.ny };
}

/** The height grid a primary document declares (§4.3) or is (§5.4); undefined when there is none, or a declaration that cannot be used (warned). */
function heightGridRef(meta: any, sourceLabel: string, warnings: string[]): HeightGridRef | undefined {
  if (meta.content === 'height_grid') return { member: null };
  const declared: any[] = Array.isArray(meta.members) ? meta.members.filter((m: any) => m?.content === 'height_grid') : [];
  if (declared.length === 0) return undefined;
  const { name, size_bytes: size, sha256 } = declared[0];
  const plainName = typeof name === 'string' && /^[^/\\]+\.json$/i.test(name) && !name.includes('..');
  if (
    declared.length > 1 ||
    !plainName ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    (sha256 !== undefined && typeof sha256 !== 'string')
  ) {
    warnings.push(`${sourceLabel}: invalid height grid declaration in metadata.members — height grid ignored`);
    return undefined;
  }
  return { member: name, sizeBytes: size, ...(sha256 !== undefined ? { sha256 } : {}) };
}

/** Parse one UTCEF document (already-decompressed JSON text) into current stations. */
export function parseUtcef(
  text: string,
  sourceLabel: string,
  warnings: string[],
): {
  title?: string;
  copyright?: string;
  license?: string;
  licenseUrl?: string;
  citationRequired?: string;
  dataSources?: UtcefDataSource[];
  grid?: UtcefGridDescriptor;
  heightGrid?: HeightGridRef;
  currentStations: UtcefCurrentStation[];
  heightStationCount: number;
  unsupportedFeatureCount: number;
} {
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`${sourceLabel}: not valid JSON (${e instanceof Error ? e.message : e})`);
  }

  const meta = doc?.metadata ?? {};
  const version = String(meta.schema_version ?? '');
  const versionParts = version.split('.');
  const major = parseInt(versionParts[0], 10);
  const minor = parseInt(versionParts[1] ?? '0', 10);
  if (Number.isFinite(major) && major > SUPPORTED_SCHEMA_MAJOR) {
    // Reject unsupported MAJOR versions (spec §2) rather than mis-parse.
    throw new Error(`${sourceLabel}: schema_version ${version} major ${major} > supported ${SUPPORTED_SCHEMA_MAJOR}`);
  }
  const requireChartDatum = major === 1 && Number.isFinite(minor) && minor >= 1;

  const grid = meta.grid === undefined ? undefined : (parseGridDescriptor(meta.grid) ?? undefined);
  if (meta.grid !== undefined && !grid) warnings.push(`${sourceLabel}: malformed metadata.grid — ignored`);
  const heightGrid = heightGridRef(meta, sourceLabel, warnings);

  const features: any[] = Array.isArray(doc?.dataset?.features) ? doc.dataset.features : [];
  const currentStations: UtcefCurrentStation[] = [];
  let heightStationCount = 0;
  let unsupportedFeatureCount = 0;
  // Unknown constituents are aggregated to ONE warning per name per file: a
  // whole-file property (e.g. every NOAA station carries S4/S6) would
  // otherwise emit thousands of per-station repeats.
  const unknownConstituents = new Map<string, number>();
  // Invalid/missing chart_datum values are also aggregated per file (bounded warnings).
  const invalidChartDatums = new Map<string, number>();

  for (const f of features) {
    const props = f?.properties ?? {};
    const method = props.prediction_method;
    // Canonical identity is the top-level Feature.id (spec §4.2); station_id
    // is only a legacy alias.
    const id = String(f?.id ?? props.station_id ?? '').trim();
    const name = String(props.station_name ?? id);

    if (method === 'harmonic_constituents_heights') {
      if (requireChartDatum) {
        const datum = props.chart_datum;
        if (typeof datum !== 'string' || !Object.prototype.hasOwnProperty.call(UTCEF_CHART_DATUMS, datum)) {
          const label = datum == null ? '(missing)' : typeof datum === 'string' ? datum : `(${typeof datum})`;
          invalidChartDatums.set(label, (invalidChartDatums.get(label) ?? 0) + 1);
        }
      }
      heightStationCount++;
      continue;
    }
    if (method !== 'harmonic_constituents_currents') {
      // relative_time_offset and anything else: not implemented yet.
      unsupportedFeatureCount++;
      continue;
    }

    const coords = f?.geometry?.coordinates;
    if (f?.geometry?.type !== 'Point' || !Array.isArray(coords) || typeof coords[0] !== 'number' || typeof coords[1] !== 'number') {
      warnings.push(`${sourceLabel}: feature "${id || name}" has no valid Point geometry — skipped`);
      continue;
    }
    if (!id) {
      warnings.push(`${sourceLabel}: a current feature is missing Feature.id — skipped`);
      continue;
    }

    const scale = toMsPerSecond(props.data_unit_speed);
    const hc = props.harmonic_constituents ?? {};
    const constituents: CurrentConstituent[] = [];
    for (const [cname, raw] of Object.entries<any>(hc)) {
      if (!isKnownConstituent(cname)) {
        unknownConstituents.set(cname, (unknownConstituents.get(cname) ?? 0) + 1);
        continue;
      }
      constituents.push({
        name: cname,
        uAmp: (Number(raw?.u_amplitude) || 0) * scale,
        uPhaseG: Number(raw?.u_phase_g) || 0,
        vAmp: (Number(raw?.v_amplitude) || 0) * scale,
        vPhaseG: Number(raw?.v_phase_g) || 0,
      });
    }
    if (constituents.length === 0) {
      warnings.push(`${sourceLabel}: station "${id}" has no usable harmonic constituents — skipped`);
      continue;
    }

    const mean = props.mean_offset ?? {};
    // Accept the area only if the outer ring is >= 4 positions with finite
    // lon/lat; a malformed polygon would otherwise throw in every point probe.
    let area: number[][][] | undefined;
    if (props.representative_area?.type === 'Polygon' && Array.isArray(props.representative_area.coordinates)) {
      const ring = props.representative_area.coordinates[0];
      if (
        Array.isArray(ring) &&
        ring.length >= 4 &&
        ring.every((p: unknown) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
      ) {
        area = props.representative_area.coordinates as number[][][];
        // Unwrap the outer ring's longitudes so it is continuous: a ring
        // crossing the antimeridian written in −180…180 form (179.8 → −179.8)
        // would otherwise get near-global bounds (utcefAreaBounds) and a
        // wrong point-in-polygon test. pointInArea probes ±360, so a ring
        // running past ±180 is handled.
        const outer = area[0];
        const unwrapped: number[][] = [[outer[0][0], outer[0][1]]];
        for (let k = 1; k < outer.length; k++) {
          let x = outer[k][0];
          const prev = unwrapped[k - 1][0];
          while (x - prev > 180) x -= 360;
          while (prev - x > 180) x += 360;
          unwrapped.push([x, outer[k][1]]);
        }
        if (Math.abs(unwrapped[unwrapped.length - 1][0] - unwrapped[0][0]) >= 180) {
          // The unwrapped ring does not close: it encircles a pole, which the
          // lon/lat point-in-polygon test cannot represent. Reject the area;
          // the station then falls back to nearest-station lookup.
          warnings.push(`${sourceLabel}: station "${id}" has a representative_area that encircles a pole — ignored`);
          area = undefined;
        } else {
          area = [unwrapped, ...area.slice(1)];
        }
      } else {
        warnings.push(`${sourceLabel}: station "${id}" has a malformed representative_area — ignored`);
      }
    }

    currentStations.push({
      id,
      name,
      longitude: coords[0],
      latitude: coords[1],
      meanU: (Number(mean.u_residual) || 0) * scale,
      meanV: (Number(mean.v_residual) || 0) * scale,
      constituents,
      representativeArea: area,
      areaBounds: ringBounds(area?.[0]),
    });
  }

  for (const [cname, count] of unknownConstituents) {
    warnings.push(`${sourceLabel}: ${count} station(s) reference unknown constituent "${cname}" — skipped`);
  }
  for (const [datumLabel, count] of invalidChartDatums) {
    warnings.push(`${sourceLabel}: ${count} height station(s) have missing or unknown chart_datum "${datumLabel}" in UTCEF ${version}`);
  }

  const dataSources: UtcefDataSource[] | undefined = Array.isArray(meta.data_sources)
    ? meta.data_sources.filter((s: any) => s && typeof s.name === 'string').map((s: any) => ({ name: s.name, url: s.url, role: s.role }))
    : undefined;

  return {
    title: meta.title,
    copyright: meta.copyright,
    license: meta.license,
    licenseUrl: meta.license_url,
    citationRequired: meta.citation_required,
    dataSources,
    grid,
    heightGrid,
    currentStations,
    heightStationCount,
    unsupportedFeatureCount,
  };
}

/**
 * Inflate one JSON member of a UTCEF `.utcef` ZIP archive (spec: "Container"):
 * the primary member (the first `.json` entry of the central directory), or the
 * entry called `member`. Inflating stops with an error beyond `maxBytes`.
 * Kept dependency-free (Node has gzip/inflate in `zlib` but no ZIP container
 * reader), consistent with the plugin's from-scratch GRIB2 decoder.
 */
function unzipJsonMember(buf: Buffer, member?: string, maxBytes?: number): Buffer {
  const EOCD_SIG = 0x06054b50; // End Of Central Directory
  const CEN_SIG = 0x02014b50; // Central directory file header
  const LOC_SIG = 0x04034b50; // Local file header

  // The EOCD is at the end, before an optional ≤64 KB comment — scan back for it.
  let eocd = -1;
  const lowest = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a valid ZIP archive (no end-of-central-directory record)');

  const entries = buf.readUInt16LE(eocd + 10);
  let cd = buf.readUInt32LE(eocd + 16); // offset of the central directory
  for (let n = 0; n < entries; n++) {
    if (buf.readUInt32LE(cd) !== CEN_SIG) break;
    const method = buf.readUInt16LE(cd + 10);
    const compSize = buf.readUInt32LE(cd + 20);
    const nameLen = buf.readUInt16LE(cd + 28);
    const extraLen = buf.readUInt16LE(cd + 30);
    const commentLen = buf.readUInt16LE(cd + 32);
    const lhOffset = buf.readUInt32LE(cd + 42);
    const name = buf.toString('utf8', cd + 46, cd + 46 + nameLen);
    cd += 46 + nameLen + extraLen + commentLen;
    if (member === undefined ? !/\.json$/i.test(name) : name !== member) continue;

    if (buf.readUInt32LE(lhOffset) !== LOC_SIG) throw new Error('corrupt ZIP: bad local header');
    const lNameLen = buf.readUInt16LE(lhOffset + 26);
    const lExtraLen = buf.readUInt16LE(lhOffset + 28);
    const dataStart = lhOffset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      if (maxBytes !== undefined && data.length > maxBytes) throw new Error(`ZIP member is larger than ${maxBytes} bytes`);
      return data; // stored
    }
    if (method === 8) return zlib.inflateRawSync(data, maxBytes === undefined ? {} : { maxOutputLength: maxBytes }); // deflate
    throw new Error(`unsupported ZIP compression method ${method}`);
  }
  throw new Error(member === undefined ? 'ZIP archive contains no .json member' : `ZIP archive contains no member '${member}'`);
}

/** One named member of a `.utcef` ZIP archive, uncompressed, at most `maxBytes` long. Throws when it is missing, damaged or longer. */
export function readUtcefMember(buf: Buffer, member: string, maxBytes: number): Buffer {
  if (buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('not a ZIP archive');
  return unzipJsonMember(buf, member, maxBytes);
}

/**
 * The JSON text of a UTCEF file's primary document, detecting the container by magic
 * bytes rather than extension: ZIP (`50 4B`, the spec container), gzip
 * (`1F 8B`, deprecated `.utcef.gz`), or raw JSON (anything else).
 */
export function utcefPrimaryText(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) return unzipJsonMember(buf).toString('utf8'); // "PK"
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return zlib.gunzipSync(buf).toString('utf8');
  return buf.toString('utf8');
}

/**
 * Recursive file listing as SORTED forward-slash relative paths — catalog
 * downloads land in subdirectories (real catalog filenames look like
 * `regions/europe/netherlands.utcef`), and the install manifest records that
 * same relative path, so provenance (`station.file`) matches it exactly.
 * Forward slashes even on Windows: the manifest uses them, and path.join
 * handles them fine when resolving back to an absolute path.
 * `skipTopDirs` names top-level directories that are not walked at all (the
 * GRIB currents walks pass `waterlevel`, see waterLevelDatum.ts).
 */
export function listDataFilesRecursive(dir: string, match: RegExp, maxDepth = 4, skipTopDirs: readonly string[] = []): string[] {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rel === '' ? dir : path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const relPath = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (depth < maxDepth && !(rel === '' && skipTopDirs.some((d) => d.toLowerCase() === e.name.toLowerCase())))
          walk(relPath, depth + 1);
      } else if (match.test(e.name)) {
        out.push(relPath);
      }
    }
  };
  walk('', 0);
  return out.sort();
}

/**
 * Per-file parse cache, keyed by relative path (`sig` = size+mtime, the same
 * change signal createUtcefSource trusts for the whole directory). A reload
 * is triggered by ANY change — including every completed catalog download —
 * and a UTCEF file is a multi-MB JSON document; without this a boat with
 * many regions re-JSON.parses ALL of them whenever one changes, spiking CPU
 * and doubling peak RAM on a Cerbo GX / Pi. Parse failures are cached too,
 * so a corrupt file is reported once per change, not once per minute.
 * The cross-file merge (duplicate-id dedup, metadata precedence) is cheap
 * and re-runs on every load from the cached per-file results.
 */
export interface UtcefFileCacheEntry {
  sig: string;
  parsed: ReturnType<typeof parseUtcef> | null;
  /** Warnings emitted while parsing THIS file (feature-level issues, or the parse error itself). */
  warnings: string[];
}
export type UtcefFileCache = Map<string, UtcefFileCacheEntry>;

/** Parse every UTCEF file in a directory (recursively — catalog downloads land in subdirs) into a merged dataset. Pass a `cache` (owned by a long-lived source) to re-parse only files whose size/mtime changed. */
export function loadUtcefDir(dir: string, cache?: UtcefFileCache): UtcefData | null {
  if (!fs.existsSync(dir)) return null; // directory absent — UTCEF source simply not configured
  const entries = listDataFilesRecursive(dir, UTCEF_EXT_RE);
  if (entries.length === 0) {
    cache?.clear();
    return null;
  }

  const warnings: string[] = [];
  const currentStations: UtcefCurrentStation[] = [];
  const files: string[] = [];
  const fileSigs = new Map<string, string>();
  const seenIds = new Map<string, string>(); // station id -> the file that kept it
  const dupLines: string[] = [];
  let retry = false;
  const present = new Set<string>();
  let title: string | undefined;
  let copyright: string | undefined;
  let license: string | undefined;
  let licenseUrl: string | undefined;
  let citationRequired: string | undefined;
  let dataSources: UtcefDataSource[] | undefined;
  let grids: Record<string, UtcefGridDescriptor> | undefined;
  const heightGrids: HeightGridFile[] = [];
  let heightStationCount = 0;
  let unsupportedFeatureCount = 0;

  for (const name of entries) {
    const full = path.join(dir, name);
    present.add(name);
    let sig = '';
    try {
      const st = fs.statSync(full);
      sig = `${st.size}:${st.mtimeMs}`;
    } catch {
      continue; // vanished between listing and stat
    }
    let entry = cache?.get(name);
    if (!entry || entry.sig !== sig) {
      // The signature must describe the bytes parsed: stat again after reading. A file replaced meanwhile is read once more
      // under its new signature; if it changes again it is skipped this round (the next check picks it up).
      let fileWarnings: string[] = [];
      let parsed: ReturnType<typeof parseUtcef> | null = null;
      let stable = false;
      for (let attempt = 0; attempt < 2 && !stable; attempt++) {
        fileWarnings = [];
        parsed = null;
        try {
          parsed = parseUtcef(utcefPrimaryText(fs.readFileSync(full)), name, fileWarnings);
        } catch (e) {
          fileWarnings.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
        }
        let after: string;
        try {
          const st = fs.statSync(full);
          after = `${st.size}:${st.mtimeMs}`;
        } catch {
          break; // vanished while reading
        }
        if (after === sig) stable = true;
        else sig = after;
      }
      if (!stable) {
        retry = true; // replaced while read: leave it out this round and reload at the next check
        continue;
      }
      entry = { sig, parsed, warnings: fileWarnings };
      cache?.set(name, entry);
    }

    warnings.push(...entry.warnings);
    const parsed = entry.parsed;
    if (!parsed) continue;
    if (parsed.heightGrid) {
      heightGrids.push({ file: name, sig, ...parsed.heightGrid });
      // Heights only: nothing for the currents, its metadata included.
      if (parsed.heightGrid.member === null && parsed.currentStations.length === 0) continue;
    }
    if (!title) title = parsed.title;
    if (!copyright) copyright = parsed.copyright;
    if (!license) license = parsed.license;
    if (!licenseUrl) licenseUrl = parsed.licenseUrl;
    if (!citationRequired) citationRequired = parsed.citationRequired;
    if (!dataSources) dataSources = parsed.dataSources;
    heightStationCount += parsed.heightStationCount;
    unsupportedFeatureCount += parsed.unsupportedFeatureCount;
    let added = 0;
    for (const st of parsed.currentStations) {
      if (seenIds.has(st.id)) {
        warnings.push(`${name}: duplicate station id "${st.id}" — later occurrence ignored`);
        dupLines.push(dupRecord(st.id, name, seenIds.get(st.id)!));
        continue;
      }
      seenIds.set(st.id, name);
      st.file = name;
      currentStations.push(st);
      added++;
    }
    if (added > 0 || parsed.heightStationCount > 0) {
      files.push(name);
      // Only a file that parsed and contributed has a load signature: one that fails to parse never moves a /s111 ETag.
      fileSigs.set(name, sig);
      if (parsed.grid) {
        if (!grids) grids = {};
        grids[name] = parsed.grid;
      }
    }
  }
  // Deleted files must not pin their parsed stations in memory forever.
  if (cache) {
    for (const key of [...cache.keys()]) if (!present.has(key)) cache.delete(key);
  }

  return {
    dir,
    files,
    fileSigs,
    ...(retry ? { retry: true } : {}),
    dupSig: dupLines.length === 0 ? '' : crypto.createHash('sha1').update(dupLines.sort().join('\n')).digest('hex'),
    title,
    copyright,
    license,
    licenseUrl,
    citationRequired,
    dataSources,
    ...(grids ? { grids } : {}),
    ...(heightGrids.length > 0 ? { heightGrids } : {}),
    currentStations,
    heightStationCount,
    unsupportedFeatureCount,
    warnings,
  };
}

/** A UTCEF sample: always a full 2D vector, so direction/u/v are never null (unlike legacy reference stations). */
export interface UtcefSample extends CurrentSample {
  direction: number;
  u: number;
  v: number;
}

/**
 * Single-entry memo of the per-constituent astronomical terms (Greenwich
 * equilibrium argument + nodal phase, and nodal factor f) for one instant.
 * These depend only on (time, constituent), not on the station, so a map
 * overlay sampling thousands of stations at the SAME time computes each
 * constituent's V0/f/u once instead of once per station. null = unknown
 * constituent (already warned at load).
 */
let termsTimeMs = NaN;
let terms = new Map<string, { base: number; f: number } | null>();

/** Memoized base phase (deg) and nodal factor for a constituent at timeMs; null if unknown. */
export function constituentTerms(timeMs: number, name: string): { base: number; f: number } | null {
  if (timeMs !== termsTimeMs) {
    termsTimeMs = timeMs;
    terms = new Map();
  }
  let t = terms.get(name);
  if (t === undefined) {
    const a = astronomicalArgs(timeMs);
    const v0 = equilibriumArg(a, name);
    const nf = nodeFactors(a, name);
    t = v0 === null || nf === null ? null : { base: v0 + nf.u, f: nf.f };
    terms.set(name, t);
  }
  return t;
}

/** Set/drift sample at a UTCEF current station for a UTC time. */
export function utcefSampleAt(station: UtcefCurrentStation, timeMs: number): UtcefSample {
  let u = station.meanU;
  let v = station.meanV;
  for (const c of station.constituents) {
    const t = constituentTerms(timeMs, c.name);
    if (t === null) continue; // unknown constituent (already warned at load)
    // t.base = Greenwich equilibrium argument + nodal phase
    u += t.f * c.uAmp * Math.cos((t.base - c.uPhaseG) * DEG2RAD);
    v += t.f * c.vAmp * Math.cos((t.base - c.vPhaseG) * DEG2RAD);
  }
  const speedMs = Math.hypot(u, v);
  // Direction of set (°T): same convention as the GRIB source.
  const direction = speedMs > 1e-6 ? (((90 - Math.atan2(v, u) * RAD2DEG) % 360) + 360) % 360 : 0;
  return {
    time: new Date(timeMs).toISOString(),
    speedKn: Math.round((speedMs / KNOTS_TO_MS) * 100) / 100,
    direction: Math.round(direction * 10) / 10,
    u: Math.round(u * 1000) / 1000,
    v: Math.round(v * 1000) / 1000,
  };
}

/**
 * UTCEF current stations inside a lon/lat box (inclusive; longitudes compared
 * modulo 360), in array order, gathered through the cell index (O(stations in
 * view), not O(all stations)). No cap: callers thin the result, and stopping
 * early in array order would make the thinned set depend on file load order.
 */
export function utcefStationsInBbox(
  data: UtcefData,
  bbox: { west: number; south: number; east: number; north: number },
): UtcefCurrentStation[] {
  return utcefCoverageIndexFor(data).points.inBbox(bbox.west, bbox.south, bbox.east, bbox.north);
}

type AreaBounds = { west: number; south: number; east: number; north: number };

function ringBounds(ring: number[][] | undefined): AreaBounds | null {
  if (!ring || ring.length < 4) return null;
  const b = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const [x, y] of ring) {
    if (x < b.west) b.west = x;
    if (x > b.east) b.east = x;
    if (y < b.south) b.south = y;
    if (y > b.north) b.north = y;
  }
  return b;
}

/** Lon/lat bounds of a station's representative_area outer ring (stored at parse time; computed on demand for hand-built stations). */
export function utcefAreaBounds(s: UtcefCurrentStation): AreaBounds | null {
  return s.areaBounds !== undefined ? s.areaBounds : ringBounds(s.representativeArea?.[0]);
}

/** Coarse bucket size for the large-area list: a probe scans only the big polygons registered in its 10° bucket. */
const LARGE_AREA_BUCKET_DEG = 10;
const LARGE_AREA_BUCKETS_LON = 360 / LARGE_AREA_BUCKET_DEG;

/**
 * Index over a set of stations answering "would the UTCEF source claim this
 * point?" (contained in a representative_area, or a station within maxKm)
 * without a linear scan over every station — for map overlays probing
 * thousands of points per request. Stations sit in the shared cell index
 * (geoindex.ts); area polygons are bucketed by their bounding box on the same
 * grid, and polygons too big for that (basin-sized) in coarse 10° buckets, so a
 * probe only tests the polygons whose bounds cover its bucket. `files`
 * restricts the probe to one dataset's stations.
 */
export function utcefCoverageIndex(stations: UtcefCurrentStation[], cellDeg = 0.5) {
  const points = createCellIndex(
    stations,
    (s) => s.latitude,
    (s) => s.longitude,
    cellDeg,
  );
  const nLon = Math.round(360 / cellDeg);
  const areaCells = new Map<number, number[]>(); // cell key → station ranks (ascending)
  // Polygons whose bbox covers more than MAX_AREA_CELLS cells would be pushed
  // into every one of them (huge fan-out for basin-sized areas); they go in
  // coarse 10° buckets instead (ranks ascending within a bucket).
  const largeAreas = new Map<number, Array<{ s: UtcefCurrentStation; rank: number; b: AreaBounds }>>();
  const MAX_AREA_CELLS = 64;
  const bucketKey = (j: number, i: number) =>
    j * LARGE_AREA_BUCKETS_LON + (((i % LARGE_AREA_BUCKETS_LON) + LARGE_AREA_BUCKETS_LON) % LARGE_AREA_BUCKETS_LON);
  for (let rank = 0; rank < stations.length; rank++) {
    const s = stations[rank];
    const b = utcefAreaBounds(s);
    if (!b) continue;
    const i0 = Math.floor(b.west / cellDeg);
    const i1 = Math.min(Math.floor(b.east / cellDeg), i0 + nLon - 1);
    const j0 = Math.floor(b.south / cellDeg);
    const j1 = Math.floor(b.north / cellDeg);
    if ((j1 - j0 + 1) * (i1 - i0 + 1) > MAX_AREA_CELLS) {
      const bi0 = Math.floor(b.west / LARGE_AREA_BUCKET_DEG);
      const bi1 = Math.min(Math.floor(b.east / LARGE_AREA_BUCKET_DEG), bi0 + LARGE_AREA_BUCKETS_LON - 1);
      for (let j = Math.floor(b.south / LARGE_AREA_BUCKET_DEG); j <= Math.floor(b.north / LARGE_AREA_BUCKET_DEG); j++) {
        for (let i = bi0; i <= bi1; i++) {
          const k = bucketKey(j, i);
          const list = largeAreas.get(k);
          if (list) list.push({ s, rank, b });
          else largeAreas.set(k, [{ s, rank, b }]);
        }
      }
      continue;
    }
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const k = points.cellKey(j, i);
        const list = areaCells.get(k);
        if (list) list.push(rank);
        else areaCells.set(k, [rank]);
      }
    }
  }
  const inFiles = (s: UtcefCurrentStation, files?: ReadonlySet<string>) => !files || (s.file !== undefined && files.has(s.file));
  return {
    /** The station cell index (nearest / within / bbox queries). */
    points,
    /** The station the UTCEF source would pick (containing area first, else nearest within maxKm). */
    stationAt(lat: number, lon: number, maxKm: number, files?: ReadonlySet<string>): UtcefCurrentStation | null {
      // Containment = the first matching station in array order (rank), across
      // the per-cell list (rank-ordered) and the large-area bucket (rank-ordered).
      let contained: UtcefCurrentStation | null = null;
      let containedRank = Infinity;
      for (const rank of areaCells.get(points.keyAt(lat, lon)) ?? []) {
        const s = stations[rank];
        if (inFiles(s, files) && pointInArea(s.representativeArea!, lat, lon)) {
          contained = s;
          containedRank = rank;
          break;
        }
      }
      for (const a of largeAreas.get(bucketKey(Math.floor(lat / LARGE_AREA_BUCKET_DEG), Math.floor(lon / LARGE_AREA_BUCKET_DEG))) ?? []) {
        if (a.rank > containedRank) break;
        const b = a.b;
        if (lat < b.south || lat > b.north) continue;
        // Rings may be unwrapped past ±180: mirror pointInArea's three frames.
        if (!(
          (lon >= b.west && lon <= b.east) ||
          (lon + 360 >= b.west && lon + 360 <= b.east) ||
          (lon - 360 >= b.west && lon - 360 <= b.east)
        ))
          continue;
        if (inFiles(a.s, files) && pointInArea(a.s.representativeArea!, lat, lon)) {
          contained = a.s;
          break;
        }
      }
      if (contained) return contained;
      return points.nearestWithin(lat, lon, maxKm, (s) => inFiles(s, files));
    },
  };
}

/** utcefCoverageIndex over ALL of a dataset's stations, built once per loaded UtcefData (a reload yields a new object). */
const coverageIndexCache = new WeakMap<UtcefData, ReturnType<typeof utcefCoverageIndex>>();
export function utcefCoverageIndexFor(data: UtcefData): ReturnType<typeof utcefCoverageIndex> {
  let index = coverageIndexCache.get(data);
  if (!index) {
    index = utcefCoverageIndex(data.currentStations);
    coverageIndexCache.set(data, index);
  }
  return index;
}

/**
 * Point-in-polygon over a GeoJSON Polygon's outer ring ([lon,lat]). The ring
 * may be written past ±180, so the probe is tried in each 360° frame.
 */
function pointInArea(area: number[][][], lat: number, lon: number): boolean {
  return pointInRing(area, lat, lon) || pointInRing(area, lat, lon + 360) || pointInRing(area, lat, lon - 360);
}

/** Even-odd ray-cast test of a point against the outer ring (area[0]); false for degenerate rings. */
function pointInRing(area: number[][][], lat: number, lon: number): boolean {
  const ring = area[0];
  if (!ring || ring.length < 4) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Nearest current stations to a position, closest first. */
export function nearestUtcefStations(
  data: UtcefData,
  lat: number,
  lon: number,
  limit = 10,
): Array<{ station: UtcefCurrentStation; distanceKm: number }> {
  return data.currentStations
    .map((station) => ({
      station,
      distanceKm: Math.round(distanceKm(lat, lon, station.latitude, station.longitude) * 100) / 100,
    }))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, limit);
}

/**
 * Best current vector at a position/time: prefer a station whose
 * `representative_area` contains the point; otherwise fall back to the
 * nearest station within `maxKm`. Returns null when nothing qualifies.
 * A finite `maxKm` uses the cached coverage index; Infinity a linear scan.
 * `files` restricts the search to stations loaded from those files —
 * how per-dataset priority (PRD §5.3 Phase 3) probes one installed
 * dataset at a time instead of the whole merged directory.
 */
export function utcefVectorAt(
  data: UtcefData,
  lat: number,
  lon: number,
  timeMs: number,
  maxKm = Infinity,
  files?: ReadonlySet<string>,
): { station: UtcefCurrentStation; distanceKm: number; sample: CurrentSample } | null {
  if (Number.isFinite(maxKm)) {
    // Bounded probe: the cached coverage index (cell buckets + polygon bboxes)
    // picks the same station as the linear scan below, without touching every
    // station. An unbounded probe keeps the scan (the index is radius-bounded).
    const st = utcefCoverageIndexFor(data).stationAt(lat, lon, maxKm, files);
    if (!st) return null;
    return {
      station: st,
      distanceKm: Math.round(distanceKm(lat, lon, st.latitude, st.longitude) * 100) / 100,
      sample: utcefSampleAt(st, timeMs),
    };
  }
  const stations = files ? data.currentStations.filter((s) => s.file !== undefined && files.has(s.file)) : data.currentStations;
  if (stations.length === 0) return null;

  const containing = stations.find((s) => s.representativeArea && pointInArea(s.representativeArea, lat, lon));
  if (containing) {
    return {
      station: containing,
      distanceKm: Math.round(distanceKm(lat, lon, containing.latitude, containing.longitude) * 100) / 100,
      sample: utcefSampleAt(containing, timeMs),
    };
  }

  let near: { station: UtcefCurrentStation; distanceKm: number } | null = null;
  for (const station of stations) {
    const d = Math.round(distanceKm(lat, lon, station.latitude, station.longitude) * 100) / 100;
    if (!near || d < near.distanceKm) near = { station, distanceKm: d };
  }
  if (!near || near.distanceKm > maxKm) return null;
  return { station: near.station, distanceKm: near.distanceKm, sample: utcefSampleAt(near.station, timeMs) };
}

/** Coverage summary for the dataset endpoint / plugin status. */
export function utcefSummary(data: UtcefData): Record<string, unknown> {
  return {
    dir: data.dir,
    files: data.files,
    title: data.title,
    copyright: data.copyright,
    license: data.license,
    licenseUrl: data.licenseUrl,
    citationRequired: data.citationRequired,
    dataSources: data.dataSources,
    currentStations: data.currentStations.length,
    heightStations: data.heightStationCount,
    unsupportedFeatures: data.unsupportedFeatureCount,
    warnings: data.warnings,
  };
}

/**
 * Lazily (re)loading UTCEF source: re-stats the directory at most every
 * `checkIntervalMs` and reloads when the file set changed, so dropping a
 * fresh `.utcef` file in requires no plugin restart (same pattern as the
 * GRIB source).
 */
export interface UtcefSource {
  get(): UtcefData | null;
  readonly error: string | null;
  /** Forces the next get() call to re-stat the directory and reload immediately, bypassing checkIntervalMs — used right after a catalog-driven download finishes so a newly-downloaded file is served without waiting up to a minute. */
  invalidate(): void;
}

export function createUtcefSource(dir: string, checkIntervalMs = 60_000, onReload?: () => void): UtcefSource {
  let data: UtcefData | null = null;
  let signature = '';
  let pendingRetry = false; // an unstable file was skipped: reload at the next check whatever the signature says
  let lastCheck = -Infinity;
  let error: string | null = null;
  // Survives across reloads: only files whose size/mtime changed get re-parsed.
  const fileCache: UtcefFileCache = new Map();

  const currentSignature = (): string => {
    try {
      return listDataFilesRecursive(dir, UTCEF_EXT_RE)
        .map((f) => {
          const st = fs.statSync(path.join(dir, f));
          return `${f}:${st.size}:${st.mtimeMs}`;
        })
        .join('|');
    } catch {
      return '';
    }
  };

  return {
    get(): UtcefData | null {
      const now = Date.now();
      if (now - lastCheck >= checkIntervalMs) {
        lastCheck = now;
        const sig = currentSignature();
        if (pendingRetry || sig !== signature) {
          signature = sig;
          pendingRetry = false;
          try {
            const loaded = loadUtcefDir(dir, fileCache);
            data = loaded;
            error = null;
            // The per-file cache keeps a reload cheap. A file replaced between the scan and its read (or restored to the scanned
            // size/mtime afterwards) leaves the snapshot stale under a matching signature: when the directory no longer looks
            // as scanned, reload at the next check as well.
            pendingRetry = !!loaded?.retry || currentSignature() !== sig;
          } catch (e) {
            data = null;
            error = e instanceof Error ? e.message : String(e);
          }
          onReload?.(); // S-100 change events (one null check): the file set changed and the data was reloaded or dropped
        }
      }
      return data;
    },
    get error(): string | null {
      return error;
    },
    invalidate(): void {
      lastCheck = -Infinity;
    },
  };
}
