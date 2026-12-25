import type {
  CatalogSource,
  CatalogSourceType,
  DatasetEntry,
  DatasetType,
  S104Eligibility,
  SourceType,
  WaterLevelCatalogFile,
} from '../api/types';
import type { SourceRow } from './sources';

/** Types the UI knows how to show. Anything else in a catalog (a newer schema) is ignored, never rendered half-understood. */
const KNOWN_SOURCE_TYPES: ReadonlySet<string> = new Set<CatalogSourceType>(['harmonic', 'grib2', 'utcef', 'grib2-waterlevel']);

export const isKnownSourceType = (type: string): type is CatalogSourceType => KNOWN_SOURCE_TYPES.has(type);

export const isWaterLevelType = (type: string): boolean => type === 'grib2-waterlevel';

/** A currents source type (harmonic / grib2 / utcef) — the only kinds the priority stack and wizard deal with. */
export const isCurrentsType = (type: string): type is SourceType => type === 'grib2' || type === 'utcef' || type === 'harmonic';

export const isWaterLevelDataset = (d: DatasetEntry): boolean => d.type === 'grib2-waterlevel';

export const isSeparationDataset = (d: DatasetEntry): boolean => d.type === 'grib2-datum-separation';

export const isWaterLevelFile = (f: unknown): f is WaterLevelCatalogFile =>
  typeof f === 'object' && f !== null && typeof (f as WaterLevelCatalogFile).currents_region_id === 'string';

/** Currents installs only (what the priority stack ranks). Orphans keep their type, so they stay in. */
export const currentsDatasets = (datasets: DatasetEntry[]): DatasetEntry[] => datasets.filter((d) => isCurrentsType(d.type));

export const waterLevelDatasets = (datasets: DatasetEntry[]): DatasetEntry[] => datasets.filter(isWaterLevelDataset);

const DATUM_LABEL: Record<string, string> = {
  lat: 'LAT',
  mllw: 'MLLW',
  msl: 'MSL',
  chs_cd: 'CD',
  igld85: 'IGLD85',
  lwd: 'LWD',
  bscd2000: 'BSCD2000',
};

export const datumLabel = (datum: string): string => DATUM_LABEL[datum] ?? datum.toUpperCase();

export interface DatumBadge {
  text: string;
  /** 'ok' = usable as S-104 on a chart datum; 'caution' = not a chart datum. */
  tone: 'ok' | 'caution';
  title?: string;
}

/** The per-file datum badge (design "Webapp" paragraph of 8d). Null when the backend sent no `s104` verdict. */
export function datumBadge(s104: S104Eligibility | undefined): DatumBadge | null {
  if (!s104) return null;
  if (!s104.eligible) {
    // Only the model's own level is "not chart datum"; a chart datum that has no S-100 code yet is a different story.
    if (s104.datum === 'model_native') return { text: 'Model level, not chart datum', tone: 'caution', title: s104.reason };
    if (s104.datum === 'lwd') return { text: 'Chart datum (LWD), not served as S-104', tone: 'caution', title: s104.reason };
    return { text: 'Chart datum, not yet S-104 (no S-100 code)', tone: 'caution', title: s104.reason };
  }
  if (s104.via?.toDatum === 'msl') return { text: 'S-104 via conversion (MSL, not chart datum)', tone: 'caution' };
  if (s104.via) return { text: `S-104 ready via conversion → ${datumLabel(s104.via.toDatum)}`, tone: 'ok' };
  if (s104.datum === 'msl') return { text: 'S-104 (MSL, not chart datum)', tone: 'caution' };
  return { text: `S-104 ready · ${datumLabel(s104.datum)}`, tone: 'ok' };
}

/** Files of a water-level source (older/odd shapes without the link field are skipped). */
export const waterLevelFiles = (source: CatalogSource): WaterLevelCatalogFile[] => source.files.filter(isWaterLevelFile);

/** The water-level file a row stands for. */
export function fileForRow(row: SourceRow): WaterLevelCatalogFile | undefined {
  const files = waterLevelFiles(row.source);
  return files.find((f) => f.region_id === row.regionId) ?? (files.length === 1 ? files[0] : undefined);
}

/** The row of the linked currents source/region (falls back to any row of that source), for a "go to currents" link. */
export function currentsRowFor(
  rows: SourceRow[],
  currentsSourceId: string | undefined,
  currentsRegionId: string | undefined,
): SourceRow | undefined {
  if (!currentsSourceId) return undefined;
  const ofSource = rows.filter((r) => r.source.id === currentsSourceId);
  return ofSource.find((r) => currentsRegionId !== undefined && r.regionId === currentsRegionId) ?? ofSource[0];
}

/** Eligible water-level files the catalog has for the user's installed currents regions. */
export function countEligibleForInstalled(sources: CatalogSource[], datasets: DatasetEntry[]): number {
  const installed = new Set(
    datasets.filter((d) => d.type === 'grib2' && d.catalogSourceId && d.regionId).map((d) => `${d.catalogSourceId}\n${d.regionId}`),
  );
  if (installed.size === 0) return 0;
  let n = 0;
  for (const s of sources) {
    if (!isWaterLevelType(s.type)) continue;
    for (const f of waterLevelFiles(s)) {
      if (f.s104?.eligible && installed.has(`${s.currents_source_id}\n${f.currents_region_id}`)) n++;
    }
  }
  return n;
}

/**
 * User-facing type names (#26). Display text only: API values, catalog types,
 * file formats and storage directories keep their technical names. Kept in
 * step with the router-data catalog site, so a boater sees the same words in both.
 */
export const TYPE_BADGE: Record<DatasetType, string> = {
  grib2: 'Forecast',
  utcef: 'Astronomical',
  harmonic: 'Stations',
  'grib2-waterlevel': 'Water level',
  'grib2-datum-separation': 'Datum grid',
};

/** Format / qualifier shown next to the name where there is room, e.g. "Forecast (GRIB2)". */
export const TYPE_QUALIFIER: Record<DatasetType, string> = {
  grib2: 'GRIB2',
  utcef: 'UTCEF',
  harmonic: 'legacy',
  'grib2-waterlevel': 'GRIB2',
  'grib2-datum-separation': 'GRIB2',
};

/** One-line explanation for tooltips. */
export const TYPE_DETAIL: Record<DatasetType, string> = {
  grib2: 'Forecast currents (GRIB2): ocean model output, refreshed daily; most models include tide and weather',
  utcef: 'Astronomical currents (UTCEF): tidal stream predictions, no weather; valid for years',
  harmonic: 'Tidal current stations (legacy harmonic files): astronomical predictions at fixed points',
  'grib2-waterlevel': 'Water level forecast (GRIB2): model water level, a separate layer from currents',
  'grib2-datum-separation': 'Datum grid (GRIB2): converts model water level to chart datum',
};

/** "Forecast (GRIB2)" — the long form for filter pills and headings. */
export const typeLabelLong = (type: DatasetType): string => `${TYPE_BADGE[type]} (${TYPE_QUALIFIER[type]})`;
