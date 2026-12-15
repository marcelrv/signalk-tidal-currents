# S-111 / S-104 output: design notes

Internal working notes for serving IHO S-111 (surface currents) and S-104
(water level) from this plugin. The agreed architecture, as shared with Dirk, is in
[#19 (comment)](https://github.com/marcelrv/signalk-tidal-currents/issues/19#issuecomment-7704245464);
this file does not repeat it. It records **why** (rejected options and
measurements), **how we build our part**, and the loose ends.

Related issues:

| Issue                                                                             | Topic                                                     |
| --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| [tidal-currents#19](https://github.com/marcelrv/signalk-tidal-currents/issues/19) | proposal, agreed architecture, open questions to Dirk     |
| [router-data#27](https://github.com/marcelrv/signalk-router-data/issues/27)       | water level from all GRIB forecast sources                |
| [router-data#28](https://github.com/marcelrv/signalk-router-data/issues/28)       | reference-level grids (model mean, MSL to LAT) for S-104  |
| [router-data#29](https://github.com/marcelrv/signalk-router-data/issues/29)       | UTCEF 1.1.0: `chart_datum` list, optional `metadata.grid` |

Status (2026-12-15): architecture posted on #19, waiting for Dirk's answers
and the writer PR in `@dirkwa/s-100`. Nothing implemented yet.

## Decisions and rejected options

| Option                                                                         | Verdict                               | Why                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------ | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Publish S-111 per region from CI (router-data)                                 | rejected for UTCEF, deferred for GRIB | UTCEF regions become 60–160 MB S-111 (see measurements). For GRIB it would work, but it means a second code path and a second download of the same data. Only worth it later for users without Signal K. |
| Plugin writes S-111 files around the vessel into the charts folder             | replaced                              | Dirk generates maps for arbitrary areas; a fixed vessel box does not serve that. A vessel box is now just one request Dirk's side can make.                                                              |
| Plugin returns time series in a custom binary format, Dirk encodes S-100       | rejected                              | Third contract next to the JSON API and S-100 itself, carrying the same data as S-111. Avoiding an HDF5 dependency is not worth a new format.                                                            |
| **Plugin serves S-111/S-104 on request (`/s111`, `/s104`) + JSON `/coverage`** | **chosen**                            | The interchange is the IHO standard; values come from the same resolver as `/vector` and the overlay; Dirk owns areas, caching and display.                                                              |
| Fixed-station layout with one HDF5 group per station                           | rejected                              | 3× larger than one group per time step (182 vs 59 MB, NorKyst).                                                                                                                                          |
| Separate "S-100 only" plugin mode                                              | not needed                            | Downloads/refresh are shared; `Publish environment.current` already turns off deltas; the overlay only runs when opened.                                                                                 |
| Merge forecast and astronomical prediction into one feature instance           | rejected                              | S-111 marks `dataDynamicity` per instance. One instance per source in one file instead.                                                                                                                  |

## Measurements

Done with [`scripts/s111-size-sim/`](../scripts/s111-size-sim/README.md):
the plugin's own UTCEF predictor, 7 days at 30 min (337 steps), float32
speed + direction, gzip level 6 + shuffle. Layout and bulk data match
S-111; full metadata adds only a few KB.

Whole regions:

| UTCEF                       | zip size | stations                      | per-time-step layout | regular grid | prediction time |
| --------------------------- | -------- | ----------------------------- | -------------------- | ------------ | --------------- |
| `norkyst_norway_hd`         | 7.6 MB   | 32k, irregular                | 59 MB                | n/a          | 14 s            |
| `med_mediterranean`         | 9.2 MB   | 81k, 1/16° grid (42 % filled) | 73 MB                | 80 MB        | 19 s            |
| `pts_south_pacific_central` | 11.4 MB  | 97k, 1/4° grid (82 %)         | 82 MB                | 76 MB        | 24 s            |
| `ptc_philippines_indonesia` | 21 MB    | 174k, 1/16° grid (87 %)       | 160 MB               | 156 MB       | 41 s            |

Areas (what `/s111` will typically serve):

| Area                   | stations | steps | S-111                            | prediction time |
| ---------------------- | -------- | ----- | -------------------------------- | --------------- |
| Philippines 2°×2°, 7 d | 676      | 337   | 2.6 MB                           | 0.2 s           |
| Philippines 4°×4°, 7 d | 2,535    | 337   | 5.7 MB (grid), 4.7 MB (stations) | 0.6 s           |
| Philippines 4°×4°, 3 d | 2,535    | 145   | 2.4 MB                           | 0.3 s           |
| Norway 2°×2°, 7 d      | 2,905    | 337   | 6.3 MB                           | 1.2 s           |

Rules of thumb: about 8 bytes per value pair before compression, 1.5–3×
reduction with gzip; size scales linearly with area and steps. Times are
on the dev server; expect 5–10× slower on a Raspberry Pi. Without gzip
the file is about the raw size. Not yet measured: GRIB forecast
sources as S-111 (estimate 1.5–3× the GRIB file), and coarser rounding
before compression.

## Plugin implementation plan (our side)

Order: OpenAPI first, then `/coverage`, then `/s111` for GRIB, then UTCEF,
then `/s104`.

1. **OpenAPI** in `src/index.ts` (next to `/grid`, ~line 628): `/coverage`,
   `/s111`, later `/s104`, with parameters as in the #19 comment. This is
   the contract with Dirk; agree it before coding.
2. **`/coverage`** (JSON). Per source overlapping the bbox: dataset id and
   version, kind (GRIB forecast / UTCEF / legacy station), quantity
   (current, later water level), extent, native resolution (GRIB cell size;
   UTCEF `metadata.grid` from router-data#29 when present), time range and
   steps, `lastUpdated`, `etag`. Reuse `orderedLayers` /
   `createResolveCtx` from `src/resolve.ts` to list what takes part, so it
   reflects the user's priority settings.
3. **`/s111`** in a new `src/s100Api.ts`:
   - Parse with the existing `parseBbox` and `parseLimit` helpers in
     `src/api.ts`.
   - **Lattice:** default `res` = native resolution of the highest-priority
     source in the box. For each cell and time, sample through
     `createResolveCtx` + `resolveAt`, the same path as `/vector` and
     `gridPoints`, so values are identical to the overlay.
   - **Per-source instances:** use `claimAt` to see which source answers
     each cell; group cells per source into separate feature instances
     (cells answered by another source get the fill value). `source=<id>`
     restricts to one.
   - **GRIB:** bilinear in space, linear in time (existing). Default time
     steps = the GRIB's own steps.
   - **UTCEF:** with `metadata.grid`, sample on that lattice; without it,
     nearest station within its representative area, otherwise fill.
     `layout=stations` writes the stations as they are (per-time-step
     groups).
   - **Budget:** cells × steps ≤ 5 M values (about 40 MB raw, ~15 MB
     written) as a starting point, tune after Dirk's answer and a Pi test.
     Above it: `413` with a suggested `res` / window in the JSON body.
   - **ETag:** hash of the contributing dataset ids + versions/mtimes +
     priority order + normalised query. `If-None-Match` → `304`.
   - **Writer:** `@dirkwa/s-100`, imported dynamically on the first
     request. Optional dependency if possible; if it is missing, return
     `501` with a clear message.
   - Run prediction off the request path if it blocks the event loop too
     long on a Pi (chunk per time step with `setImmediate`, or a worker).
4. **Change event:** on GRIB refresh, dataset install/remove and priority
   change, emit `{ etag, bbox }`. SSE like `/downloads/events` or a Signal K
   notification, depending on Dirk's answer.
5. **`/s104`** after router-data#27 and #28: read the scalar water-level
   GRIB (discipline 10 / category 3 / parameter 1; `src/grib2.ts` and
   `src/gribcurrents.ts` currently expect u/v pairs), write with the
   vertical datum from the source metadata. Refuse (or mark clearly) when
   the source is not referenced to a chart datum.

### Tests

- `/s111` values equal `/vector` at sampled cells (GRIB, UTCEF, merged).
- One instance per source, correct `dataDynamicity`, fill value where
  another source answers.
- `413` above the budget with a suggestion; `304` on matching ETag; ETag
  changes after a dataset update or priority change.
- Round trip through Dirk's reader (and GDAL/s100py in CI if cheap).
- Writer not installed → `501`, the rest of the plugin unaffected.

## Open points

- Dirk's answers on #19: one or several areas per request, size budget,
  change notification type, S-100 edition his reader targets.
- NorKyst water-level variable (`zeta` expected) not verified; met.no was
  unreachable from the dev server (router-data#27).
- The height stations in `netherlands`, `north_sea` and `english_channel`
  have no `chart_datum`, so they default to LAT; verify (router-data#29).
- S-104 from UTCEF height stations needs height prediction in the plugin:
  `harmonic_constituents_heights` is parsed but not published today
  (`src/utcef.ts`). Lowest priority.
- Model water level is relative to the model mean, not LAT. No production
  S-104 for a region before router-data#28 is done and checked against
  tide gauges.
