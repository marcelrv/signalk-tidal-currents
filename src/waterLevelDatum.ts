// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Water-level datum rule shared by the catalog validator (catalogTypes.ts), the download
 * companion planner (waterLevelCompanions.ts) and, later, `/coverage` (s100Coverage.ts on
 * its own branch carries the same code and will re-export from here). Pure, no I/O.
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
  // TODO(router-data#29): low water datum, no S-100 code chosen.
  lwd: null,
};

/** `datum_method` values of the catalog (router-data#45): how the level was tied to its datum. */
export const WATER_LEVEL_DATUM_METHODS: readonly string[] = [
  'raw',
  'model_mdt',
  'model_mean',
  'provider_field',
  'official_grid',
  'tide_model_grid',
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
  if (code === null) return no(null, `no S-100 vertical datum code for '${datum}' yet (router-data#29)`);
  if (datumMethod === 'raw') return no(code, 'raw model level is refused until reference-level grids exist (router-data#28)');
  if (datumMethod !== null && datumMethod !== undefined && !WATER_LEVEL_DATUM_METHODS.includes(datumMethod))
    return no(code, `unknown datum method '${datumMethod}'`);
  return { s100VerticalDatum: code, s104Eligible: true };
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
};

/** Datums a `datum_method` may be combined with (router-data#45, updated in #49). `raw` is only for the model's own level. */
export const WATER_LEVEL_METHOD_DATUMS: Readonly<Record<string, readonly string[]>> = {
  raw: ['model_native'],
  model_mdt: ['msl'],
  model_mean: ['msl'],
  provider_field: ['msl', 'mllw'],
  official_grid: ['msl', 'lat', 'mllw', 'chs_cd', 'igld85', 'lwd'],
  tide_model_grid: ['lat'],
};

/** True when `method` may be used with `datum` (both in the vocabulary). */
export function datumMethodPairAllowed(datum: string, method: string): boolean {
  return Object.prototype.hasOwnProperty.call(WATER_LEVEL_METHOD_DATUMS, method) && WATER_LEVEL_METHOD_DATUMS[method].includes(datum);
}

/** File name a water-level file must have for `regionId` and `datum`; null for a datum outside the vocabulary. */
export function waterLevelFileName(regionId: string, datum: string): string | null {
  return Object.prototype.hasOwnProperty.call(WATER_LEVEL_FILE_TAGS, datum) ? `${regionId}_wl_${WATER_LEVEL_FILE_TAGS[datum]}.grb2` : null;
}
