// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Water-level datum rule shared by the catalog validator (catalogTypes.ts), the download
 * companion planner (waterLevelCompanions.ts) and `/coverage` (s100Coverage.ts re-exports
 * the vocabulary and the eligibility rule from here). Pure, no I/O.
 */

// ── Water level: datum vocabulary and the S-104 eligibility rule ──

/**
 * `datum` strings of the catalog (router-data#45) and the S-100 vertical datum code each maps to.
 * `null` = no code chosen yet (the string is known, the mapping is not).
 * PROVISIONAL: the mapping is agreed with router-data#29; only the obvious codes are filled in.
 */
export const WATER_LEVEL_DATUMS: Readonly<Record<string, number | null>> = {
  // TODO(router-data#29): model-native has no S-100 code until reference-level grids exist (router-data#28).
  model_native: null,
  msl: 3,
  lat: 23,
  mllw: 12,
  // TODO(router-data#29): chart datum of the Canadian Hydrographic Service, no S-100 code chosen.
  chs_cd: null,
  // TODO(router-data#29): International Great Lakes Datum 1985, no S-100 code chosen.
  igld85: null,
  // Low Water Datum of the Great Lakes (a fixed height above IGLD 1985 per lake): the S-100 vertical datum list has no
  // code for it, and it is never relabelled as another datum, so it is not served as S-104 (signalk-tidal-currents#53).
  lwd: null,
  // Baltic Sea Chart Datum 2000, IHO GI Registry chart datum 44 (router-data#52).
  bscd2000: 44,
};

/** Chart datums: the datums a water-level file's own `datum_validated` may be true for (catalog spec §9.1). */
export const CHART_DATUMS: readonly string[] = ['lat', 'mllw', 'chs_cd', 'lwd', 'bscd2000'];

/** `datum_method` values of the catalog (router-data#45): how the level was tied to its datum. */
export const WATER_LEVEL_DATUM_METHODS: readonly string[] = [
  'raw',
  'model_mdt',
  'model_mean',
  'provider_field',
  'official_grid',
  'tide_model_grid',
  'gauge_offsets',
];

export interface WaterLevelEligibility {
  /** S-100 vertical datum code; null when the datum is missing, unknown or has no code yet. */
  s100VerticalDatum: number | null;
  s104Eligible: boolean;
  notEligibleReason?: string;
}

/**
 * Can a water-level source be served as S-104? Pure. A missing datum is never
 * defaulted. Eligible only when the datum maps to an S-100 code, is not
 * `model_native` and the method is not `raw` (model level is refused until the
 * reference-level grids of router-data#28 convert it). A method that is not in
 * the vocabulary is refused; a missing method is not (the datum alone says what
 * the level refers to).
 */
export function waterLevelEligibility(datum: string | null | undefined, datumMethod: string | null | undefined): WaterLevelEligibility {
  const no = (s100VerticalDatum: number | null, notEligibleReason: string): WaterLevelEligibility => ({
    s100VerticalDatum,
    s104Eligible: false,
    notEligibleReason,
  });
  if (datum === null || datum === undefined || datum === '') return no(null, 'vertical datum unknown');
  if (!Object.prototype.hasOwnProperty.call(WATER_LEVEL_DATUMS, datum)) return no(null, `unknown vertical datum '${datum}'`);
  const code = WATER_LEVEL_DATUMS[datum];
  if (datum === 'model_native') return no(null, 'model-native water level is refused until reference-level grids exist (router-data#28)');
  if (datum === 'lwd') return no(null, 'Low Water Datum has no S-100 vertical datum code and is not served as another datum');
  if (code === null) return no(null, `no S-100 vertical datum code for '${datum}' yet (router-data#29)`);
  if (datumMethod === 'raw') return no(code, 'raw model level is refused until reference-level grids exist (router-data#28)');
  if (datumMethod !== null && datumMethod !== undefined && !WATER_LEVEL_DATUM_METHODS.includes(datumMethod))
    return no(code, `unknown datum method '${datumMethod}'`);
  return { s100VerticalDatum: code, s104Eligible: true };
}

// ── Served datum: the file's own datum, or one reached through a separation grid ──

/** The datum a conversion is preferred to land on: chart datum first. */
export const WATER_LEVEL_CONVERSION_PREFERENCE: readonly string[] = ['lat', 'bscd2000', 'mllw', 'msl'];

function conversionRank(datum: string): number {
  const i = WATER_LEVEL_CONVERSION_PREFERENCE.indexOf(datum);
  return i === -1 ? WATER_LEVEL_CONVERSION_PREFERENCE.length : i;
}

/**
 * One way found to reach another datum from a water-level file's own: a separation grid (`grid` identifies it, the
 * caller's own type: a catalog reference for the planner, a file name for the loader). `unusableReason` set = the grid
 * exists but cannot be applied (e.g. a different grid geometry); it is never applied then.
 */
export interface ConversionCandidate<G = string> {
  toDatum: string;
  /** The grid's `datum_method`; null/undefined = not recorded (not refused, as for a file). */
  method: string | null | undefined;
  grid: G;
  /** True when the separation grid passed tide-gauge validation (catalog `datum_validated`). */
  datumValidated?: boolean;
  unusableReason?: string;
}

