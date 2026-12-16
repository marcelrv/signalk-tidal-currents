// Mirrors the backend types in src/catalogTypes.ts, src/catalog.ts,
// src/manifest.ts, src/downloads.ts, src/managerApi.ts, src/storage.ts,
// src/priority.ts — kept in sync by hand (no shared package between the
// backend and this webapp).

export interface BoundingBox {
  min_lat: number;
  min_lon: number;
  max_lat: number;
  max_lon: number;
}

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
  max_age_hours?: number;
  latest_cycle?: string;
}

export interface StaticCatalogFile {
  filename: string;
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
  /** Disambiguates when region_id + type alone still resolve to more than one file (e.g. BSH's separate +24h/+48h/+72h forecast-day files). */
  variant?: string;
  url_template: string;
  forecast_hours: number[];
  cycle_hours: string[];
}

/** Backend verdict on whether a water-level file can be used as S-104 (GET /catalog adds it to every `grib2-waterlevel` file). */
export interface S104Eligibility {
  eligible: boolean;
  /** Vertical datum id, e.g. 'lat', 'mllw', 'msl', 'model_native'. */
  datum: string;
  method: string;
  s100VerticalDatum: number | null;
  /** Set when the file is only usable after a datum conversion (to `toDatum`). */
  via?: { toDatum: string };
  /** Why the file is not eligible (shown as a tooltip). */
  reason?: string;
}

/** A water-level file: a template file linked to a region of a currents source. */
export interface WaterLevelCatalogFile extends TemplateCatalogFile {
  currents_region_id: string;
  vertical_datum?: string;
  datum_method?: string;
  datum_conversions?: Array<{ to_datum: string; source_id: string; region_id: string }>;
  s104?: S104Eligibility;
}

export type CatalogFile = StaticCatalogFile | TemplateCatalogFile | WaterLevelCatalogFile;

export function isTemplateFile(f: CatalogFile): f is TemplateCatalogFile {
  return typeof (f as TemplateCatalogFile).url_template === 'string';
}

/** Source types the catalog can carry. The backend strips `grib2-datum-separation` from /catalog; the UI ignores any other unknown type. */
export type CatalogSourceType = 'harmonic' | 'grib2' | 'utcef' | 'grib2-waterlevel';

/** Installed-dataset types: the catalog types plus the datum-separation grids that water-level installs depend on. */
export type DatasetType = CatalogSourceType | 'grib2-datum-separation';

export interface CatalogSource {
  id: string;
  source: string;
  type: CatalogSourceType;
  name: string;
  description: string;
  contributor: string;
  url: string;
  tags: string[];
  region: CatalogRegion;
  update_check: UpdateCheck;
  files: CatalogFile[];
  /** Water-level sources only. */
  quantity?: string;
  units?: string;
  /** Water-level sources only: the currents source this one is linked to (per file: `currents_region_id`). */
  currents_source_id?: string;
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

export type CatalogStatus = 'empty' | 'cached' | 'error';

export interface CatalogState {
  status: CatalogStatus;
  document: CatalogDocument | null;
  fetchedAt: string | null;
  error: string | null;
  sourceUrl: string;
  warnings: string[];
}

export interface DatasetEntry {
  id: string;
  catalogSourceId: string | null;
  type: DatasetType;
  name: string;
  files: string[];
  sizeBytes: number;
  downloadedAt: string | null;
  cycle?: string;
  regionId?: string;
  /** A region can carry both a forecast and a nowcast file (real NOAA catalog shape) — region_id alone doesn't uniquely re-select the same one. */
  fileType?: 'forecast' | 'nowcast';
  /** Present when region_id + fileType still doesn't uniquely identify the file (e.g. BSH's +24h/+48h/+72h forecast-day files). */
  variant?: string;
  status: 'active' | 'update-available' | 'error';
  updateCheckMethod?: 'sha256' | 'expiry';
  expiresAt?: string;
  remainingHours?: number;
  maxAgeHours?: number;
  /** Included in auto-download (false = opted out) — always false for orphans (no catalogSourceId to re-download against). */
  autoUpdate: boolean;
  contributor?: string;
  sourceUrl?: string;
  license?: string;
  licenseUrl?: string;
  citationRequired?: string;
  copyright?: string;
  /** Who installed it (absent = 'user'): a companion is a water-level file fetched with its currents region, a dependency a datum-separation grid. */
  origin?: 'user' | 'companion' | 'dependency';
  /** Water-level installs: install ids of the datum-separation grids they use. */
  datumDeps?: string[];
  /** Per-file installs (a datum grid): the catalog file name a refresh re-selects. */
  filename?: string;
  /** Datum grids: a water-level install still needs it (decided by the backend, same rule as its delete refusal). */
  inUse?: boolean;
  /** Water-level installs: the linked currents source and region. */
  companionOf?: { sourceId: string; regionId: string };
}

export interface StorageStats {
  /** Absolute plugin data directory on the server. Admin-only: the server strips it for read-only visitors. */
  path?: string;
  totalBytes: number | null;
  freeBytes: number | null;
  usedByPluginBytes: number;
}

export interface CleanupCandidate {
  id: string;
  catalogSourceId: string | null;
  name: string;
  type: DatasetType;
  sizeBytes: number;
  distanceNm: number | null;
  downloadedAt: string | null;
}

export interface CleanupCandidatesResponse {
  vesselPosition: { lat: number; lon: number } | null;
  maxDistanceNm: number;
  candidates: CleanupCandidate[];
}

export type DownloadJobState = 'queued' | 'active' | 'done' | 'error';

export interface DownloadJob {
  id: string;
  catalogSourceId: string;
  state: DownloadJobState;
  bytes: number;
  totalBytes: number | null;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  resultInstallId?: string;
}

export type SourceType = 'grib2' | 'utcef' | 'harmonic';

/** Auto-download interval in hours; 0 = Off. */
export type AutoDownloadInterval = 0 | 1 | 6 | 12 | 24;

export interface AutoDownloadSweep {
  at: string;
  started: string[];
  skippedInFlight: string[];
  skippedDiskFull: string[];
  error?: string;
  catalogError?: string;
}

/** GET/PUT /settings/auto-download — the scheduled "Update All". */
export interface AutoDownloadSettings {
  intervalHours: AutoDownloadInterval;
  choices: AutoDownloadInterval[];
  lastSweep: AutoDownloadSweep | null;
  nextCheckAt: string | null;
  running: boolean;
  /** Also download water-level (S-104) files for the installed currents regions. */
  includeWaterLevel: boolean;
  /** Water-level install ids the user deleted while they were companions (not brought back). */
  declined: string[];
}

export interface PriorityResponse {
  order: SourceType[];
  default: SourceType[];
  /** Resolved per-dataset stack (PRD §5.3 Phase 3): install ids top-first — persisted order first, then unranked installs in type order. */
  datasets: string[];
}

export interface VectorResponse {
  source: 'grib' | 'utcef' | 'station';
  station: { id: string; name: string; distanceKm?: number } | null;
  sample: { time: string; speedKn: number | null; direction: number | null; u: number | null; v: number | null };
}
