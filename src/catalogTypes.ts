// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0
/* eslint-disable @typescript-eslint/no-explicit-any -- the validators below deliberately probe untrusted catalog JSON of unknown shape */

/**
 * Tide/Current Catalog document types (see specs/tide-current-catalog.md,
 * schema 1.0.0, in the signalk-router-data repo) and a tolerant validator.
 *
 * The catalog is a single small JSON document listing downloadable current
 * datasets (harmonic/grib2/utcef). Field names below are taken verbatim from
 * the spec and cross-checked against the real generated
 * tide-current-index.json — in particular:
 *   - a catalog source's ONLY attribution fields are `contributor`/`url`;
 *     there is no `license`/`citation_required` here (those live inside a
 *     UTCEF file's own `metadata` block instead, see utcef.ts).
 *   - `bounding_box` is nested under `region`, not a top-level source field.
 *   - static files carry `sha256`/`size_bytes`; template (forecast/nowcast)
 *     files carry `url_template`/`forecast_hours`/`cycle_hours` instead and
 *     have no hash (their freshness is judged by `update_check.method:
 *     "expiry"`, not a hash compare).
 *   - the real catalog has been observed omitting `url` on some static utcef
 *     file entries even though the spec marks it required — treated as
 *     optional here defensively (the download engine derives a fallback URL).
 */

import {
  CHART_DATUMS,
  WATER_LEVEL_DATUM_METHODS,
  WATER_LEVEL_FILE_TAGS,
  datumMethodPairAllowed,
  waterLevelFileName,
} from './waterLevelDatum.js';

/** Highest `catalog_schema_version` major this plugin understands. */
export const SUPPORTED_CATALOG_SCHEMA_MAJOR = 1;

export interface BoundingBox {
  min_lat: number;
  min_lon: number;
  max_lat: number;
  max_lon: number;
}

// The backend never interprets geometry contents — pure passthrough to the
// frontend map — so a minimal structural type is used instead of adding a
// @types/geojson dependency to the backend.
export interface GeoJsonGeometry {
  type: 'Polygon' | 'MultiPolygon';
  coordinates: unknown;
}

export interface CatalogRegion {
  name: string;
  bounding_box: BoundingBox;
  boundary_geometry: GeoJsonGeometry;
}

export interface UpdateCheck {
  method: 'sha256' | 'expiry';
  last_checked: string;
  /** 'expiry' only. */
  max_age_hours?: number;
  /** 'expiry' only. */
  latest_cycle?: string;
}

export interface StaticCatalogFile {
  filename: string;
  /** `grib2-datum-separation` files only (catalog 1.1.0): the region the grid belongs to, and the two datums it converts between. */
  region_id?: string;
  from_datum?: string;
  to_datum?: string;
  /** Separation grids only; never `raw`. */
  datum_method?: string;
  /** Separation grids only (catalog 1.1.0): true when this exact grid (matching sha256) passed tide-gauge validation. */
  datum_validated?: boolean;
  /** Spec: required. Real catalog has been observed omitting it on some entries — treat as optional. */
  url?: string;
  sha256?: string;
  size_bytes: number;
}

export interface TemplateCatalogFile {
  region_id: string;
  name: string;
  description: string;
  boundary_geometry: GeoJsonGeometry;
  type: 'forecast' | 'nowcast';
  /**
   * Disambiguates multiple files that would otherwise share `region_id` +
   * `type` (catalog schema, spec §3.3) — a source should bundle every
   * forecast horizon it publishes into ONE file (`forecast_hours: [24, 48,
   * 72]`) whenever possible, and omit this. Only set when the upstream data
   * genuinely can't be bundled (e.g. BSH publishes each forecast day as a
   * separate file with its own cycle availability), one entry per horizon,
   * same region_id/type, distinct `variant` (e.g. "+24h"/"+48h"/"+72h").
   */
  variant?: string;
  /** Contains {YYYYMMDD}, {HH}, {hour:03d} placeholders. */
  url_template: string;
  forecast_hours: number[];
  cycle_hours: string[];
  /** `grib2-waterlevel` files only (catalog 1.1.0): the region of the linked currents source this file belongs to. */
  currents_region_id?: string;
  /** `grib2-waterlevel` files only. ALWAYS set after validation (the file's own value, else the source's; a file with neither is dropped). */
  vertical_datum?: string;
  datum_method?: string;
  datum_conversions?: DatumConversion[];
  /**
   * `grib2-waterlevel` files only (catalog 1.1.0, router-data#55): true when the file's method passed tide-gauge
   * validation on its own chart datum. Not tied to a sha256 (a forecast file is new every cycle). Kept only when it is
   * a boolean on a chart datum (`CHART_DATUMS`); dropped with a warning otherwise, the file stays.
   */
  datum_validated?: boolean;
}

