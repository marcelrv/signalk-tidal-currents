# Changelog

## Unreleased

### Added

- Baltic water level on BSCD2000 (Baltic Sea Chart Datum 2000, S-100 vertical
  datum 44): the CMEMS Baltic level is served above BSCD2000 through its
  gauge-fitted separation grid. Where the grid has no value, `/s104` writes no
  level at that node (router-data#52).
- Water-level files served on their own chart datum report `datumValidated:
true` when the catalog marks that datum as validated against tide gauges
  (router-data#55). The flag follows catalog refreshes.
- Great Lakes water level on Low Water Datum (LWD) is served as S-104 with
  vertical datum 24 (local datum), and downloaded with its currents when
  water-level data is included (#60).

### Fixed

- `/stations?bbox=` and `/grid?bbox=` accept a viewport across 180° written as
  west > east (`175,-20,-175,-10`). `/grid` no longer loses part of the view for
  a GRIB file that covers all longitudes (#56).

## 0.8.0 — 2026-12-24

### Added

- Astronomical tide heights for S-104: `/s104`, `s104()` and `s104Levels()`
  now serve the tide from the height grids in UTCEF 1.2.0 files, for any
  date, and `/coverage` lists them. A forecast with the same datum goes first;
  for a forecast in MSL next to a LAT tide, ask for `verticalDatum=3`. A new
  `step` option sets the tide's time step, 30 minutes by default (#50, #51).
- Water-level sources now report `datumValidated: true` when their separation
  grid passed tide-gauge validation in the catalog (#48).
- UTCEF predictions now know the constituents EPS2, MKS2, N4, MTM and MSQM,
  which the FES tide atlases use (#49).

## 0.7.1 — 2026-12-20

### Added

- Water levels for other plugins and `/coverage` now give the model run time
  of each source (`issued`), read from the data (#42, #45).

### Fixed

- UTCEF predictions now use the correct M3, S1 and L2 terms (#46).

## 0.7.0 — 2026-12-19

### Added

- S-111 (currents) and S-104 (water level) chart files for other plugins,
  such as a chart provider (#23, #33, #37, #38). Needs Node 22.18 or newer.
- Water-level downloads: a switch in the Download Manager adds water level
  to the currents regions you already have (#24, #34).
- Water levels at given positions for other plugins (#39).
- Support for UTCEF 1.1.0 files (#29).

### Changed

- The Download Manager has clearer type names (Forecast, Astronomical,
  Stations). The filter buttons now also act as the map legend (#36).

### Fixed

- Downloads and deletes now show up in the chart and the API right away (#21).
- The catalog refreshes after a plugin upgrade (#25).
- Dialogs are easier to see in the dark and red themes (#31).

## 0.6.3 — 2026-12-03

### Added

- Dataset details show where each file is stored; click a path to copy it.

## 0.6.2 — 2026-11-21

### Added

- Download manager: "Installed" filter to show only installed datasets.

## 0.6.1 — 2026-11-21

### Changed

- REST API and chart overlay use the configured Max Station Distance (max 50 km).

## 0.6.0 — 2026-11-17

### Added

- In-process `currentsApi` for other plugins (e.g. signalk-routeiq): station
  lookups and timelines without an HTTP round-trip.

### Fixed

- Station endpoints answer 503 (not 404) while no station data is loaded.
- `limit`/`maxPoints`: `0` means the maximum, negative values are rejected.
- Deleting an already-removed unmanaged file no longer loops.
- Failed saves in the manager now show an error.

## 0.5.0 — 2026-11-08

### Added

- Auto-download: the Download Manager can run "Update All" on a schedule
  (Off, or every 1/6/12/24 h). The catalog is refreshed first, so updated
  files are picked up too. Individual installs can opt out.
- Smart Cleanup has select all / select none.

### Changed

- The chart overlay's land check is faster on large GRIB datasets.

### Fixed

- The chart no longer draws station arrows on land.
- The last GRIB field is held for 30 min past its time range instead of 3 h,
  so stale currents no longer linger after a forecast ends.
- Smart Cleanup deletes only the selection on screen and locks rows while
  deleting.
- Failed or offline auto-download sweeps retry after 30 minutes. Turning
  auto-download Off cancels a pending sweep, and save failures are shown.

## 0.4.0 — 2026-11-06

### Added

- Read-only manager view for read-only users and anonymous visitors
  (signalk-server ≥ 2.35, e.g. a public demo). Changes stay admin-only;
  paths, catalog URL and raw errors are hidden.
- Chart arrows now also come from UTCEF stations, so areas without GRIB
  data no longer look empty. Source priority decides when both cover a point.

### Changed

- Overlapping GRIB regions with different grids no longer shadow or blend
  into each other.
- Chart arrows stay put while panning and zooming.
- The chart overlay is much faster and lighter on memory with large datasets.

### Fixed

- Stations are no longer lost or duplicated across the ±180° meridian.
- The chart no longer shows stale sources after a data reload.
- The manager no longer misses downloads that finish while its live feed is
  closed.
- The first-run wizard no longer restarts a download already in progress.

## 0.3.3 — 2026-07-16

### Fixed

- Current arrows on the chart now appear as soon as you enable the layer,
  at any zoom level. Previously they only showed up once you'd zoomed in
  quite far, so it looked like a region had no data even when it was
  fully downloaded and up to date.
- In the rare case where your boat is far from any downloaded current
  data, the plugin now correctly shows "no data available" instead of
  occasionally borrowing a current reading from a station on the other
  side of the world.

## 0.3.2 — 2026-07-16

### Fixed

- BSH's `+24h`/`+48h` forecast-day files could get permanently stuck on an
  old cycle and never refresh, even when clicking "Update"/"Update all"
  repeatedly. They're published on a different schedule (12Z) than the
  nowcast file the catalog's shared freshness timestamp tracks (00Z), so
  the update check kept looking for a cycle that was never going to
  arrive. It now also checks the current cycle directly when that happens,
  so the update goes through as expected.
- A dataset row whose background update failed (as in the above case) gave
  no indication anything had gone wrong — it silently reverted to
  "Update", indistinguishable from the click having done nothing. Failed
  rows now show "Retry" with the actual error message.

## 0.3.1 — 2026-07-13

### Fixed

- Near You wizard now recommends only the single best not-yet-installed
  dataset per tier (**live forecast** vs **always-available backup**,
  split by `update_check.method`) instead of pre-selecting every catalog
  source whose polygon happens to cover the position — the
  always-matching global OpenCPN harmonic pack no longer gets
  auto-installed alongside a better regional dataset. A tier is skipped
  once anything in it is already installed for that position, so
  accepting one recommendation doesn't surface another on the next
  visit.
- The wizard's "Close" button was disabled in exactly the case where its
  label read "Close" (nothing left to install) — now only disabled while
  an install is actually in progress.
- Download-completion tracking no longer depends on a specific row's
  `DownloadButton` being mounted: a new global `GET /downloads/events`
  SSE stream keeps datasets/storage in sync regardless of view or active
  filters, fixing "Update"/"Update all" silently appearing to do
  nothing. `UpdateAllBanner` also no longer swallows a failed
  `startDownload` call silently.
- Template-file (forecast/nowcast) downloads now try progressively older
  cycles when the chosen one 404s/550s. Fixes BSH nowcast files, which
  are only ever published at the 00Z cycle — the catalog's shared
  `cycle_hours` metadata (same as the 00Z/12Z forecast files) previously
  led the plugin to request a 12Z nowcast that was never published,
  permanently failing to update.
- The auto-update sweep's in-flight check is now selector-aware
  (region/type/variant), so one BSH variant downloading no longer blocks
  its sibling variants from being checked in the same sweep.
- A template file's on-disk filename now includes `variant` explicitly,
  instead of relying on `forecast_hours` happening to differ between
  variants to avoid collisions.
- A successful re-download now removes the file(s) it superseded instead
  of leaving them behind as permanent orphans (skipped when the same
  cycle is re-requested and nothing actually changed).
- The update banner's itemized list now shows an estimated size for
  already-installed template datasets (from the prior download) instead
  of "size varies (forecast cycle)", via a new shared
  `estimatedSizeBytes()` helper shared with the wizard and browser list.

### Added

- GitHub Actions workflow to publish to npm (via OIDC trusted
  publishing) whenever a GitHub Release is published.

## 0.3.0 — 2026-07-11

### Added

- **10 new constituents** in the astronomical engine: M3, MK3, 2MK3, M8,
  2SM2, MSF, SA, S4, S6 and R2 — the engine now covers the full NOS
  standard set except M1/OO1 (whose nodal corrections need Schureman's
  full obliquity theory and contribute only ~1–3 cm/s). M3/M8 join
  M4/MN4/M6 in a generalized M2ⁿ overtide family; MK3/2MK3 use compound
  M2·K1 nodal factors; 2SM2/MSF are S2−M2 compounds.
  Together with the new **NOAA CO-OPS tidal current datasets** in
  [signalk-router-data](https://github.com/marcelrv/signalk-router-data)
  (2,544 US stations converted from NOAA's official harmonic
  constituents), predictions validate against NOAA's own published
  values to 1–6 cm/s RMSE — the shallow-water constituents cut the error
  at strong tidal passes (e.g. Burrows Pass, Puget Sound) from ~23 to
  ~6 cm/s.

### Changed

- Unknown-constituent warnings are aggregated to one per constituent
  name per UTCEF file instead of one per station (a whole-file property
  previously produced thousands of repeated warnings in the manager
  summary).

## 0.2.0 — 2026-07-07

### Added

- **GRIB2 support**: gridded current fields (u/v or direction/speed,
  oceanographic discipline) parsed by a built-in dependency-free decoder —
  regular lat/lon grids, simple and complex packing (incl. spatial
  differencing), bitmaps for land masking. Validated against eccodes on
  real NCEP and BSH data.
- **JPEG2000 (template 5.40) decoding**: a vendored pure-JavaScript
  JPEG2000 decoder (derived from Mozilla PDF.js) handles GRIB2 files
  compressed with JPEG2000 — used by BSH (German Federal Maritime
  Agency) current forecasts. Full 16-bit precision is preserved (the
  upstream decoder clamped to 8 bits for display; modified to output
  `Float64Array`).
- **UTCEF support**: a third current source alongside legacy harmonic
  stations and GRIB grids. Reads `*.utcef` / `*.utcef.gz` (gzip)
  datasets and implements the `harmonic_constituents_currents` method —
  full 2D (u/v) harmonic currents, so **every UTCEF current station gives
  a real set/drift direction** (legacy reference stations carry no axis).
- New **dependency-free astronomical engine**: derives constituent speeds,
  Greenwich equilibrium arguments and Schureman/Foreman nodal corrections
  that UTCEF harmonic methods require (UTCEF, unlike the legacy files,
  does not ship precomputed year tables).
- **Tidal Currents Manager webapp**: a full download-management UI
  integrated into the Signal K admin console. Phase 1 provides catalog
  browsing (grouped by provider and region), per-dataset download with
  real-time SSE progress bars, dataset expiry countdowns, update-all,
  and a "Near You" wizard that intersects the vessel position with
  catalog coverage polygons and offers a single-click install. Phase 2
  adds per-dataset auto-update, a priority stack for multi-source
  resolution, smart cleanup of datasets far from the vessel, and a
  red-mode-compatible dark theme.
- **BSH forecast support** with FTP downloads (`basic-ftp`):
  - North Sea, Baltic Sea, Inner German Bight, and Elbe river grids
  - Nowcast + forecast-day files at +24h/+48h/+72h horizons
  - A `variant` field disambiguates multiple forecast horizons under the
    same region and type (always backward-compatible — absent on older
    entries, no behaviour change)
  - `chooseCycle()` falls back to the current time when the catalog's
    `latest_cycle` is stale past `max_age_hours`, so the next day's BSH
    file can be discovered without waiting for a catalog refresh
- Bounding-box queries (`GET /stations?bbox=…`, `GET /grid?bbox=…`) for
  full-viewport current stations and GRIB grid samples — replace the
  old nearest-N truncation on every pan/zoom.
- Viewport density control: every bbox response is thinned by a
  geographical cell-ladder so choropleth rendering stays fast at any
  zoom level.
- `GET /timeline?latitude=&longitude=` endpoint: set/drift series at a
  position with per-sample source selection; windows extending past the
  GRIB forecast horizon degrade to station data per-sample instead of
  failing entirely.
- **Source selection**: `GET /vector` and `environment.current` publishing
  prefer GRIB forecasts when they cover the position/time and fall back
  to the nearest vector-capable station (configurable via _Prefer GRIB
  over stations_ or setting a full priority stack per dataset). Responses
  report the `source` used.
- Per-file parse caches: GRIB2 files are cached in decoded form so the
  grid endpoint stays fast even with multiple time queries against the
  same cycle.
- CI via the shared SignalK plugin-ci workflow (Linux x64/arm64, macOS,
  Windows × Node 22/24).

### Changed

- **Breaking**: the three independent _Harmonics/GRIB2/UTCEF Data
  Directory_ settings are replaced by a single **Data Directory** setting.
  All three file kinds are now found by searching that one directory
  recursively — the Manager's own `harmonic/`/`grib/`/`utcef/` subfolders
  (further split by region for GRIB2/UTCEF) are just its own tidiness
  convention, not a structure anything requires. A file dropped in by hand
  works in any layout, including a copied/symlinked external OpenCPN
  `tcdata` folder. Existing installs: reconfigure to the single directory
  and re-download (or move) any previously-installed data.
- GRIB2 downloads land under a per-region subfolder (e.g.
  `grib/north_sea/…`) instead of flat in the GRIB directory, so several
  installed regions can be browsed and managed apart.
- `GET /` dataset summary now reports all loaded sources (harmonics,
  GRIB coverage, and/or UTCEF stations).
- `GET /vector` response: new `source` field; `station` is `null` for
  GRIB-backed answers. `speedKn` is a magnitude for GRIB samples (no
  flood/ebb axis in gridded data).
- The REST API responds as long as _any_ source is loaded (previously
  required the harmonics files).
- Source-resolution order defaults to GRIB → UTCEF → legacy station
  (reversed to UTCEF → station → GRIB when _Prefer GRIB over stations_
  is off). Can be fully overridden per dataset via the priority stack UI.

## 0.1.0 — 2026-07-02

Initial release.

- Parser for OpenCPN/XTide legacy ASCII harmonic files
  (`HARMONIC` + `HARMONIC.IDX`), robust against real-world community
  bundles (ragged records, `x` placeholders, backtick minus signs,
  ISO-8859-1 accents).
- Harmonic prediction of tidal currents: signed flood/ebb speed at
  reference stations; offsets, multipliers and flood/ebb directions at
  subordinate stations (set/drift vectors).
- Publishes `environment.current` (v1 data model) from the nearest
  vector-capable station at the vessel position.
- REST API at `/signalk/v2/api/currents` (mirrored at
  `/plugins/signalk-tidal-currents`): station search, station timelines,
  point vector lookup; OpenAPI spec included.
- Auto-download of OpenCPN's `HARMONICS_NO_US` current-station data
  (weekly freshness check; never overwrites a user-provided
  `HARMONIC`/`HARMONIC.IDX` pair).
