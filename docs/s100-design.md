# S-111 / S-104 output: design notes

Internal working notes for serving IHO S-111 (surface currents) and S-104
(water level) from this plugin. The agreed architecture, as shared with Dirk, is in
[#19 (comment)](https://github.com/marcelrv/signalk-tidal-currents/issues/19#issuecomment-7704245464);
this file does not repeat it. It records **why** (rejected options and
measurements), **how we build our part**, and the loose ends.

Related issues:

| Issue                                                                             | Topic                                                     |
| --------------------------------------------------------------------------------- | --------------------------------------------------------- |
| [tidal-currents#19](https://github.com/marcelrv/signalk-tidal-currents/issues/19) | proposal, agreed architecture, Dirk's answers             |
| [router-data#27](https://github.com/marcelrv/signalk-router-data/issues/27)       | water level from all GRIB forecast sources                |
| [router-data#28](https://github.com/marcelrv/signalk-router-data/issues/28)       | reference-level grids (model mean, MSL to LAT) for S-104  |
| [router-data#29](https://github.com/marcelrv/signalk-router-data/issues/29)       | UTCEF 1.1.0: `chart_datum` list, optional `metadata.grid` |

Status (2026-12-16): architecture posted on #19; `@dirkwa/s-100` 1.4.0
released with the S-111/S-104 writer, 1.4.1 with ISO 19115 bounds for files
crossing ±180°. A review of this plan against the
code and that release changed the plan below (in-process interface, one
coding format per file, native grids, child process, antimeridian, no cost for
users who do not use S-100). Status: all merged. The groundwork (sampler,
types, writer) in #21; `/coverage` and the `tidalCurrentsS100` handle in #23;
`GET /s111` and the in-process `s111()` (subproject 6) in #33, with the
measurements in [s100-bench.md](s100-bench.md); change events in #37; `/s104`
and `s104()` in #38; `s104Levels()` in #39; the S-100 file names in #40.

## Decisions and rejected options

| Option                                                                         | Verdict                               | Why                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Publish S-111 per region from CI (router-data)                                 | rejected for UTCEF, deferred for GRIB | UTCEF regions become 60–160 MB S-111 (see measurements). For GRIB it would work, but it means a second code path and a second download of the same data. Only worth it later for users without Signal K.        |
| Plugin writes S-111 files around the vessel into the charts folder             | replaced                              | Dirk generates maps for arbitrary areas; a fixed vessel box does not serve that. A vessel box is now just one request Dirk's side can make.                                                                     |
| Plugin returns time series in a custom binary format, Dirk encodes S-100       | rejected                              | Third contract next to the JSON API and S-100 itself, carrying the same data as S-111. Avoiding an HDF5 dependency is not worth a new format.                                                                   |
| **Plugin serves S-111/S-104 on request (`/s111`, `/s104`) + JSON `/coverage`** | **chosen**                            | The interchange is the IHO standard; values come from the same resolver as `/vector` and the overlay; Dirk owns areas, caching and display.                                                                     |
| Fixed-station layout with one HDF5 group per station                           | rejected                              | 3× larger than one group per time step (182 vs 59 MB, NorKyst).                                                                                                                                                 |
| Separate "S-100 only" plugin mode                                              | not needed                            | Downloads/refresh are shared; `Publish environment.current` already turns off deltas; the overlay only runs when opened.                                                                                        |
| Merge forecast and astronomical prediction into one feature instance           | rejected                              | S-111 marks `dataDynamicity` per instance. One instance per source in one file instead.                                                                                                                         |
| HTTP/SSE as the only link to the charts provider                               | replaced                              | Both plugins run in one server process. Over HTTP the caller needs the server's port, TLS setup and a token when security is on. The in-process handle (`tidalCurrentsS100`) avoids that and the loopback copy. |
| Resample every source onto one bbox lattice                                    | rejected                              | Double interpolation for GRIB, shifted coastline masks, and a fine nest inside a coarse grid blows up the node count. Each gridded source keeps its own native nodes.                                           |
| Grid and station instances in one S-111 file                                   | impossible                            | `dataCodingFormat` is a container attribute; `@dirkwa/s-100` throws `series of one file must all be on grids or all at stations`.                                                                               |
| Yield with `setImmediate` inside the writer                                    | impossible                            | The writer's `values(time)` callback is synchronous and h5wasm deflate runs on the calling thread. Sampling yields on the main thread; encoding runs in a child process.                                        |

## Measurements

Done with [`scripts/s111-size-sim/`](../scripts/s111-size-sim/README.md):
the plugin's own UTCEF predictor, 7 days at 30 min (337 steps), float32
speed + direction, gzip level 6 + shuffle. **The real writer has no shuffle** (h5wasm
applies deflate only), so these sizes are optimistic for unrounded
float32; the writer's `precision` rounding has to make up the difference.
Re-measure with `@dirkwa/s-100` before fixing the budget. Layout and bulk data match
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

## Constraints from the standard and the writer

Checked against `@dirkwa/s-100` 1.4.0 and 1.4.1 (`time-series-write.js`, `s111.js`,
`s104.js`); they decide the shape of every response.

- **One data coding format per file.** A file holds grid instances
  (format 2) or station instances (format 1), never both. A merged answer
  over a GRIB grid and irregular UTCEF stations is therefore two files.
- **Each instance has its own grid and its own `times`.** Sources do not
  need a shared lattice or shared time steps.
- **One `verticalDatum` per file** (root attribute, S-111 depth and S-104
  water level alike). Two water-level sources on different datums cannot
  share an S-104 file.
- **S-104 has no fixed-station form** in the writer (and S-104 2.0 is
  grid-only). Water level from scattered height stations cannot become
  S-104 without interpolating across coastlines, which we will not do.
- **The values callback is synchronous**, called once per time in order,
  and deflate runs on the calling thread.
- **Deflate without shuffle**; `precision` rounds floats before
  compression (`period` wraps directions at 360).
- **Root bounds are min/max over all instances, except across ±180°.**
  1.4.0 stated -180..180 for an answer split at ±180°. 1.4.1 writes ISO 19115
  bounds for such a file: `westBoundLongitude > eastBoundLongitude` within
  -180..180, in the root and per instance (see the antimeridian rule below).
- **Dependencies:** Node >= 22.18 (the plugin declares >= 18); h5wasm
  (~15 MB WASM), wasmoon and xslt-processor, the last two for portrayal,
  which we do not use. `ol` is an optional peer and is not installed.

## No cost for users who do not use S-100

S-100 output serves one consumer today. A user who never calls these
endpoints must see no change in CPU, memory or startup. Rules:

1. **Nothing heavy loads at start.** `src/s100Api.ts` (routes, parameter
   checks, `/coverage`) is plain TypeScript. The writer, h5wasm and the
   writer child process are loaded on the first `/s111` or `/s104` request only.
2. **The child is lazy and leaves, and no data passes through the plugin's
   memory.** A child process (not a worker thread: a thread's heap stayed in
   the plugin process, 40-45 MB) is started on the first request and killed
   after 60 s idle, so its WASM heap and code go back to the OS. IPC, pipes
   and streams of megabytes leave freed memory behind in the sender (glibc
   keeps the high-water mark), so the job's arrays go to a temp file straight
   from the sampler's buffers, the child writes the result to another, and the
   response is read from that file through one reused 64 KB buffer. The plugin
   never changes V8 flags or forces a GC. The price is disk traffic: about
   input + output bytes per job in the temp directory (RAM on a tmpfs,
   storage writes on a Pi's SD card). What is left in the plugin process after
   a request, measured: see "Writer" in `s100-bench.md`.
3. **The resolver hot path does not change.** `resolveAt` / `claimAt`
   keep their signatures and cost. The only change in `resolve.ts` is a
   `datasetId` string on each `Layer`, set when the layer list is built
   (once per stack snapshot), never read on the probe path.
4. **No new long-lived caches.** S-100 requests keep their working data
   (claims per cell, the sampled arrays) for the duration of the request
   only. The plugin keeps no result cache: the charts provider owns
   caching, and ETags make re-requests cheap. The long-lived caches in
   `resolve.ts` (layer lists, GRIB subsets, `ownWin`) are shared, not
   duplicated.
5. **No new work on the event loop for non-users.** No timers, no
   watchers. The change event reuses the existing `onDataChanged` hook
   (download done, dataset deleted, priority or stack change) and does
   nothing while there is no subscriber.
6. **Requests cannot starve the plugin for users who do use it.** Sampling
   yields to the event loop between time steps (and within a step when it
   takes over ~20 ms), so deltas and `/vector` keep flowing while a map is
   built. One generation at a time; a small queue (4) beyond that, then
   `503` with `Retry-After`.
7. **Node floor stays at 18.** Below 22.18 the S-100 routes answer `501`;
   everything else works as before.
8. **Verified by measurement, not by argument.** Gate before merging:
   `test/bench.ts` for `/vector`, `/timeline` and `/grid` before and after
   (within noise), and plugin RSS after start with and without the S-100
   code, on the dev server and a Pi.

## Plugin implementation plan (our side)

Order: OpenAPI and the in-process contract first, then `/coverage`, then
`/s111` for GRIB, then UTCEF, then `/s104`.

1. **Contract.** OpenAPI in `src/index.ts` (next to `/grid`, ~line 639)
   for `/coverage`, `/s111`, later `/s104`, and the same operations on
   a separate in-process PropertyValue `tidalCurrentsS100`
   (`src/currentsS100Api.ts`, `{ apiVersion, coverage, s111, s104, onChange }`,
   agreed with Dirk on #19; `currentsApi` stays as it was): `coverage`,
   `s111`, `s104` (returning the bytes plus `etag`, `source`, `dataCodingFormat`
   and a distinct `fileName`) and `onChange(listener) → unsubscribe`. Both call one handler, as
   `findStations` / `getTimeline` do today, so HTTP and in-process answers
   are identical by construction. Additive to contract version 1, no bump.
   The HTTP routes are for external tools and tests. They go on the
   `/plugins/signalk-tidal-currents` router behind `router.access('readonly')`;
   the `/signalk/v2/api/currents` mount uses `app.get` directly and has no
   such gate, so the S-100 routes are not added there. Agree this with
   Dirk before coding.
2. **Dataset identity.** Add `datasetId` to `Layer`: the stack entry's id
   (installs and `orphan:…` pseudo-datasets). A type-rank fallback layer
   (`stack: false`) has none; its answers are mapped back to a dataset by
   the answering file (`slot.file` for GRIB, `station.file` for UTCEF).
   `/coverage`, `source=<id>`, instance grouping and the ETag all use this
   id.
3. **`/coverage`** (JSON). Per dataset that overlaps the bbox, in the
   user's priority order: dataset id and version, kind (GRIB forecast /
   UTCEF / legacy station), quantity (current, later water level),
   `dataCodingFormat` it would be served in (2 grid, 1 stations), extent,
   native resolution (GRIB cell size; UTCEF `metadata.grid` from
   router-data#29 when present), time range and steps, vertical datum
   (water level), `lastUpdated`, `issued` (water level: the model run, #42),
   `etag`. Built from `orderedLayers` /
   `createResolveCtx(…, {bbox})`, so it reflects the priority settings and
   reads only metadata (no sampling).
4. **`/s111`** (implemented: `src/s100S111Route.ts`, `s100S111.ts`, `s100Queue.ts`,
   `s100Pool.ts`, `s100Source.ts`; the notes below are the plan, the deviations are
   listed under "Implemented as" at the end of this step). Parameters: `bbox`, `start`, `end`,
   `step`, `source=merged|<id>`, `layout=grid|stations`, optional `res`.
   - **File split.** `layout=grid` (default) holds the gridded sources:
     GRIB, and UTCEF datasets with `metadata.grid`. `layout=stations`
     holds the station sources: UTCEF without a grid, and legacy current
     stations that have an axis. `/coverage` tells the caller which of the
     two it needs; a merged view is two requests.
   - **Native grids.** Each gridded source becomes one instance on its own
     nodes, cut to the bbox (GRIB: the series' grid window; UTCEF: its
     `metadata.grid`), at its own time steps. No resampling, no double
     interpolation. `res` (opt-in) thins by a whole node stride, like
     `/grid`'s `baseStride`; it never resamples.
   - **Ownership per (node, time).** A node's value in instance _k_ is
     written where `claimAt` says source _k_ answers there at that time,
     else FILL. Ownership changes in time: a 72 h GRIB inside a 7-day
     request hands over to UTCEF after `last + GRIB_TIME_SLACK_MS`, and a
     partially defined coastline cell can change owner per slot. Use the
     `rangeKey` / `TimeDependence` machinery: compute claims once per
     range key for the whole node set, and re-claim only the nodes flagged
     time-dependent, per step. Times where an instance owns no node are
     still written (all FILL) so every instance has a complete,
     increasing time axis. Settled with Dirk (#19): his reader handles
     instances whose time steps differ (GRIB 1 h, UTCEF 30 min) and an
     instance that is FILL at a step where another has data.
   - **No arrows on land.** A node is written only where the instance's own
     source has a value (GRIB: the cell mask, `gribSeriesDefinedAt`; UTCEF
     grid: a defined cell). The resolver's fall-through to the nearest
     station within `stationReachKm` is not used to fill land nodes, the
     same rule as `/grid` (`gridIsSea`). This replaces the earlier "same
     path as `/vector`" wording.
   - **Stations.** `layout=stations` writes each station at its own
     position with the values predicted there, one instance per dataset;
     a station that a higher-ranked source owns at its position at time
     _t_ gets FILL at _t_ (`ownWinFor` + `claimAt` for the time-dependent
     ones, as `/grid` does). No `representative_area` sampling, so
     datasets without polygons and legacy stations work alike.
   - **Prediction cost.** Never call `resolveAt` per value. For UTCEF,
     each unique station is predicted once per time step (time-outer loop,
     so `astro.ts`'s per-time memo hits), and nodes copy their owner's
     value. GRIB nodes are read from their slots (they are the source's
     own nodes) and interpolated in time only. Target: the budget below in
     under 5 s on a Pi 4.
   - **Budget.** Nodes × steps ≤ 4 M values per file (about 32 MB raw
     float32 pairs, transient). The number is Dirk's answer on #19: his largest
     request is about 3.5° × 3.5° for 96 h at the source's own steps, about 4
     million cells × steps, and `413` above it. Re-tune after measuring
     with the real writer (no shuffle) and on a Pi. Above it: `413` with a
     suggested `res` stride or window in the JSON body.
   - **Pipeline.** Main thread: sample per time step through the resolver,
     yielding between steps; each step becomes a `Float32Array` pair that
     is COPIED to the child through a temp file: written straight from the
     step views into `in.bin` of a private temp directory, announced by a
     small IPC message (the caller's arrays stay intact). Child: reads it,
     assembles the step arrays, runs `writeS111` with
     `precision: { speed: 0.01, direction: 1 }` and writes the file to
     `out.bin`; the parent streams it from there in chunks of at most 64 KB
     through one reused buffer, so the HTTP response is the only holder of the
     bytes. Files are deleted when the stream ends, is destroyed or aborted,
     or the job fails. The resolver's data never crosses into
     the child. Peak memory per request: raw values here, raw values + file in
     the child.
   - **Concurrency.** One generation at a time, queue of 4, then `503` +
     `Retry-After`. Requests with the same ETag while one is in flight
     share its result.
   - **ETag** (weak in the code, see "Implemented as"). Hash of: contributing dataset ids + versions/mtimes, the
     priority order and stack, `stationReachKm`, and the normalised query.
     A missing `start` rounds down to the whole UTC hour and a missing
     `end` follows from it, so repeated requests in the same hour get the
     same ETag. `If-None-Match` → `304`. Data changes go through
     `onDataChanged`, which drops the rank memo (`invalidateRank`) before
     anything else, so an ETag computed after a change event sees the new
     stack (fixed in `ae7ca0e`: the rank memo used to stay stale up to 5 s
     after a download).
   - **Writer missing or Node < 22.18** → `501` with a clear message; the
     rest of the plugin is unaffected. `@dirkwa/s-100` goes in
     `optionalDependencies`. Check h5wasm on armv7 (Cerbo GX); if it
     does not run there, `501` on that platform.
   - **Implemented as (subproject 6).** Where the plan above and the code differ,
     the code is the contract (docs/s100-openapi.json):
     - **ETag is WEAK** (`W/"s111-<hex>"`). HDF5 stamps every object header with a
       1-second time, so two generations of identical data are not byte-identical
       (a todo test pins it). A strong ETag would be wrong; a weak one is exactly
       "same data, bytes may differ" (RFC 9110), and nobody needs `Range` on these
       files. `If-None-Match` is compared weakly (lists, `*`, optional `W/`). It
       hashes the data AS LOADED (per-file load signatures, not the live disk), so
       it never claims a change the loader has not seen yet, plus manifest
       versions, priority, station reach, plugin and writer versions and the
       normalised query.
     - **`404`** for a valid request with no values in the box and window (land
       only, or the selected source has no data there); nothing is generated.
     - **`413` `bound`.** `suggestion` (res / end / step) is only offered after a
       probe run found a value with it. Where the smallest fitting value would hold
       no value, or could not be verified as a usable retry, it is in `bound`
       instead (same keys): "fits the budget, but the retry was not verified"
       (applying it may answer 404, 400 or 413, as the OpenAPI says). This replaces the old limitation that the suggested
       shorter `end` could be empty.
     - **File name** `111TCSK_<GRID|STATIONS>_<depth>_<SOURCE>_<HASH8>.h5`, S-100
       dataset naming (S-100 Part 17-4.3: product number, producer code `TCSK`,
       then upper case `A-Z 0-9 _`, which S-100 exchange set readers expect). Depth is `SURFACE`, `DAUTO` or `D<metres>` with `P` for the point.
       Distinct per layout, depth, source, box, res / step and an EXPLICIT window.
       A defaulted `start` / `end` is left out of the hash, so a client polling
       without a window gets the same name from hour to hour and the provider
       replaces the dataset instead of accumulating files. A 304 and a 200 carry
       the same name (it is computed from the request and the candidate depths
       before sampling).
     - **HEAD** runs every check up to the ETag / 304 step and answers the headers
       of the 200 without generating anything (so no `Content-Length`).
     - **Queue and abort.** One generation at a time, 4 waiting, same ETag (or an
       alias, when the data reloaded while waiting) shares one run. A client that
       leaves only leaves its own slot; the last one aborts the generation, and
       a job that does not settle within a 30 s grace after the abort frees the
       slot anyway. `503` carries `Retry-After` and `retryAfterSec`.
     - **Answer buffer pool** (`s100Pool.ts`). One reused `Float32Array` slab of a
       FIXED size just above 32 MiB, allocated lazily and dropped after 60 s idle.
       Why that size: on 64-bit glibc, freeing an mmapped chunk smaller than the
       32 MiB maximum raises the dynamic mmap threshold, and later allocations of
       that size then come from the heap and stay in RSS (the ratchet). An
       allocation above 32 MiB is always mmapped and returned to the OS; the lazy
       slab only faults the pages `fill(NaN)` touches. Effect is 64-bit glibc
       specific (32-bit glibc, musl and macOS have no ratchet); measured numbers
       in s100-bench.md.
5. **Antimeridian.** The S-100 routes accept `west > east` as a box that
   crosses ±180° (a new `parseBboxWrap`; `/grid` and `/stations` keep
   `parseBbox` and are not changed here). Inside, the box is two boxes,
   `[west, 180]` and `[-180, east]`, for layer pruning and the cell index
   (whose keys already wrap). Output keeps longitudes in -180..180: a GRIB
   grid stored 0–360 that crosses 180 becomes two instances, one each
   side; stations are normalised. The file's bounds follow ISO 19115
   (settled with Dirk on #19): `west > east` within -180..180 for a file
   crossing ±180°, which `@dirkwa/s-100` 1.4.1 writes, root bounds included
   (1.4.0 wrote -180..180 there, hence the ^1.4.1 requirement).
   `/coverage` reports crossing extents the same way (`west > east`).
6. **Change event.** `onChange` on the in-process handle (and SSE at
   `/s100/events` for external tools), fired from `onDataChanged` and the
   priority/stack setters with `{ etag, bbox }` per affected dataset,
   computed only when a listener is registered.
   - **Implemented as (subproject 7).** `onChange(listener) -> unsubscribe` on the handle and
     `GET /plugins/signalk-tidal-currents/s100/events` (SSE, plugin router only, same viewer cap as
     `/downloads/events`) deliver one JSON event `{ seq, instance, at, reasons, changes[] }`. `changes` are a DIFF of a
     box-independent snapshot (key `quantity|id|depth` -> etag, rank, extent; `coverageSnapshot` in
     `src/s100Coverage.ts`, no node counting, etags equal `/coverage`): `added`, `updated` (etag changed, bbox old
     union new), `removed` (old bbox), `reranked` (same etag, order moved: a priority change leaves every etag alone).
     Triggers: download, delete, priority/stack, and a loader reload (`onReload` of the GRIB/UTCEF sources, for
     hand-dropped files), coalesced (500 ms after the last trigger, 2 s max wait); an empty diff emits nothing. The registry and `notify` are in
     `src/changeEvents.ts` (core: with no listener one size check, no timer, no import); the diff code
     `src/s100Events.ts` loads on the first run. Listeners survive stop/start; each start changes `instance`, resets
     `seq` and emits a `restart` event listing everything as `added`. No replay: after an SSE reconnect, a new `instance` or a `seq` gap, the consumer re-reads `/coverage` and revalidates every cached file with `If-None-Match` and its stored file ETag, using the original request (a `200` replaces it, a `404` drops it): a priority or stack reorder changes merged files without changing any source `etag`. The `restart` event may have `changes: []` (the one empty event: it tells the consumer the new `instance`). `rank` is the position in the full box-independent listing (not `/coverage`'s in-box rank), and moving an entry can mark every entry whose relative place moved as `reranked`. Because the snapshot counts no nodes, an entry with no valued node can appear as an extra `added` that `/coverage` never lists (harmless). Consumer flow: subscribe, wait for `ready` (SSE) or `onReady` (in process), THEN read `/coverage`; on each event, (a) re-read `/coverage` for every query box you hold that intersects a change `bbox` (this catches `added` datasets that intersect no cached file, and changes that landed during the first read), and (b) revalidate (If-None-Match) your cached files whose box intersects a change `bbox` (keep one request per box or file in flight, and repeat it if another event for that box arrives meanwhile). Reading before the baseline is held can miss a change that lands in between. `onChange(listener, { onReady })` reports `{ instance, seq }` when the baseline is held. While the baseline keeps failing an SSE client gets only `:connected` and heartbeats (no `ready`) until it succeeds. A trigger that lands before the first baseline is held is reported as everything `added`, and the SSE `ready` frame is sent only once the baseline is held. Each run first brings the loaders up to date with the disk (current ETags come from live file stats; water-level ETags hash the load signatures of the data as loaded, and the run refreshes the water-level holder first, so both describe what is served). A hand change in `waterlevel/` is noticed only when such a run or an S-100 request checks the folder (no timer). Water-level sources are entries too (`waterLevel|id|null`, etag and extent as `/coverage`, ranked after the currents): the snapshot asks the water-level holder only when a listener exists, a failing load is logged and leaves them out, and the holder's `onReload` (a changed `waterlevel/` folder, not `invalidate()`) is a `reload` trigger.
7. **`/s104`** after router-data#27 and #28. Grid only.
   - Read the scalar water-level GRIB (discipline 10 / category 3 /
     parameter 1). `src/grib2.ts` decodes it; `src/gribcurrents.ts` pairs
     u/v only, so water level gets its own small loader, and
     `loadGribDir` skips files that hold only category 3 fields instead
     of warning "no ocean-current fields" for each.
   - **Datum from the data, not the catalog (8b).** Each water-level FILE
     has its own datum: the manifest install that lists it
     (`verticalDatum` / `datumMethod`, recorded when the install is
     written), else the `_wl_<tag>` of its file name (router-data rule R1;
     downloads put the tag in the name, so a file works offline and
     without the manifest). Neither, an unknown tag, or the two
     disagreeing = unknown: the source is listed in `/coverage` with its
     reason and refused by `/s104`, never defaulted. Installs made before
     8b carry neither (no tag in the name, no datum in the manifest) and
     are not backfilled from the catalog: they resolve as unknown until the
     auto-update re-downloads them.
   - **Separation grids.** A file the datum rule does not accept
     directly (`model_native`) is served through a grid of
     `waterlevel/datum/` when one exists with `from_datum` = the file's
     datum, the same region (when both are known) and the IDENTICAL grid
     (first point, increments, Ni, Nj): `level_to = level_from + separation`,
     NaN on either side stays NaN. A grid of another geometry is refused,
     never applied, and the reason is reported. A grid's metadata comes from
     its manifest install (`regionId`, `fromDatum`, `toDatum`,
     `datumMethod`), else its name (`<region>_sep_<from>_<to>_<hash>.grb2`,
     which has no method: a grid with no recorded method is still applied,
     method reported as null; `raw` or an unknown method makes it unusable). Published
     `model_native` grids already include the model mean dynamic topography
     step, so model_native + grid gives `lat`. Several usable grids for one
     target datum: the one in the install's `datumDeps`, else the
     lexically last name; chart datum is preferred over MSL. Each grid is
     parsed once per load and shared by every file that uses it. Nothing
     under `waterlevel/datum/` is ever read as water level (the grids decode
     as water-level fields).
   - **One rule.** `resolveServedDatum` (`waterLevelDatum.ts`) decides
     eligibility and the served datum for the download planner, the
     loader and `/coverage`. Series are keyed by grid geometry AND served
     datum, never mixing datums; `waterLevelGroups` hands 8c the eligible
     series, one group per served datum (by name: code 24 is generic).
   - **Lazy store.** `waterLevelStore.ts` (loaded by `waterLevelHolder.ts`
     on the first S-100 request that asks for water level, only when
     `<dataDir>/waterlevel` or a UTCEF height grid exists; not gated on `includeWaterLevel`),
     invalidated by `onDataChanged`. Levels are held as `Float32Array`
     (S-104 precision is 0.01 m), converted once at load.
   - **`/coverage`.** Keeps `datum` / `datumMethod` (the file's own) and adds
     `servedDatum`, `via` (toDatum and grid file), and `datumValidated`:
     true when the catalog marks the served datum as tide-gauge validated,
     through the separation grid's `datum_validated` (router-data#56; only
     when the installed grid's sha256 matches the catalog's) or,
     for a file served on its own chart datum, the file's (router-data#55).
     `s100VerticalDatum`, `s104Eligible` and the S-104 `files[]` groups
     follow the SERVED datum. `nodesInBox` counts the box's nodes with a value
     (first slot that has one; any slot for a not-eligible series, which
     keeps a mask instead of its values). Source ids: the manifest install
     id, `wl:<file>` for hand-dropped files (`wl` is reserved in catalog ids).
     A failing water-level load is logged and left out of `/coverage`; a
     kept result is re-checked against the folder at most every 60 s.
   - One file per datum: `source=merged` groups the instances by datum
     and answers with the highest-priority group that has a value in the box
     and window; `/coverage` lists the others (see "`/s104` as implemented
     (8c)").
   - Model water level relative to model mean is refused until the
     reference-level grids of router-data#28 convert it.
   - Same pipeline, child process, budget and ETag rules as `/s111`,
     `precision` 0.01 m.

### `/s104` as implemented (8c)

One core (`runS104`) behind `GET`/`HEAD /s104` (plugin router only) and the
in-process `tidalCurrentsS100.s104()`, mirroring `/s111` (same outcome kinds,
so both answer identically by construction); apiVersion stays 1.

- **Parameters.** `bbox`, `start`, `end` (as `/s111`, the window defaults to
  the current UTC hour + 96 h), `res` (node stride, never resamples), `source`
  (`merged`, or a water-level source id exactly as `/coverage` lists it),
  `layout` (`grid` only), and the new optional **`verticalDatum`** (S-100
  code, as `/coverage` `files[].verticalDatum`) to get a file for a datum
  group that is not the top one. `step` sets the time step of astronomical
  sources (a 400 with a forecast as explicit `source`); `depth` is a 400 (it
  belongs to `/s111`); repeated parameters are a 400.
- **Datum group, derived order.** `rankGroups` orders the groups by the served
  datum in `WATER_LEVEL_CONVERSION_PREFERENCE` order (lat, bscd2000, mllw, lwd, msl; other
  datums after, then by code); inside a group forecasts before
  astronomical sources, then direct before converted, finest grid, id. Nothing is stored or configured: a fine MSL grid can no longer
  outrank a LAT chart-datum grid, and `/coverage` sources and `files[]` follow
  the same order.
- **Which group answers.** ONE function (`s104Contributing`) serves the
  304 / HEAD shortcut, the file name and the job: merged takes the first group
  with at least one value in the box AND the window (the planned nodes of the
  slots inside it plus both bracketing ones, the `/s111` window rule), so 304
  and 200 always agree on group and name. With `verticalDatum` that group alone
  (no value: 404). Datums are never mixed in a file.
- **Status codes.** 400: bad or repeated parameters; an unknown source id; the
  id of a current source ("use /s111"); a known source that is not eligible,
  with exactly the `notEligibleReason` `/coverage` shows; an explicit source
  with a `verticalDatum` different from the code it is served as. 404: a valid
  request with no value in the box and window (the message points to
  `/coverage` when water level without a served datum is present in the box).
  503 `no water-level data loaded` when none is loaded, independent of the
  current data; a failing load is a fixed 500 `s104 unavailable`, the cause
  logged. 413 carries `suggestion` / `bound` for `res` and `end` only.
- **Values and ownership.** Straight from the series' slot arrays (already in
  the served datum), never interpolated, NaN is FILL. One instance per
  (series, column run) on the series' own nodes. Inside a merged group only
  CONTRIBUTING series shadow: a series contributes when it has a valued own
  node in the box and window (the predicate that picks the group, same `res`
  stride and window slots). Among them the first series with a value at
  (node, time) owns it ("has a value" = in range with the loader's clamp slack
  and a non-null `waterLevelSeriesSample`); lower series are FILL there. A
  higher series that does not contribute (no node in a small harbour box, or
  all NaN there) never blanks a lower one, so the first contributor is never
  shadowed and a chosen group yields values unless the request is over budget, which answers 413 (no ownership-dependent
  404 after the pre-check; 304 / HEAD agree with 200). Over budget the
  predicate answers true, but that request is a 413 anyway; a retried `res`
  suggestion is a new request with its own contributors. Computed once per range key from a lazy
  per-series cell mask (module `WeakMap`, freed with the data); only nodes in
  partially defined cells are re-sampled per step. An explicit source skips it.
- **Astronomical sources.** A UTCEF 1.2.0 height grid is a series with
  `dataDynamicity` 2 and no run (`harmonicLevel.ts`). It has no slots of its
  own: each request gets slots on whole multiples of `step` (default PT30M)
  since 1970-01-01T00:00Z, so the window rule above applies unchanged. The
  order inside a group makes the handover: where a forecast of the same datum
  has a value at a node and time it owns it, elsewhere the tide is served.
  Over the tide a forecast counts at its own times and between two that are
  at most 6 h apart, without the clamp slack: elsewhere it writes nothing.
  Each forecast is judged on its own: where a second forecast is itself
  shadowed inside a long gap of a first one, neither gives way to the tide.
  Hidden tide steps still count in the budget, as between forecasts.
  Heights are predicted per node when read; none is stored or interpolated.
  Its nodes are the same at all times, so a grid without a node in the box
  never contributes and never causes a 413. `/coverage` lists it without
  start and end; its ETag follows the UTCEF file, not the request.
- **ETag and file name.** Weak `W/"s104-<hex>"` over the schema, plugin and
  writer versions, precision, budget, the chosen group, the order of the groups
  and of its series, the normalised request, the ids of the contributing series
  and the `/coverage` ETag of every examined series (`waterLevelSourceEtag`,
  one function for both): the chosen group plus the groups ranked before it,
  because a changed file can turn a non-contributor into a contributor. It is
  built from `WaterLevelData.fileSigs` (size:mtime of every water-level file and
  separation grid as read at load), never the live disk. File name
  `104TCSK_GRID_<DATUM>_<SOURCE>_<HASH8>.h5` (S-100 dataset naming, as `/s111`); a defaulted window is
  left out of the hash.
- **Shared machinery.** The generation queue and answer pool moved to
  `s100Generation.ts`: ONE generation at a time across `/s111` and `/s104`,
  one 32 MiB slab. The HTTP streaming and in-process body adapters are shared
  (`s100Http.ts`). No cost for users who never call S-100: nothing here loads
  at startup.

### Tests

- `/s111` grid values equal `/vector` at sampled sea nodes (GRIB, UTCEF
  grid, merged), and station values equal `/vector` at the station.
- No value at a land node, including within `stationReachKm` of a station.
- A 72 h GRIB in a 7-day window: GRIB instance owns the first 72 h (+
  slack), UTCEF the rest; no time with two owners at one node.
- A merged area over a grid and irregular stations: `layout=grid` has no
  station instance, `layout=stations` no grid instance.
- Antimeridian box: two instances, longitudes in -180..180, values equal
  `/vector` on both sides.
- `413` above the budget with a suggestion; `304` on a matching ETag; the
  ETag changes right after a download completes, a dataset is deleted or
  the priority changes (no 5 s window).
- Same-ETag requests in flight share one generation; a fifth queued
  request gets `503`.
- `/s104` refuses a source without a datum and never mixes datums; merged
  prefers lat over a finer msl grid; ownership equals the naive per-node
  definition.
- In-process `s111` returns the same bytes as `GET /s111`.
- Writer missing or old Node → `501`, the rest of the plugin unaffected.
- Round trip through Dirk's reader (and GDAL/s100py in CI if cheap).
- Benchmark gate (see "No cost for users who do not use S-100").

## `s104Levels` (water levels at points, #35)

`tidalCurrentsS100.s104Levels(points, start, end, { verticalDatum?, step?, signal? })`
answers a tide curve as JSON for up to 400 `[lon, lat]` points, with no file.
It is a read of the loaded water-level data, not a generation: no writer, no
queue, no pool, and the work is time-sliced so the event loop keeps running.

- **Same rules as `/s104`.** One datum group for the whole answer (never mixed):
  `verticalDatum`, else the first group (lat, bscd2000, mllw, lwd, msl) in which a point gets a
  source. Inside it, a point is answered by ONE source: the first series whose
  nearest valued corner of the point's cell has a value. A higher series that
  has a value at that node and time owns it (`levelClaimedByHigher`), so the
  heights equal what `/s104` writes at that node, `null` where it has FILL (for a `/s104` box that covers the group's contributing series: its shadow set and group choice depend on its box). Only series with a valued node in the window shadow, as in `/s104`.
- **One source per point, also at the end of a forecast.** A point served by a
  forecast stops where the forecast ends; a window that starts after its last
  time (not at it) gives the astronomical tide of the same datum. `step` is that of `/s104`.
- **Shape.** `points[]` in the order asked, each `{ at, node?, source, times,
heights }` (`node` = the grid node read, lon -180..180), and `sources[]` once
  per source used with the `/coverage` fields (`servedDatum`, `via`,
  `datumValidated`, `etag`). Heights are rounded as the file stores them
  (0.01 m). No water level, or none on the asked datum, is a 200 with
  `sources: []`.
- **Cap.** More than 1000 distinct times over all points is a 413 with a
  `suggestion.end` that was recomputed to fit; never a cut answer.
- **ETag.** `s104l-<hex>` over the schema, plugin version, precision, the group
  order, the `/coverage` ETag of every examined series, and the request. No
  `If-None-Match`.
- **Issue time (#42).** `sources[].issued` is the model run of the heights the
  answer takes from that source: the GRIB2 section 1 reference time when its
  significance is 0 (analysis) or 1 (start of forecast), the oldest run when
  the steps come from several. It is read from the data, never the file time,
  so a copied file keeps it. Absent when unknown. `dataDynamicity` 2 means an
  astronomical prediction; 5 without `issued` means a forecast whose run time
  is unknown (e.g. CMEMS files, significance 255). `/coverage` gives the same
  field per water-level source (over all its steps). The top-level `issued`
  stays the newest file time. Announced as `'issued'` in `capabilities`.
- **Capabilities.** The handle's `capabilities` object (deep-frozen) announces
  additive options and fields; `apiVersion` bumps only on a breaking change.

Left for later: uncertainty terms (the field is reserved, never set), spread
across sources, and per-region `datumValidated` (router-data#56, #60).

## Water-level downloads (8d)

Goal: users who want S-104 water level opt in once, without selecting
regions twice; everyone else gets no extra download, scan or clutter (the
rules in "No cost for users who do not use S-100" apply). Most users will
not make their own maps, so the switch is off by default.

- **Switch.** `includeWaterLevel` in `auto-download.json`, default `false`;
  one checkbox in the Manager UI ("Include water-level data for selected
  regions (S-104)"). Turning it on while auto-download is Off runs a one-off
  catch-up of the missing water-level files only (no other refresh).
- **Eligible files.** A file's datum is its own `vertical_datum`, else the
  source's; neither means invalid (no default). The datum rule is the one
  `/coverage` uses (`msl`, `lat`, `mllw`, `bscd2000`, `lwd` today; `lwd` is code 24, localDatum,
  and is never converted to another datum; `model_native`/`raw` never),
  shared in one module. A file is eligible when its own datum passes, or
  when a `datum_conversions` entry leads to a datum that passes and its
  separation grid resolves in the catalog (the form router-data#28 takes).
  Files that break router-data#45's rules (name tag R1, vocabulary, method
  pair) are dropped with a warning; a currents source never is.
- **Matching.** Explicit links only: `currents_source_id` and
  `currents_region_id`. The link is per (currents source, region), so the
  forecast, nowcast and day variants of a region share one water-level file.
  Overlap matching for UTCEF/harmonic-only regions is deferred; the user can
  pick a water-level source by hand.
- **Ownership.** Installs carry `origin`: `user`, `companion` or
  `dependency` (a separation grid). A water-level install records the grid
  ids it uses (`datumDeps`, kept equal to what the catalog resolves to, also
  when the grid was already there) and the currents source and region it was
  linked to (`currentsLink`). A water-level file the user downloads by hand
  also pulls its grid. Deleting the last currents install of a region removes
  its `companion` water level, never a `user` one; a grid goes when no
  water-level install uses it, and a grid that one still uses cannot be
  deleted (409) or offered by Smart Cleanup. Deleting ANY water level while
  its currents region is still installed adds it to `declined` in
  `auto-download.json` (saved first, a failed save answers 503 and deletes
  nothing), so the sweep does not bring it back. A decline is cleared only
  when the user installs it again and that job succeeds, or when the user
  reinstalls its currents region by hand.
- **Repair.** Grids that existing water-level installs lack (never
  downloaded, skipped for disk, file gone) are planned whatever the
  water-level switch says: the sweep does it, and so does any finished job
  while a `waterlevel/` folder exists (a user without water level pays
  nothing). The sweep also refreshes a grid whose file is gone, and honours a
  grid's own `autoUpdate: false`. When scheduled downloads are Off the Water
  level section shows a Repair button (admin only) on a water level whose grid
  is missing or broken: it refreshes the water-level file, and the finished
  job starts the grid.
- **Storage.** `waterlevel/<region>/<source>_<region>_<type>_wl_<tag>_<cycle>_f<hhh>.grb2` (the R1 datum tag, 8b) and `waterlevel/datum/<source>/` (the source id, sanitized, plus a short hash of the full id; a grid recorded under an older layout keeps its path until it is refreshed). The GRIB
  loader, its reload signature, the orphan lists and the dataset rank skip
  `waterlevel/`; water-level installs never enter the currents priority
  stack. Separation sources are static and hold one grid per region, so
  static sources can be installed per file (`<sourceId>:<filename>`), with
  the sha256 check matched by file name.
- **Sweep.** No second scheduler: `runAutoUpdateSweep` refreshes stale
  water-level files and grids like any install and, while the switch is on,
  starts missing eligible water level for installed currents regions (same
  disk and in-flight checks).
- **Update All and orphans.** Update All covers datum grids too: the banner
  takes every update-available install, grids included (they are not in
  `/catalog`), and refreshes a grid by file name with `refresh: true`; grids
  are only ever refreshed, never installed by hand (`POST /downloads` refuses
  a grid without `refresh`). GRIB files under `waterlevel/` that no install
  names are listed as `orphan:waterlevel:<path>` (not while a water-level job
  runs) and can be deleted in the Water level section; they stay out of the
  currents scan, rank and priority stack.
- **Webapp.** `grib2-waterlevel` is a catalog type with its own pill, not
  part of "All"; `grib2-datum-separation` never reaches the webapp. Source
  details show a datum badge per file ("S-104 ready · LAT", "S-104 ready via
  conversion → LAT", "S-104 (MSL, not chart datum)", "Model level, not chart
  datum"). Water level gets its own read-only section next to the currents
  priority stack; its order is stored with 8c, which uses it.

## Work breakdown

One PR per subproject. Each one is useful and testable without the S-100
writer, and each passes the benchmark gate of subproject 0. Plan step
numbers refer to "Plugin implementation plan" above.

| #   | Subproject                       | Contents                                                                                                                                                                                                                                                                                                                                                         | Tested by                                                                                                                                                                | Depends on                             |
| --- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| 0   | Benchmark baseline               | `test/bench.ts` covers `/vector`, `/timeline`, `/grid`; plugin RSS after start. Numbers recorded on the dev server and a Pi.                                                                                                                                                                                                                                     | Gives the before numbers; every later PR reruns it and stays within noise.                                                                                               | none                                   |
| 1   | Dataset identity in the resolver | `Layer.datasetId`; fallback-layer answers mapped to a dataset by the answering file (step 2).                                                                                                                                                                                                                                                                    | Unit tests: install, orphan and fallback layers give the right id. Benchmark unchanged.                                                                                  | 0                                      |
| 2   | Antimeridian boxes               | `parseBboxWrap`, split into two boxes, layer pruning on both halves (step 5).                                                                                                                                                                                                                                                                                    | Unit tests: boxes either side of ±180°, pruning, longitudes stay in -180..180.                                                                                           | none                                   |
| 3   | `/coverage` and the contract     | JSON `/coverage`, `coverage` on the `tidalCurrentsS100` handle, OpenAPI for all S-100 routes, and the instance type shared by 4 and 5 (steps 1, 3).                                                                                                                                                                                                              | Fixture tests: priority order, extents, native resolution, coding format. HTTP and in-process give identical JSON.                                                       | 1, 2                                   |
| 4a  | Sampling engine, GRIB            | Instances on the source's own nodes, ownership per (node, time), no land nodes, yields between steps, budget and `413`. Output: typed arrays, no HDF5 (step 4).                                                                                                                                                                                                  | Values equal `/vector` at sea nodes; no land values; 72 h GRIB in a 7-day window hands over; antimeridian split; budget.                                                 | 1, 2                                   |
| 4b  | Sampling engine, UTCEF, stations | Each station predicted once per time step; `layout=stations`; UTCEF grids from router-data#29 (step 4).                                                                                                                                                                                                                                                          | Station values equal `/vector`; counters show no per-value `resolveAt`; Pi timing for the budget.                                                                        | 4a                                     |
| 5   | Writer integration               | `@dirkwa/s-100` optional, loaded on first use; lazy child process (temp-file data path, streamed result), idle kill after 60 s; `precision`; `501` without writer or on Node < 22.18 (step 4).                                                                                                                                                                   | Synthetic instances through the child, read back with Dirk's reader; `501` cases; child exits when idle; RSS without requests flat.                                      | the instance type in 3                 |
| 6   | `/s111` endpoint                 | Joins 4 and 5: `s111` (every file with a distinct `fileName` / `Content-Disposition` filename, #19), weak ETag and `304`, `404`, `413` `bound`, HEAD, one generation at a time, queue of 4, shared results for the same ETag, `503` when full, answer buffer pool (step 4). Implemented.                                                                         | End to end: ETag changes after download, delete or priority change; shared runs; `503`; HTTP and in-process give the same bytes.                                         | 3, 4a, 5                               |
| 7   | Change events (implemented)      | `onChange` and SSE from `onDataChanged`; no work without a listener (step 6).                                                                                                                                                                                                                                                                                    | Events after download, delete, priority change; nothing computed without a listener.                                                                                     | 1, 3                                   |
| 8a  | Water-level GRIB loader          | Own loader for discipline 10 / category 3; `loadGribDir` skips those files without a warning (step 7).                                                                                                                                                                                                                                                           | Synthetic GRIB tests; current tests unchanged.                                                                                                                           | none                                   |
| 8b  | Datum from the data              | Datum per file from the manifest or the R1 name tag; separation grids applied at load (identical grid only); lazy store; `/coverage` served datum (step 7). Hand-off to 8c: `waterLevelGroups`.                                                                                                                                                                  | Fixtures: conversion, grid mismatch, missing grid, unknown/contradicting datum, shared grid parsed once, `waterlevel/datum/` never a level.                              | 8a, router-data#27/#28                 |
| 8c  | `/s104` endpoint                 | Reuses 4 to 6; grid only, one datum per file (step 7). Implemented, with `verticalDatum` and the derived group order.                                                                                                                                                                                                                                            | Mixed datums refused; values equal the water-level source.                                                                                                               | 6, 8b                                  |
| 8d  | Water-level downloads and UI     | Opt-in `includeWaterLevel` (off); 1.1.0 `grib2-waterlevel`/`grib2-datum-separation` sources; water level queued with its currents region and removed with it; grids reference-counted; stored under `waterlevel/`, never scanned by the currents loader; refreshed by `runAutoUpdateSweep`; webapp toggle, pill, datum badge (see "Water-level downloads (8d)"). | Synthetic 1.1.0 catalog: toggle off adds no job or scan; eligibility matrix; add, delete, ownership, grid reference counts; sweep pick-up; loader ignores `waterlevel/`. | 8a; eligible data after router-data#28 |

Order and parallel work:

```
0 ─┬─ 1 ─┬─ 3 ─┬─ 6 ── 7
   │     └─ 4a ┤
   2 ──────────┘
   5   in parallel, once the instance type in 3 is agreed
   4b  after 4a; may land after 6 (GRIB-only /s111 first)
   8a  now → 8b (router-data) → 8c after 6
   8d  after 8a; downloads nothing eligible until router-data#28 publishes grids
```

- The instance type (grid or stations, times, `dataDynamicity`, value
  arrays) goes in with 3, so 4 and 5 can be built and tested apart.
- Dirk can code against `/coverage` and the contract after 3, and gets a
  GRIB-only `/s111` after 6; 4b adds UTCEF without changing the contract.
- Spikes before fixing numbers: real file sizes and h5wasm on armv7 in 5,
  Pi timing for the budget in 4b.
- GitHub issues per subproject, linked from #19, once Dirk has agreed the
  contract.

## Settled with Dirk (#19)

- Dirk's answers on #19 (first round): one bbox per request (he tiles larger
  areas); size budget about 4 M cells × steps, `413` above it; change
  notification as SSE like `/downloads/events`; editions S-111 2.0 and S-104
  2.0 (the GDAL 3.13 editions).
- Second round: (1) the charts provider
  reads the in-process PropertyValue `tidalCurrentsS100`; HTTP stays for other
  clients. (2) Separate grid and station files are fine; the provider keys
  datasets by FILE NAME, so every `/s111` and `/s104` answer must carry a
  distinct file name (`Content-Disposition` filename over HTTP, `fileName` in
  the in-process answer): implemented with `/s111`. (3) Instances with different time steps and FILL at a step are fine in
  his reader. (4) Bounds of a file crossing ±180°: ISO 19115, `west > east`
  within -180..180; `@dirkwa/s-100` 1.4.1 writes that.
- New with `/s111`, NOT yet agreed with Dirk: the ETag is weak, a request with
  no values answers `404`, and a `413` can carry `bound` next to `suggestion`.
  To be announced on #19 together with the `/s111` update.

## Open points

- Pi follow-up: `ownWinFor` scans every station of a source per range key without yielding (43 ms for 90k stations on the dev box, about 200 ms per build on a Pi); the station sampler inherits it. Yield inside the fill loop if it shows up on the Pi.
- Multi-depth GRIB files: only the shallowest complete level per valid time (and grid) is loaded; serving deeper levels needs a loader keyed by (time, depth) and a default-depth rule for /vector and /grid. Until then `/coverage` lists a deeper entry without those times and `depth=<deeper>` cannot return them (decided: document, keep the loader).
- Still open: can the writer be imported without the portrayal code
  (wasmoon, xslt-processor).
- Re-measure file sizes with the real writer (deflate, no shuffle) and the
  chosen `precision`; measure the budget and the child start on a Pi;
  check h5wasm on armv7.
- NorKyst water-level variable (`zeta` expected) not verified; met.no was
  unreachable from the dev server (router-data#27).
- The height stations in `netherlands`, `north_sea` and `english_channel`
  have no `chart_datum`, so they default to LAT; verify (router-data#29).
- S-104 from UTCEF height data: only gridded datasets (`metadata.grid`,
  router-data#29) qualify, since S-104 has no station form. Needs height
  prediction in the plugin (`harmonic_constituents_heights` is parsed but
  not published today, `src/utcef.ts`). Lowest priority.
- Model water level is relative to the model mean, not LAT. No production
  S-104 for a region before router-data#28 is done and checked against
  tide gauges.