/** A way to reach another datum from a water-level file's own: the separation grid is `source_id` / the file of `region_id`. */
export interface DatumConversion {
  to_datum: string;
  source_id: string;
  region_id: string;
}

export type CatalogFile = StaticCatalogFile | TemplateCatalogFile;

export function isTemplateFile(f: CatalogFile): f is TemplateCatalogFile {
  return typeof (f as TemplateCatalogFile).url_template === 'string';
}

export type CatalogSourceType = 'harmonic' | 'grib2' | 'utcef' | 'grib2-waterlevel' | 'grib2-datum-separation';

/**
 * Source types of a newer minor schema version that this plugin does not
 * consume are dropped WITHOUT a warning, like any additive field; a type
 * outside this set is still reported, so a typo in the catalog stays visible.
 * Empty since 1.1.0's water-level types are consumed (8d); the mechanism stays
 * for the next additive type.
 */
const KNOWN_UNSUPPORTED_SOURCE_TYPES: ReadonlySet<string> = new Set<string>();

export interface CatalogSource {
  id: string;
  source: string;
  type: CatalogSourceType;
  name: string;
  description: string;
  /** Only attribution field on a catalog source — free text, may itself embed license/copyright wording. */
  contributor: string;
  url: string;
  tags: string[];
  region: CatalogRegion;
  update_check: UpdateCheck;
  files: CatalogFile[];
  /** `grib2-waterlevel` / `grib2-datum-separation` sources (catalog 1.1.0). */
  quantity?: 'water_level' | 'datum_separation';
  units?: 'm';
  /** `grib2-waterlevel` only: the grib2 currents source this one accompanies. */
  currents_source_id?: string;
  /** `grib2-waterlevel` only: default for files that carry none. */
  vertical_datum?: string;
  datum_method?: string;
}

export interface CatalogDocument {
  catalog_schema_version: string;
  version: number;
  generated: string;
  source_count: number;
  sources: CatalogSource[];
}

function parseMajor(semver: unknown): number {
  return parseInt(String(semver ?? '').split('.')[0], 10);
}

function isBoundingBox(v: any): v is BoundingBox {
  return v && Number.isFinite(v.min_lat) && Number.isFinite(v.min_lon) && Number.isFinite(v.max_lat) && Number.isFinite(v.max_lon);
}

function isGeoJsonGeometry(v: any): v is GeoJsonGeometry {
  return v && (v.type === 'Polygon' || v.type === 'MultiPolygon') && v.coordinates !== undefined;
}

function isRegion(v: any): v is CatalogRegion {
  return v && typeof v.name === 'string' && isBoundingBox(v.bounding_box) && isGeoJsonGeometry(v.boundary_geometry);
}

function isUpdateCheck(v: any): v is UpdateCheck {
  return v && (v.method === 'sha256' || v.method === 'expiry') && typeof v.last_checked === 'string';
}

function isCatalogFile(v: any): v is CatalogFile {
  if (!v) return false;
  if (typeof v.url_template === 'string') {
    return (
      typeof v.region_id === 'string' &&
      typeof v.name === 'string' &&
      (v.type === 'forecast' || v.type === 'nowcast') &&
      Array.isArray(v.forecast_hours) &&
      Array.isArray(v.cycle_hours)
    );
  }
  return typeof v.filename === 'string' && Number.isFinite(v.size_bytes) && v.size_bytes >= 0;
}