/** What a water-level file is served as. `servedDatum` is the datum of the values handed out (after a conversion). */
export interface ServedDatum<G = string> {
  eligible: boolean;
  /** S-100 vertical datum code of the SERVED level; null when not eligible and the file's own datum has none. */
  s100VerticalDatum: number | null;
  /** Catalog datum name of the served values; `'unknown'` when the file's datum is missing or refused. */
  servedDatum: string;
  /** The file's own datum; null = unknown / refused (never defaulted). */
  fileDatum: string | null;
  /** The file's own datum method; null = none recorded. */
  method: string | null;
  /** Set when the level is served through a separation grid. */
  via?: { toDatum: string; grid: G };
  /** True when the served datum passed tide-gauge validation (router-data#56); omitted when false. */
  datumValidated?: boolean;
  /** Why it is not eligible. */
  reason?: string;
}

/** The file's own validation: true only for a chart datum the catalog marked `datum_validated` (served without conversion). */
function directValidated(datum: string | null, fileValidated: boolean | undefined): boolean {
  return fileValidated === true && datum !== null && CHART_DATUMS.includes(datum);
}

/** A file whose datum is missing or refused: not eligible, never defaulted. */
export function unknownServedDatum<G = string>(reason: string): ServedDatum<G> {
  return { eligible: false, s100VerticalDatum: null, servedDatum: 'unknown', fileDatum: null, method: null, reason };
}

/**
 * The ONE rule for "can this water-level file be served as S-104, and as which datum": the loader, `/coverage` and the
 * download planner all call it. Pure. Direct eligibility of the file's own datum first; else the first usable
 * conversion in `WATER_LEVEL_CONVERSION_PREFERENCE` order (chart datum first, unlisted datums last, ties keep the
 * order given) whose own datum/method pair is eligible; else not eligible, with the reason of the first conversion
 * that was found but unusable when there is one (more informative), else the direct reason. A datum is never defaulted.
 */
export function resolveServedDatum<G = string>(
  fileDatum: string | null | undefined,
  fileMethod: string | null | undefined,
  candidates: readonly ConversionCandidate<G>[] = [],
  fileValidated?: boolean,
): ServedDatum<G> {
  const datum = fileDatum === undefined || fileDatum === '' ? null : fileDatum;
  const method = fileMethod === undefined || fileMethod === '' ? null : fileMethod;
  const direct = waterLevelEligibility(datum, method);
  const base = { fileDatum: datum, method, servedDatum: datum ?? 'unknown' };
  if (direct.s104Eligible)
    return {
      ...base,
      eligible: true,
      s100VerticalDatum: direct.s100VerticalDatum,
      ...(directValidated(datum, fileValidated) ? { datumValidated: true } : {}),
    };

  // A conversion starts from the file's own datum: with none known there is nothing to convert from.
  // LWD is never served as another datum, so a separation grid from it is not used either.
  if (datum === null || datum === 'lwd') return { ...base, eligible: false, s100VerticalDatum: null, reason: direct.notEligibleReason };
  let unusable: string | undefined;
  for (const c of [...candidates].sort((a, b) => conversionRank(a.toDatum) - conversionRank(b.toDatum))) {
    if (c.unusableReason !== undefined) {
      unusable ??= c.unusableReason;
      continue;
    }
    const converted = waterLevelEligibility(c.toDatum, c.method);
    if (!converted.s104Eligible) continue;
    return {
      ...base,
      eligible: true,
      s100VerticalDatum: converted.s100VerticalDatum,
      servedDatum: c.toDatum,
      via: { toDatum: c.toDatum, grid: c.grid },
      ...(c.datumValidated === true ? { datumValidated: true } : {}),
    };
  }
  return { ...base, eligible: false, s100VerticalDatum: direct.s100VerticalDatum, reason: unusable ?? direct.notEligibleReason };
}

/**
 * Top-level folder of the Data Directory that holds water-level and
 * datum-separation downloads. Every GRIB-CURRENTS directory walk skips it (a
 * water-level file there is never parsed, ranked or listed as an orphan), and
 * water-level installs never enter the currents priority stack.
 */
export const WATERLEVEL_DIR = 'waterlevel';

// ── router-data#45 vocabulary: file name tags and allowed datum_method pairs ──

/** Catalog `vertical_datum` -> the tag a water-level file name carries (`<region_id>_wl_<tag>.grb2`, rule R1). */
export const WATER_LEVEL_FILE_TAGS: Readonly<Record<string, string>> = {
  model_native: 'native',
  msl: 'msl',
  lat: 'lat',
  mllw: 'mllw',
  chs_cd: 'cd',
  igld85: 'igld85',
  lwd: 'lwd',
  bscd2000: 'bscd2000',
};

/** Datums a `datum_method` may be combined with (router-data#45, updated in #49). `raw` is only for the model's own level. */
export const WATER_LEVEL_METHOD_DATUMS: Readonly<Record<string, readonly string[]>> = {
  raw: ['model_native'],
  model_mdt: ['msl'],
  model_mean: ['msl'],
  provider_field: ['msl', 'mllw', 'lwd'],
  official_grid: ['msl', 'lat', 'mllw', 'chs_cd', 'igld85', 'lwd'],
  tide_model_grid: ['lat'],
  gauge_offsets: ['bscd2000'],
};

/** True when `method` may be used with `datum` (both in the vocabulary). */
export function datumMethodPairAllowed(datum: string, method: string): boolean {
  return Object.prototype.hasOwnProperty.call(WATER_LEVEL_METHOD_DATUMS, method) && WATER_LEVEL_METHOD_DATUMS[method].includes(datum);
}

/** File name a water-level file must have for `regionId` and `datum`; null for a datum outside the vocabulary. */
export function waterLevelFileName(regionId: string, datum: string): string | null {
  return Object.prototype.hasOwnProperty.call(WATER_LEVEL_FILE_TAGS, datum) ? `${regionId}_wl_${WATER_LEVEL_FILE_TAGS[datum]}.grb2` : null;
}