const SOURCE_TYPES: ReadonlySet<string> = new Set(['harmonic', 'grib2', 'utcef', 'grib2-waterlevel', 'grib2-datum-separation']);

/** Last path segment of a URL template, without query or fragment (rule R1 compares it with the file name). */
function lastPathSegment(urlTemplate: string): string {
  const noQuery = urlTemplate.split(/[?#]/)[0];
  return noQuery.slice(noQuery.lastIndexOf('/') + 1);
}

/** `isCatalogFile` without the type narrowing: the water-level validators read fields the base types do not declare. */
function looksLikeCatalogFile(v: any): boolean {
  return isCatalogFile(v);
}

/** Does the template, with sample values for its placeholders, make an absolute http(s)/ftp URL? */
function expandsToAbsoluteUrl(template: string): boolean {
  try {
    const url = new URL(
      template
        .replace(/\{YYYYMMDD\}/g, '20260101')
        .replace(/\{HH\}/g, '00')
        .replace(/\{hour:03d\}/g, '000'),
    );
    return ['http:', 'https:', 'ftp:'].includes(url.protocol) && url.hostname !== '';
  } catch {
    return false;
  }
}

function validateDatumConversions(raw: any, where: string, warnings: string[]): DatumConversion[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    warnings.push(`${where}: datum_conversions is not an array — ignored`);
    return undefined;
  }
  const out: DatumConversion[] = [];
  for (const c of raw) {
    if (
      c &&
      typeof c.to_datum === 'string' &&
      Object.prototype.hasOwnProperty.call(WATER_LEVEL_FILE_TAGS, c.to_datum) &&
      typeof c.source_id === 'string' &&
      typeof c.region_id === 'string'
    ) {
      out.push({ to_datum: c.to_datum, source_id: c.source_id, region_id: c.region_id });
    } else {
      warnings.push(`${where}: dropped a malformed datum_conversions entry`);
    }
  }
  return out;
}

/** Resolves and checks one water-level file against router-data#45 (vocabulary, pair, R1). Null = drop, the warning is already recorded. */
function validateWaterLevelFile(raw: any, source: any, sourceId: string, warnings: string[]): TemplateCatalogFile | null {
  const name = typeof raw?.region_id === 'string' ? raw.region_id : '?';
  const where = `source "${sourceId}" file "${name}"`;
  if (!looksLikeCatalogFile(raw) || typeof raw.url_template !== 'string') {
    warnings.push(`${where}: malformed water-level file entry — dropped`);
    return null;
  }
  if (typeof raw.currents_region_id !== 'string' || !raw.currents_region_id) {
    warnings.push(`${where}: no currents_region_id — dropped`);
    return null;
  }
  // The file wins over the source; a datum is never defaulted.
  const datum = raw.vertical_datum ?? source.vertical_datum;
  const method = raw.datum_method ?? source.datum_method;
  if (typeof datum !== 'string' || !datum) {
    warnings.push(`${where}: no vertical_datum on the file or the source — dropped`);
    return null;
  }
  if (!Object.prototype.hasOwnProperty.call(WATER_LEVEL_FILE_TAGS, datum)) {
    warnings.push(`${where}: unknown vertical_datum "${datum}" — dropped`);
    return null;
  }
  if (typeof method !== 'string' || !method) {
    warnings.push(`${where}: no datum_method on the file or the source — dropped`);
    return null;
  }
  if (!WATER_LEVEL_DATUM_METHODS.includes(method)) {
    warnings.push(`${where}: unknown datum_method "${method}" — dropped`);
    return null;
  }
  if (!datumMethodPairAllowed(datum, method)) {
    warnings.push(`${where}: datum_method "${method}" is not allowed with vertical_datum "${datum}" — dropped`);
    return null;
  }
  const expected = waterLevelFileName(raw.region_id, datum);
  const actual = lastPathSegment(raw.url_template);
  if (actual !== expected) {
    warnings.push(`${where}: url_template ends in "${actual}", expected "${expected}" — dropped`);
    return null;
  }
  if (!isGeoJsonGeometry(raw.boundary_geometry)) {
    warnings.push(`${where}: boundary_geometry is missing or not a Polygon/MultiPolygon — dropped`);
    return null;
  }
  if (!expandsToAbsoluteUrl(raw.url_template)) {
    warnings.push(`${where}: url_template does not expand to an absolute http(s)/ftp URL — dropped`);
    return null;
  }
  if (!Array.isArray(raw.forecast_hours) || raw.forecast_hours.length === 0) {
    warnings.push(`${where}: empty forecast_hours — dropped`);
    return null;
  }
  const conversions = validateDatumConversions(raw.datum_conversions, where, warnings);
  const file: TemplateCatalogFile = { ...raw, vertical_datum: datum, datum_method: method };
  if (
    raw.datum_validated !== undefined &&
    (typeof raw.datum_validated !== 'boolean' || (raw.datum_validated && !CHART_DATUMS.includes(datum)))
  ) {
    warnings.push(
      typeof raw.datum_validated !== 'boolean'
        ? `${where}: datum_validated is not a boolean — ignored`
        : `${where}: datum_validated on "${datum}", which is not a chart datum — ignored`,
    );
    delete file.datum_validated;
  }
  if (conversions) file.datum_conversions = conversions;
  else delete file.datum_conversions;
  return file;
}

function validateSeparationFile(raw: any, sourceId: string, warnings: string[]): StaticCatalogFile | null {
  const where = `source "${sourceId}" file "${raw?.filename ?? '?'}"`;
  if (!looksLikeCatalogFile(raw) || typeof raw.url_template === 'string') {
    warnings.push(`${where}: malformed datum-separation file entry — dropped`);
    return null;
  }
  const f = raw;
  if (typeof f.region_id !== 'string' || !f.region_id) {
    warnings.push(`${where}: no region_id — dropped`);
    return null;
  }
  const known = (d: unknown) => typeof d === 'string' && Object.prototype.hasOwnProperty.call(WATER_LEVEL_FILE_TAGS, d);
  if (!known(f.from_datum) || !known(f.to_datum) || f.from_datum === f.to_datum) {
    warnings.push(`${where}: from_datum/to_datum missing, unknown or equal — dropped`);
    return null;
  }
  if (typeof f.datum_method !== 'string' || f.datum_method === 'raw' || !WATER_LEVEL_DATUM_METHODS.includes(f.datum_method)) {
    warnings.push(`${where}: datum_method missing, unknown or raw — dropped`);
    return null;
  }
  // Spec §10: the method must be allowed for the datum it converts from or to.
  if (!datumMethodPairAllowed(f.from_datum, f.datum_method) && !datumMethodPairAllowed(f.to_datum, f.datum_method)) {
    warnings.push(`${where}: datum_method "${f.datum_method}" is allowed for neither "${f.from_datum}" nor "${f.to_datum}" — dropped`);
    return null;
  }
  if (f.datum_validated !== undefined && typeof f.datum_validated !== 'boolean') {
    warnings.push(`${where}: datum_validated is not a boolean — dropped`);
    return null;
  }
  return f;
}

/**
 * The plugin's own `source=` vocabulary: `merged` (priority-merged mode) and the `grib:` / `utcef:` / `orphan:` /
 * `legacy:` label prefixes. A catalog dataset id must not collide with it. A plain constant: no S-100 import here.
 * The bare words `grib`/`utcef`/`orphan`/`legacy` are reserved too: a template install id is derived as
 * `${sourceId}:${region_id}:${fileType}`, so a source with id `grib` would yield `grib:north:forecast`, which looks
 * like a reserved prefix form and would be skipped by /coverage.
 */
export const RESERVED_SOURCE_ID = /^(merged|grib|utcef|orphan|legacy|wl)$|^(grib|utcef|orphan|legacy|wl):/;

function validateSource(raw: any, warnings: string[]): CatalogSource | null {
  const id = raw?.id;
  if (typeof id !== 'string' || !id) {
    warnings.push('dropped a catalog source with no id');
    return null;
  }
  if (RESERVED_SOURCE_ID.test(id)) {
    warnings.push(
      `source "${id}": id is reserved ("merged", "grib", "utcef", "orphan", "legacy", "wl" or a grib:/utcef:/orphan:/legacy:/wl: prefix) — dropped`,
    );
    return null;
  }
  if (!SOURCE_TYPES.has(raw.type)) {
    if (KNOWN_UNSUPPORTED_SOURCE_TYPES.has(raw.type)) return null;
    warnings.push(`source "${id}": unknown type "${raw.type}" — dropped`);
    return null;
  }
  if (!isRegion(raw.region)) {
    warnings.push(`source "${id}": missing/invalid region — dropped`);
    return null;
  }
  if (!isUpdateCheck(raw.update_check)) {
    warnings.push(`source "${id}": missing/invalid update_check — dropped`);
    return null;
  }
  if (raw.type === 'grib2-waterlevel' || raw.type === 'grib2-datum-separation') return validateWaterLevelSource(raw, warnings);
  const files: CatalogFile[] = Array.isArray(raw.files)
    ? raw.files.filter((f: any) => {
        const ok = isCatalogFile(f);
        if (!ok) warnings.push(`source "${id}": dropped a malformed file entry`);
        return ok;
      })
    : [];

  return {
    id,
    source: String(raw.source ?? ''),
    type: raw.type,
    name: String(raw.name ?? id),
    description: String(raw.description ?? ''),
    contributor: String(raw.contributor ?? ''),
    url: String(raw.url ?? ''),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    region: raw.region,
    update_check: raw.update_check,
    files,
  };
}

function validateWaterLevelSource(raw: any, warnings: string[]): CatalogSource | null {
  const id: string = raw.id;
  const waterLevel = raw.type === 'grib2-waterlevel';
  if (raw.quantity !== (waterLevel ? 'water_level' : 'datum_separation') || raw.units !== 'm') {
    warnings.push(`source "${id}": quantity/units must be ${waterLevel ? 'water_level' : 'datum_separation'}/m — dropped`);
    return null;
  }
  if (waterLevel && (typeof raw.currents_source_id !== 'string' || !raw.currents_source_id)) {
    warnings.push(`source "${id}": no currents_source_id — dropped`);
    return null;
  }
  const rawFiles: any[] = Array.isArray(raw.files) ? raw.files : [];
  const files: CatalogFile[] = [];
  const seenRegions = new Set<string>();
  const seenFilenames = new Set<string>();
  for (const f of rawFiles) {
    const v = waterLevel ? validateWaterLevelFile(f, raw, id, warnings) : validateSeparationFile(f, id, warnings);
    if (!v) continue;
    if (waterLevel) {
      // Spec 9.1/9.5: one file per region, and it describes the currents region of the same id.
      const t = v as TemplateCatalogFile;
      if (t.currents_region_id !== t.region_id) {
        warnings.push(
          `source "${id}" file "${t.region_id}": currents_region_id "${t.currents_region_id}" differs from region_id — dropped`,
        );
        continue;
      }
      if (seenRegions.has(t.region_id)) {
        warnings.push(`source "${id}" file "${t.region_id}": duplicate region_id — dropped`);
        continue;
      }
      seenRegions.add(t.region_id);
    }
    if (!waterLevel) {
      // A filename names the grid's install and its file on disk: it must be unique within the source.
      const name = (v as StaticCatalogFile).filename;
      if (seenFilenames.has(name)) {
        warnings.push(`source "${id}" file "${name}": duplicate filename — dropped`);
        continue;
      }
      seenFilenames.add(name);
    }
    files.push(v);
  }
  if (files.length === 0) {
    warnings.push(`source "${id}": no valid files left — dropped`);
    return null;
  }
  const source: CatalogSource = {
    id,
    source: String(raw.source ?? ''),
    type: raw.type,
    name: String(raw.name ?? id),
    description: String(raw.description ?? ''),
    contributor: String(raw.contributor ?? ''),
    url: String(raw.url ?? ''),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    region: raw.region,
    update_check: raw.update_check,
    files,
    quantity: raw.quantity,
    units: 'm',
  };
  if (waterLevel) {
    source.currents_source_id = raw.currents_source_id;
    if (typeof raw.vertical_datum === 'string') source.vertical_datum = raw.vertical_datum;
    if (typeof raw.datum_method === 'string') source.datum_method = raw.datum_method;
  }
  return source;
}

/**
 * Validates + sanitizes a raw fetched/cached JSON blob. Drops individually
 * malformed sources with a warning rather than rejecting the whole document;
 * rejects the WHOLE document on a missing/unparsable catalog_schema_version, a major mismatch or a non-array `sources`
 * (mirrors utcef.ts's per-file major-version rejection, applied catalog-wide
 * since there is only one document here, not many independent files).
 */
export function validateCatalogDocument(raw: unknown): { document: CatalogDocument; warnings: string[] } {
  const warnings: string[] = [];
  const doc = raw as any;
  if (!doc || typeof doc !== 'object') {
    throw new Error('catalog document is not a JSON object');
  }
  const major = parseMajor(doc.catalog_schema_version);
  if (!Number.isFinite(major)) {
    throw new Error(`catalog_schema_version ${JSON.stringify(doc.catalog_schema_version)} is missing or unparsable`);
  }
  if (major > SUPPORTED_CATALOG_SCHEMA_MAJOR) {
    throw new Error(`catalog_schema_version ${doc.catalog_schema_version} major ${major} > supported ${SUPPORTED_CATALOG_SCHEMA_MAJOR}`);
  }
  if (!Array.isArray(doc.sources)) {
    throw new Error('catalog document has no sources array');
  }
  const rawSources: any[] = doc.sources;
  const sources: CatalogSource[] = [];
  for (const s of rawSources) {
    const v = validateSource(s, warnings);
    if (v) sources.push(v);
  }
  // The link must point at a grib2 source of the SAME document, which can only
  // be checked once every source is validated. A currents source is never
  // touched here: only the water-level source is dropped.
  const grib2Ids = new Set(sources.filter((s) => s.type === 'grib2').map((s) => s.id));
  for (let i = sources.length - 1; i >= 0; i--) {
    const s = sources[i];
    if (s.type === 'grib2-waterlevel' && !grib2Ids.has(s.currents_source_id ?? '')) {
      warnings.push(`source "${s.id}": currents_source_id "${s.currents_source_id}" is not a grib2 source of this catalog — dropped`);
      sources.splice(i, 1);
    }
  }
  // Spec 9.5: a water-level file describes a region of the linked currents source.
  for (let i = sources.length - 1; i >= 0; i--) {
    const s = sources[i];
    if (s.type !== 'grib2-waterlevel') continue;
    const currents = sources.find((c) => c.type === 'grib2' && c.id === s.currents_source_id);
    const regions = new Set((currents?.files ?? []).filter(isTemplateFile).map((f) => f.region_id));
    s.files = s.files.filter((f) => {
      const ok = isTemplateFile(f) && regions.has(f.currents_region_id ?? '');
      if (!ok) {
        warnings.push(
          `source "${s.id}" file "${(f as TemplateCatalogFile).region_id}": currents_region_id is not a region of "${s.currents_source_id}" — dropped`,
        );
      }
      return ok;
    });
    if (s.files.length === 0) {
      warnings.push(`source "${s.id}": no valid files left — dropped`);
      sources.splice(i, 1);
    }
  }
  // Every lookup is by source id (first match): a water-level or separation source must never hide
  // a currents source, so an id used twice drops the water-level/separation ones. Currents stay.
  const idCount = new Map<string, number>();
  for (const s of sources) idCount.set(s.id, (idCount.get(s.id) ?? 0) + 1);
  for (let i = sources.length - 1; i >= 0; i--) {
    const s = sources[i];
    if ((s.type === 'grib2-waterlevel' || s.type === 'grib2-datum-separation') && (idCount.get(s.id) ?? 0) > 1) {
      warnings.push(`source "${s.id}": id is used by another source — dropped`);
      sources.splice(i, 1);
    }
  }
  const document: CatalogDocument = {
    catalog_schema_version: String(doc.catalog_schema_version ?? ''),
    version: Number(doc.version) || 0,
    generated: String(doc.generated ?? ''),
    source_count: sources.length,
    sources,
  };
  return { document, warnings };
}
