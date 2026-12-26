# AGENTS.md — signalk-tidal-currents

Signal K server plugin predicting tidal currents (set/drift) from three
sources: OpenCPN/XTide legacy ASCII harmonic files (`HARMONIC` +
`HARMONIC.IDX`, station-based), GRIB2 gridded current fields (positional —
no station concept), and UTCEF datasets (`*.utcef[.gz]`, station-based 2D
harmonic currents — see `specs/utcef-specification.md` in `router-data`).

## Toolchain rules (repo-wide, not machine-specific)

- npm scripts must stay **cross-platform** (CI runs them on Windows/macOS
  too): no `rm -rf`, `cp -r`, shell globs or quoting tricks — use
  `node -e "require('fs')…"` one-liners instead.
- `npm run lint` (ESLint, plugin + webapp) stays **bug-catching rules
  only** — never add formatting/style rules to it; formatting is
  Prettier's job.
- Formatting: Prettier (pinned exact version, one root `.prettierrc.json`
  shared by the webapp: `singleQuote`, `printWidth: 140`; exclusions in
  `.prettierignore`, incl. the vendored `src/jpx/`). `npm run format`
  rewrites, `npm run format:check` must pass before committing (CI's lint
  job runs it). Its file patterns are quoted so Prettier, not the shell,
  expands them. Reformat-only commits go into `.git-blame-ignore-revs`
  (`git config blame.ignoreRevsFile .git-blame-ignore-revs`).

## CI

- `.github/workflows/signalk-ci.yml` calls the reusable
  `SignalK/signalk-server/.github/workflows/plugin-ci.yml@master`:
  the `platforms` input (`["linux","linux-arm64","macos","windows"]`; the
  reusable workflow's default is Linux x64/arm64 ONLY, so macOS and Windows
  run only because the caller names them) × Node 22/24 on every push/PR, plus
  package/exports/schema/lifecycle validation. The App Store shows this
  per-platform matrix on the plugin's _Indicators_ tab. The reusable
  workflow has no armv7 job (`enable-armv7` is accepted and ignored); the
  signalk-server integration test runs via manual workflow_dispatch.
- Network-dependent tests must **skip, not fail, when offline** (see
  opencpn-data.test.ts) and write only to
  `os.tmpdir()` or gitignored caches.

## Architecture

- `src/harmonics.ts` — parser. `loadHarmonicsDir(dir)` →
  `{ constituents, records, stations }`. **Format quirks it must keep
  handling**: ragged records (more/fewer constituent lines than the table —
  record starts are detected structurally as _name line + meridian line +
  datum line_), `x 0 0` placeholder rows, backtick used as minus sign in
  IDX longitudes, ISO-8859-1 encoding (French accents), `COUNTRY`/`REGION`/
  `XREF`/`TZ` header noise in the IDX.
- `src/predict.ts` — harmonic prediction.
  `v(t) = datum + Σ f·A·cos(ω·t + V₀ − φ)`, `t` in hours since year start
  **at the station meridian**. Subordinate currents: evaluate the reference
  at flood-/ebb-shifted times with per-branch multipliers, pick the
  phase-consistent branch (weaker signal near slack). Directions come from
  the subordinate `^` line (flood/ebb degrees true); reference current
  stations have **no axis** in this format → `vectorCapable: false`.
- `src/grib2.ts` — dependency-free GRIB2 decoder, written from the WMO
  spec + NCEP template docs (**do NOT copy GPL decoders** — wgrib2/g2c/
  OpenCPN are format references only). Scope: grid template 3.0 (regular
  lat/lon incl. scan-mode normalization to south→north/west→east),
  product templates with the 4.0 leading layout (+ 4.8 interval end
  time), data representation 5.0/5.2/5.3 (complex packing: byte-aligned
  blocks, primary missing management, spatial differencing orders 0/1/2 —
  order 0 occurs in eccodes output), bitmap section. GRIB2 signed ints
  are **sign-magnitude**, not two's complement. Unsupported messages go
  to `skipped`, never throw.
- `src/gribcurrents.ts` — GRIB current source. Pairs discipline 10 /
  category 1 fields (u/v params 2/3 or dir/speed 0/1; direction =
  TOWARD) per valid time, shallowest level wins. **Series model**: one
  `GridSeries` per distinct grid geometry (`data.series`, no merged slot
  list, no cross-grid dedup). A series dedups per valid time **within its
  grid**: shallowest depth, then newest `refTime`, then later file name; series
  are ordered finest-resolution first, then by file name. `gribVectorAt` =
  the first series with a value: bilinear in space (NaN corners dropped +
  weights renormalized for coastlines) and linear in time (±30 min clamp slack
  at the range edges, `GRIB_TIME_SLACK_MS` — keep it short: a held field goes
  stale against a ~6 h tidal reversal and, GRIB ranking first, hides the
  UTCEF/station answer; past the slack the resolver falls through; a series
  with ONE valid time gets `GRIB_SINGLE_SLOT_SLACK_MS` = 2 h instead). Stack layers use `gribSubsetSeries(data, files)` (uncached
  here; `resolve.ts` keeps the result per layer): per geometry, a file subset
  that equals the canonical series' whole file set **reuses the canonical
  `GridSeries` object** (no second dedup pass or cell mask); only a strict
  subset is built, on the canonical grid object. Each series carries a
  per-cell `cellMask` (bit 0 = defined in some slot, bit 1 = defined in every
  slot) built at load, so `gribSeriesCovers` (the claim probe) is exact yet
  O(1) in the common case; it raises an optional `TimeDependence` out-flag
  when it had to sample the bracketing slots (partially-defined cell), the one
  case where its answer changes with the time while the series stays in range
  (`gribSeriesInRange` is the other, coarse, time dependence).
  **Cycle seams (accepted behaviour):** the dedup is per valid time, not per
  cycle, so a series can bracket slots from different cycles. Where a newer
  forecast cycle starts _later_ than an older one covers, the step between the
  last old-cycle-only slot and the first newer-cycle slot interpolates ACROSS
  the two cycles. The same happens _inside_ the newer cycle's range when it
  lacks an intermediate valid time that an older cycle has (the older cycle
  supplies that slot), and because depth ranks before `refTime`, a shallower
  slot from an older cycle outranks a deeper slot from a newer one. This is
  deliberate — dropping older-cycle slots would leave gaps — so do not "fix"
  it. `loadGribDir` skips a file silently when none of its fields is a current
  but at least one is a usable water level (S-104 input, read by
  `gribwaterlevel.ts`); a file with neither, or only unusable water-level
  fields, still gets the "no ocean-current fields" warning.
  `createGribSource(dir)` re-stats the dir at most 1×/min and reloads on
  file-set change, re-decoding only files whose size/mtime changed (per-file
  parse cache — a full re-decode of every file on each change froze small
  ARM boxes once many regions were installed).
- `src/bbox.ts` — antimeridian-aware boxes for the S-100 routes (nothing calls
  it from `/grid` or `/stations`: their `parseBbox` in `api.ts` reads `west > east`
  as `east + 360` and also accepts longitudes past ±180).
  `parseBboxWrap(raw)`: `west > east` = a box crossing ±180° (`parts` =
  `[west,180]` + `[-180,east]`), lon in [-180,180], lat in [-90,90],
  south < north, west != east; a west edge of 180 reads as -180, an east edge
  of -180 as 180; non-string input is an error. `normalizeLon` → [-180,180).
  `createResolveCtxForBox` is ONE `createResolveCtx` call, passing a crossing
  box as `east + 360` (the resolver's 10° extent buckets wrap mod 360) — don't
  merge per-part contexts by object identity.
- `src/s100Types.ts` — the plugin-side S-111/S-104 answer shape shared by the
  sampler and the writer child (`S111Data`: instances with `grid` or
  `stations`, own `times`, one `Float32Array` per time; NaN = FILL). Plain data
  only: no import from `@dirkwa/s-100` (an optional dependency), so nothing
  that runs for a non-S-100 user pulls it in.
- `src/s100Coverage.ts` — `GET /coverage` (plugin router only, behind
  `router.access('readonly')`; NOT on the `/signalk/v2/api/currents` mount) and
  `coverage(bbox, {quantity?})` on the separate in-process handle `tidalCurrentsS100` (`src/currentsS100Api.ts`): one JSON answer
  from one handler (`handleCoverage` stub in `api.ts` does
  `await import('./s100Coverage.js')`, so nothing S-100 loads, or stays in
  memory, until the first request; a test pins this with a loader hook).
  Metadata only: `sources[]` per dataset with data INSIDE the box (nothing in the box = not listed, not filed)
  in the resolver's layer order, each describing its whole dataset (full extent, times, finest resolution;
  only `nodesInBox` depends on the box). Ids are the samplers' `source=` vocabulary, each sampler accepting its own kind:
  `sampleS111Grid` the stack ids of GRIB datasets and `grib:<file>`; `sampleS111Stations` the stack ids of UTCEF /
  harmonic datasets, `utcef:<file>` and `legacy:harmonic` (`LEGACY_HARMONIC_ID`, s100Types.ts; the legacy stations when the stack has no harmonic entry or its first harmonic entry has a reserved id; only `legacyHarmonicLabel` is accepted for them; file = dataset-relative
  path). Reserved ids: `merged` and the prefixes `grib:`, `utcef:`, `orphan:`, `legacy:` belong to the selector vocabulary (`RESERVED_SOURCE_ID`, catalogTypes.ts); `validateSource` drops a catalog source using one, and /coverage skips a stack dataset with a `merged`, `grib:`, `utcef:` or `legacy:` id (an older manifest). A GRIB dataset with several depths is listed once PER DEPTH (same id, own depth/time/nodes; select a depth
  with the sampler's `depth` = the entry's `depth.depth`, `depth` is required only when more than one depth CONTRIBUTES values to the response after ownership (a fully shadowed depth, or one whose values are all land/NaN in the response, does not count, only depths that contribute values count; with an explicit `source=` there is no ownership step, all of that dataset's values in the window count; the window and its bracketing slots are considered, across all datasets), otherwise that single depth is returned; known limitation: the loader keeps only the shallowest complete level per valid time and grid, so a deeper level at such a time is not loaded and the deeper entry lacks that time). `files[]` = how they split into S-111 (layout, depth) and S-104 (vertical datum). ETags (per source:
  id + manifest version from `ApiState.datasetVersions()` + file size/mtime + the served extent/resolution/depth/
  time; top level hashes the whole body inputs incl. `COVERAGE_SCHEMA`, budget and step cap; no cache, so they
  follow a download, delete or priority change at once; a file replaced outside the manager shows when the loader re-reads it, about every 60 s, and a source ETag may change before the body in that window). The 500 and 503 bodies are fixed messages (causes are
  logged); `HarmonicsData.loadedFiles` records the HARMONIC/IDX pair, so coverage never searches for the harmonic pair; a coverage request may still refresh the dataset rank, which walks the data directory for GRIB/UTCEF files. `nodesInBox` uses `gridNodesInBox` (s100Sample.ts, same row/column
  selection as the plans) and `ranksIn` (stations). Water level:
  `waterLevelEligibility` is the pure rule (datum vocabulary of
  router-data#45; codes provisional, router-data#29); `buildCoverage` takes
  `waterLevelSources`, which the route builds from the loaded water-level
  data (`waterLevelSourcesOf`; served datum by `resolveServedDatum`). The S-100 OpenAPI
  document (`/coverage`, `/s111`, `/s104` and `/s100/events` implemented, with Dirk's settled decisions from #19) is the
  exported `s100OpenApi` in `index.ts`; `npm run openapi:dump` writes it to
  `docs/s100-openapi.json` (a test pins them equal). The plugin's served spec (`getOpenApi`) carries `/coverage`, `/s111`, `/s104` and `/s100/events`
  as independent copies, with the schemas they reference (`coverageComponents`); the `/s111` and `/s104` 413 body is `BudgetError`
  (`suggestion`, optional `bound`), its 503 queue body `QueueFullError`.
- `src/s100Sample.ts` — `sampleS111Grid(state, {box, start, end, source?,
stride?, depth?}, {budget?, yieldMs?, signal?, now?, counters?})` → `S111Data`, GRIB
  only (UTCEF/stations = 4b). Not imported by `index.ts`/`api.ts`, no module
  cache. One instance per (layer, grid geometry) reaching the box, on the
  source's OWN nodes (no resampling; `stride` = every n-th node from grid index
  0; a 0–360 grid crossing ±180 or a crossing box → one instance per side).
  Times = the instance's slots inside the window plus both bracketing slots
  (hourly slots, request 01:10–01:50 → 01:00 and 02:00; the budget counts them
  too), values straight from the slot (u/v m/s → knots, direction TOWARD), never
  interpolated. `S111Data.depth` is set when the contributing slots are
  subsurface (type 160, one depth; mixed depths → `S100RequestError` telling the caller to pass `depth=<m>`). `depth`
  (m below the surface, 1e-6 compare) filters each series' slots to that depth BEFORE windowing/bracketing
  (merged and explicit sources, budget and suggestions too); ownership is unchanged (`claimAt` on the full series). Ownership per (node,
  time) = `claimAt` (its optional `TimeDependence` out-flag) answers with this
  layer/series, else NaN; claims run once per range key (which GRIB series are
  in range) for all sea nodes, only flagged coastline nodes are re-claimed per
  step. Land (`gribSeriesDefinedAt` false / NaN in the slot) is never filled
  from a station. `source=<id>` ignores higher-priority sources. Budget
  (nodes × steps) fails with `S100BudgetError` before sampling, with a stride /
  window `suggestion`, each value verified by a probe run of the same sampler
  (first written value => true; without `depth` also a single depth). A value is
  only offered when its probe finds a value; when the smallest fitting
  stride/end holds none it goes to `bound` and no further candidate is searched; yields via `setImmediate` between steps, aborts with
  `AbortError`.
- `src/s100Pool.ts` — `createAnswerPool({idleMs?, slabFloats?, schedule?})`: ONE reused `Float32Array` slab
  handing the samplers' answer arrays (`alloc` option of both samplers: `alloc(n)` = NaN-filled array of length n,
  valid until the lease is released, release in a `finally`; the returned `S111Data` step arrays are views into them;
  default a fresh array, never called by probes) to ONE lease at a time (a second concurrent `lease()` degrades to
  plain, counted allocation, never throws). The slab is allocated lazily on the first `alloc`, at ONE fixed size
  (`S100_ANSWER_SLAB_FLOATS` = max(2 x budget, 8.4 M floats), just above 32 MiB: 64-bit glibc raises its mmap
  threshold when it frees a smaller mmapped chunk, so the RSS ratchets; harmless on 32-bit glibc/musl/macOS), never
  grown or shrunk; a lease needing more, or a failed slab allocation, goes standalone. Dropped `idleMs` (60 s,
  unref'd timer, none while idle/unused) after the last release. `release()` allocates nothing. Imported only by the
  `/s111` module, never at plugin start.
- `src/s100SampleStations.ts` — `sampleS111Stations(state, {box, start, end,
stepMs?, source?}, opts)` → `S111Data` with `layout: 'stations'` (4b): one
  instance per UTCEF dataset plus one for the legacy stations that have a
  flood/ebb axis (reference stations without one never win, so they drop out),
  each station at its own position (lon in [-180,180]: an antimeridian station is 180, or -180 for a plain box starting at -180 that stops short of 180), regular
  times `start..end` every `stepMs` (default 30 min, whole seconds). A value is
  written only where the station wins its OWN position (`ownWinFor` per step,
  `claimAt` only for the time-dependent ones), else NaN; `source=<id>` ignores
  higher-priority sources. Each owned station is predicted once per step
  (time-outer, `utcefSampleAt` / `currentSampleAt`, never `resolveAt`); legacy
  speed is the magnitude and the flood/ebb direction, as `/grid?stations=1`.
  Budget = stations × steps (`S100BudgetError` suggests a power-of-two `stepMs`
  multiple and/or an earlier `end`, offered only when its probe finds a value,
  else it goes to `bound` and no further candidate is searched). UTCEF `metadata.grid` datasets (router-data#29)
  are not handled yet.
- `src/s100Source.ts` — `selectExplicitSource(ctx, source, 'grid'|'stations')`: the ONE place that resolves an explicit
  `source=<id>` (stack id, `grib:<file>`, `utcef:<file>`, `orphan:...`, the legacy label) to layers / files, with
  `{error, reason: 'unknown'|'layout'|'nodata'}`. Both samplers and the `/s111` ETag use it, so they accept and resolve
  the same ids and files (the samplers turn an error into `S100RequestError`, wording unchanged). `s100Coverage.ts` only
  exports `sourceTypeOrder` for the ETag; `/coverage` output and ETags are unchanged.
- Load signatures: `GribCurrentsData.fileSigs` / `UtcefData.fileSigs` (`size:mtime` per file as the LOAD saw it, set once
  per load) and `HarmonicsData.loadedSig`. The `/s111` ETag hashes these, never the live disk, because the loaded data lags
  the disk by up to the 60 s re-check. `utcefLayerFilesReaching` (resolve.ts) lists the files of a UTCEF layer whose
  station reach meets a box (the per-file extents of the layer pre-filter); `resolverBbox` (bbox.ts) is the box as the
  resolver reads it.
- `src/s100S111.ts` — the pure pieces of `GET /s111` (no route, queue or writer call; lazy like the rest of the S-100
  code, nothing in index.ts / api.ts / currentsS100Api.ts imports it statically). `parseS111Query(query, nowMs)` →
  `S111Request` | `{status: 400, error}` (a repeated parameter, bad bbox / times (calendar-checked, zone required) /
  ISO duration of whole seconds / `res` / plain-decimal `depth`; `step` only with `layout=stations`, `res` / `depth` only
  with grid; omitted `start` = the UTC hour, `end` = start + 96 h, both flagged `...Defaulted`; a non-finite `nowMs`
  throws, it is a server fault). `s111Contributing(state, req)` → the contributors (`kind`, `id`, files with load
  signature, manifest version, `updatedMs`), the candidate `depths` and the orders, or `{status: 400 | 404, error}`
  (unknown id / other layout: 400; known id or merged with nothing in the box: 404) so the endpoint answers before any
  ETag. Contributors = exactly what the samplers consult: merged = every layer of `createResolveCtxForBox` of any type
  (a stack layer is its dataset; a fallback layer is only the files that reach the box), explicit = what
  `selectExplicitSource` resolves. `s111Etag(state, req, pre?)` → WEAK `W/"s111-<20 hex>"` (HDF5 object headers carry
  one-second timestamps, so equal data is not byte-identical): hash of `S111_SCHEMA` (bump when the layout logic
  changes), plugin and `@dirkwa/s-100` versions (`s111Versions`, read once per module load), `S111_PRECISION`, budget,
  step cap, the contributors, dataset / type order, reach and the normalised request; sync, no sampling, no disk access.
  `s111FileName(req, depths)` = `S111_tidal-currents_<grid|stations>_<depth>_<source>_<hash8>.h5` from pre-sampling inputs
  only (a window the caller did not give stays out of the hash: stable hour to hour); `ifNoneMatch(header, etag)` =
  RFC 9110 weak comparison (lists, `*`, quoted commas, malformed ignored); `s111Issued(contributors, startMs)` = newest
  loaded mtime / manifest `downloadedAt`.
- `src/s100Queue.ts` — `createGenerationQueue<T,U>({maxQueued=4, maxWaiters=32, fanOut, dispose, now?})`
  → `run(key, job({signal, alias}), {signal?})`, `stats()`. One job at a time, FIFO
  of `maxQueued` WAITING distinct entries, then `QueueFullError` (`retryAfterSec`:
  last job duration × (waiting+1), 1..60 s, 5 s before any job). Same key joins the entry (never counts, `job` not called); `alias(k)` RE-KEYS the running entry (the old key is dropped even when another entry owns the new one, which then leaves this entry keyless; its waiters stay: after an A -> B -> A data flip a request for A starts its own run). Per-waiter abort
  rejects only that waiter; the last one leaving drops a queued entry or aborts the
  running job's signal (its keys are released at once; the slot stays busy until the
  job settles; a late result is only `dispose`d; the job MUST reject promptly on
  abort: after `abortGraceMs` (30 s) the slot is freed anyway and `onError` is
  told). `fanOut` runs per waiter on resolve, then `dispose` once (a throwing
  `dispose` goes to `onError`). Retry-After uses only resolved, non-abandoned jobs.
  Generic, no module state; no timers while idle: the (unref'd, injectable
  `schedule`) grace timer exists only between the abort of a running job and its settle.
- `src/s100Writer.ts` + `src/s100WriterChild.ts` (+ `s100WriterProtocol.ts`:
  message types, file names, segment order; importable without running the
  child) — S-111/S-104 file writer. **Serve with the stream form**:
  `writeS111Stream(S111Data, {precision?, signal?})` / `writeS104Stream` →
  `Promise<S100FileStream>` (`size`, `AsyncIterable<Uint8Array>` of <= 64 KB
  chunks, `destroy()`). **Every chunk is a view on ONE reused buffer, valid only
  until the next one is requested** (write or copy it first; for an HTTP
  response wait for `res.write`'s callback; never `Readable.from`/`pipeline`;
  `pipeS100Stream(stream, writable)` does it right). At most `MAX_TIMES`
  (20,000) times per instance. It resolves once the file is
  complete in the child, so a 501/500 surfaces before any byte; the caller's
  arrays are read until then (don't mutate them). `writeS111File` /
  `writeS104File` read the file straight into one exact-size, standalone
  `Uint8Array` (tests, small files; holds the whole file here).
  `writeS111Shared` / `writeS104Shared` → `S100SharedFile` (`size`, `open()` =
  independent reader with its own handle/buffer/stall timer, `close()`): one
  generation, many readers; the temp dir is refcounted (handle + readers) and
  an unclosed idle handle closes itself after the stall time. The stream forms
  are `open()` + `close()` on it. Bytes are identical only for writes within the same second (HDF5 stamps
  object-header times): an ETag must not assume byte identity. `signal` aborts
  all readers; a per-request disconnect destroys its own reader instead.
  `precision: null` = no rounding; an undefined field keeps its default.
  `s100WriterAvailable()` → `{ok}|{ok:false,reason}`. `@dirkwa/s-100` is an
  **optionalDependency** (Node >= 22.18; the plugin keeps `>=18`; about 22 MB per
  install, portrayal deps included), imported ONLY inside the child by a variable
  specifier (no static import, no types at build; the plugin is ESM so no
  `new Function` trick); the first load does a tiny warm-up write so a broken
  h5wasm start is `unavailable`. Nothing imports it until the routes do (test:
  dist/index.js loads neither). **A forked child process, not a worker thread**
  (a worker left 40-45 MB in the plugin process after its idle exit):
  `fork(URL, {serialization: 'advanced', execArgv: [], stderr inherited})`, one
  lazily started child, serial queue, killed after 60 s idle, exits on IPC
  `disconnect` and quietly on a broken channel, ref'd only while a job runs.
  **Memory rule: no data through memory in the plugin process.** IPC, pipes and
  many small buffers all leave glibc high-water memory behind (+30-45 MB after a
  few jobs), so the data goes through **temp files**: per job a private
  `os.tmpdir()/signalk-tidal-s100-XXXXXX` dir; the parent writes the arrays to
  `in.bin` straight from the caller's typed-array views (`FileHandle.write`, no
  copy), sends a small IPC `job` message, the child reads it and writes the HDF5
  bytes to `out.bin`, the stream reads that with `FileHandle.read` into one
  reused 64 KB buffer (pull = backpressure). Files go on stream end,
  `destroy()`, `break`, abort, stall (60 s without a read), error or crash (after
  the killed child has exited); dirs older than an hour are removed whenever a
  child starts. Cost: each job writes about input + output bytes to tmp (tmpfs =
  RAM; storage writes on a Pi SD card). A result file shorter than announced
  fails the read. The plugin never changes V8 flags or calls GC. Never send a big
  buffer in one IPC message. Any child error rejects the running job and
  replaces the child; an `unavailable` answer fails all queued jobs at once.
  Unavailable (old Node: permanent; package missing or unloadable: cached
  5 min) → `S100UnavailableError` (→ HTTP 501). A signal aborted while
  availability was awaited is rechecked before queueing. Depth: optional
  `S111Data.depth`, default `heightOrDepth` 0 m below datum 3 (MSL):
  surface-level values, not a layer mean. Tests use `s100WriterTestHooks`
  (probe, idle/stall time, Node version, clock, tmpBase, message size tracking,
  `stub` = a fake writer in the child: lifecycle tests run without the package).
- `src/gribwaterlevel.ts` — scalar water level GRIB2 (discipline 10, category
  3, parameter 1; surface only: type unspecified, 1, or 160 at depth 0 —
  `isUsableWaterLevelField` in `grib2.ts`, shared with `loadGribDir`). Same
  series model as the currents (one series per grid geometry, dedup per valid
  time: newest `refTime`, then later file name), `bracketIndex` and the same
  time slack, bilinear with NaN corners dropped. **Not loaded at plugin
  start** (no cost for non-S-104 users); `loadWaterLevelDir` has no per-file
  cache; the `/s104` cell masks live in `s100SampleLevel.ts` (see there).
  `WaterLevelData.fileSigs` = `size:mtimeMs` (path under `waterlevel/` ->
  signature, stat before AND after each read; a file replaced meanwhile is read once more, and if still unstable the signature is
  `unstable:<sig>`, never a real one) of every water-level file AND every
  separation grid read: the `/coverage` source ETag / `lastUpdated`
  (`waterLevelSourceEtag`, `waterLevelSeriesMtime` in `s100Coverage.ts`, the ONE
  function `/coverage` and the `/s104` ETag share) use these, never a live stat.
  **Group order is derived** (`rankGroups`, the one place; nothing stored):
  groups by served datum in `WATER_LEVEL_CONVERSION_PREFERENCE` order (lat, bscd2000, mllw, lwd,
  msl; other datums after, then by S-100 code), inside a group forecasts before
  harmonic series, direct before converted, finest grid, then id; `/coverage` sources and `files[]` follow it.
- `src/astro.ts` — dependency-free astronomical engine for UTCEF. UTCEF
  carries only amplitude + Greenwich phase; this derives ω (catalog
  speeds), V₀ (Greenwich equilibrium arg from the mean-longitude
  polynomials), and the Schureman/Foreman nodal `f`/`u` cosine series (L2:
  Schureman's closed form, which also depends on the perigee). The legacy
  HARMONIC path does **not** use this — it reads ω/V₀/f from the file's own
  year tables. Correctness is anchored in tests by the identity
  _dV₀/dt == catalog speed_ for every constituent, and by comparing V₀ + u
  and f with XTide's Schureman year tables (pinned values, plus the full
  OpenCPN table when cached; MTM and MSQM are not in it, so they are
  compared with sums of its other rows).
- `src/utcef.ts` — UTCEF source. Parses `*.utcef` / `*.utcef.gz` (gzip via
  built-in `zlib`); implements `harmonic_constituents_currents` (full 2D
  u/v vectors → always direction-capable, unlike legacy reference
  stations). `harmonic_constituents_heights` is parsed+counted but **not
  published** (this is a currents plugin); `relative_time_offset` is
  counted as unsupported (needs reference-port HW/range-ratio — deferred).
  Canonical id is the top-level `Feature.id`; `station_id` is only an
  alias. Rejects unknown schema **major** versions; a
  `representative_area` ring that encircles a pole (unwrapped ring does not
  close) is rejected with a warning (nearest-station lookup applies).
  `utcefVectorAt` prefers a station whose `representative_area` polygon
  contains the point (first in array order), else nearest within `maxKm`
  (ties: earliest in array). A finite `maxKm` goes through
  `utcefCoverageIndexFor(data).stationAt()` (shared `geoindex.ts` cell index
  for stations; small polygons in per-cell lists, polygons whose bbox spans
  > 64 cells in coarse 10° buckets with a bbox pre-test — mind the ±360
  > frames); `Infinity` keeps the linear scan. Parity tests pin the index path
  > to the linear algorithm. `createUtcefSource(dir)` mirrors the GRIB source's
  > 1×/min reload and per-file parse cache.
  A UTCEF 1.2.0 **height grid** (a second ZIP member declared in
  `metadata.members`, or a heights-only file) is only noted at load:
  `UtcefData.heightGrids` (file, member, declared size/sha256, the file's
  `size:mtime`); a heights-only file adds nothing else. The member is never
  inflated here, so a combined file starts as fast as a currents-only one.
- `src/heightGrid.ts` — UTCEF 1.2.0 height grids (spec §5.4), **lazy**:
  `loadHeightGrids` is called only by `waterLevelStore.ts`. Checks the
  declared size and sha256, parses the integer columns into typed arrays
  (`A cos g`, `A sin g` per constituent) and rejects what the spec says an
  engine must reject (datum, method, units, lengths, unknown constituents
  above 2 mm together); a rejected grid is logged and never costs the file
  its currents. `heightsAt(grid, t)` = a function of the node index at one instant, with the
  shared `constituentTerms` of `utcef.ts` computed once per constituent.
  `createWaterLevelHolder` takes the noted grids as a callback: they count as
  water-level data without a `waterlevel/` folder and are part of its stamp.
  Unchanged grids survive a reload (`HeightGridMemory`); one that could not be
  read (a file error) is tried every 60 s and loaded once it can be read.
  Golden values come from router-data's Python (`height-grid-golden.json`).
- `src/harmonicLevel.ts` — height grids as `LevelSeries` (**lazy**):
  `harmonic` set, `slots` empty as loaded, `valuedMask` = its nodes.
  `levelDataAt(data, start, end, step)` returns a per-request view with slots
  on whole steps since 1970; `/s104` and `s104Levels` call it once, right
  after the holder. A slot has no field: read it with `slotValue`. Forecasts
  rank before harmonic series in a datum group, so ownership does the
  handover; over a harmonic series a forecast claims no clamp slack and no gap over 6 h (`reachesTime`). `/coverage` and the ETags never depend on the view.
- `src/geoindex.ts` — the one shared cell index (`createCellIndex`) used by
  the UTCEF and legacy indexes: antimeridian-wrapped keys, padded box with a
  linear fallback when the box covers more cells than there are items,
  `nearestWithin` (rounded distance, ties by array rank, d = 0 fast path),
  `within`, `inBbox`. Also home of `distanceKm`/`lonHalfWidthDeg`/`lonInSpan`.
- `src/resolve.ts` — **THE resolver**; no other module decides who answers at
  (lat, lon, t). `orderedLayers()` (dataset stack, then the type rank: the
  configured `sourcePriority` when set — any order — else the `preferGrib`
  fallback, GRIB → UTCEF → legacy station, or UTCEF → station → GRIB when
  `preferGrib` is false; a stack UTCEF probe's nearest radius is clamped to
  50 km) builds the
  layers. **Station reach:** every caller — REST `/vector`, `/timeline`,
  `/grid` and the published deltas — passes `stationReachKm(state)` = the
  plugin's `maxStationDistanceKm` (`state.maxStationKm`) capped at 50 km
  (`REST_FALLBACK_MAX_KM`; also the default when unset), so they agree and a
  dense coastal UTCEF dataset ranked high cannot claim water far offshore
  ahead of a lower-ranked GRIB that covers it; `createResolveCtx(state, maxKm, {bbox?, legacy?})` keeps those that
  can answer (an optional `bbox` drops layers whose 10°-bucket extent cannot
  reach it). `claimAt` returns WHO answers (GRIB series / UTCEF station /
  legacy station) without sampling; `resolveAt` is claim + sample; both run
  the same private layer loop (which takes an optional `TimeDependence`
  out-flag raised when a GRIB probe before the winner went through the
  mask-partial branch). `ctx.counters` (claims, resolves, layerProbes,
  samples) is what the tests assert the cost bounds on.
  **Dataset identity:** `Layer.datasetId` = the stack entry id (install id or
  `orphan:…`), set once in `orderedLayers()`, never read on the probe path;
  type-rank fallback layers have none. `datasetIdOfClaim(ctx, claim, lat, lon,
t)` maps a claim to a dataset: the winning stack layer's id, else the first
  stack entry of that type that owns the answering file (GRIB:
  `gribAnsweringSlot` = the slot the sampler answers from, UTCEF:
  `station.file`; legacy harmonic → the stack's harmonic entry or
  `undefined`). Reporting only (`/coverage`, S-100) — keep it off the hot path.
  **Long-lived caches hang off (data object, layer snapshot)** — the snapshot
  being the array `orderedLayers()` returns — in a two-level `WeakMap`, so they
  are freed when the data reloads or the stack changes, are keyed by layer
  OBJECT (never by Set identity or a name string), and have **no count caps**:
  their size is bounded by the number of stack layers. Per layer: the GRIB
  series (`gribSubsetSeries`, built once; canonical series reused where the
  files equal a region's whole file set) and, for UTCEF, the bbox pre-filter
  extent = the union of per-FILE extents (one pass over the stations builds
  every file's extent for a radius; a layer's extent is <= 648 bucket keys).
  Capped FIFO caches here thrashed as soon as the stack had more layers than
  the cap (every manually dropped file is its own layer) — don't reintroduce
  one. `resolveBuildCounts` / `gribBuildCounts` are the test hooks asserting
  each entry is built once.
  **`ownWinFor(ctx, 'utcef' | 'station', t)`** = per station, whether it wins
  its OWN position: a `Uint8Array` (0 loses, 1 wins, 2 time-dependent), one
  byte per station, indexed by array position (UTCEF: `currentStations`;
  legacy: the legacy index's station list). Filled once per
  (snapshot, legacy flag, maxStationKm, `rangeKey`) by the same claim loop,
  against the **unpruned** `ctx.fullLayers` (it covers stations outside the
  current view, so it must not see a bbox-pruned layer list). `rangeKey` = which
  GRIB series are in range at `t`, so crossing a forecast-horizon edge selects
  or builds another array; stations flagged 2 (coastline cells, partially
  defined GRIB) are re-decided per request with `claimAt`. LRU of
  `OWN_WIN_CACHE_CAP` (4) arrays per (snapshot, GRIB, UTCEF, harmonics) —
  chained WeakMaps, so replacing ANY loaded data object misses and frees it
  (the claim loop reads all three). It is NOT a per-station memo map.
- `src/autoDownload.ts` + `src/autoUpdate.ts` — auto-download, a scheduled
  "Update All" (issue #1). ONE user setting, the interval (`0` = Off, else
  1/6/12/24 h), persisted with the last sweep in `<dataDir>/auto-download.json`
  (webapp-owned, not plugin config; `GET`/`PUT /settings/auto-download`). A
  fixed 5-min tick asks "is a sweep due?" (last sweep + interval, persisted so
  a restart doesn't re-sweep), so changing the interval needs no timer re-arm;
  `PUT` kicks a tick at once. A due sweep first refreshes the catalog when it
  is older than the interval (sha256 updates are invisible otherwise), then
  `runAutoUpdateSweep` starts every stale install with `autoUpdate !== false`.
  A sweep whose catalog refresh (or run) failed is still recorded, with
  `catalogError`/`error`, and retried after `AUTO_DOWNLOAD_RETRY_MS` (30 min)
  instead of the full interval. `stop()` cancels an in-flight sweep (the
  shared `mgr` gets a new engine on restart, so it must not enqueue there).
  **`ManifestInstall.autoUpdate` is an opt-OUT** (`false` = excluded, absent =
  included); the download engine carries it over on re-download. A missing
  settings file migrates the old opt-in model once: any `autoUpdate: true` →
  interval 1 h, every other install marked `false`.
- `src/currentsApi.ts` — the in-process handle other plugins get through
  PropertyValues as the well-known property **`currentsApi`** (contract
  version 1, documented in README "In-process API for other plugins";
  signalk-routeiq consumes it). `{ version: 1, providerId, findStations(lat,
lon, limit?), getTimeline(id, startIso, endIso, stepMinutes?) }`; both
  methods call the route handlers `handleStations` / `handleStationTimeline`
  (exported from `api.ts`, also behind `GET /stations` and
  `GET /stations/:id/timeline`) against a capturing response, so the results
  are the HTTP JSON by construction — never give them a separate code path.
  `invoke` passes each body through a JSON round-trip (undefined keys dropped,
  NaN → null, no references into plugin state): keep it, it IS the parity. A
  route error status rejects with `CurrentsApiError {status, body}`; a
  handler that returns without answering rejects with 500 (`invoke` guard: a
  sync handler must answer before it returns; an async one, such as
  `handleCoverage`, may return a promise and must answer before that promise
  settles). ONE
  frozen handle per plugin instance, reading `state` live and gated on the
  `running` flag (set as the LAST step of `start()`, so a start() that throws
  halfway never serves; cleared first thing in `stop()`), emitted
  ONCE right after `running` is set (an `onPropertyValues` callback runs
  synchronously and may call at once) (`currentsApiEmitted`, first `start()`): the server caps PropertyValues
  at 1000 values per name, so never emit on a data reload or a restart. Bump
  `CURRENTS_API_VERSION` (and document it) only for a change that would break
  a consumer; adding a method or a JSON field is not one.
- `src/currentsS100Api.ts` — the SEPARATE in-process handle for S-100, property
  **`tidalCurrentsS100`** (`S100_API_PROPERTY`, `apiVersion` 1): `{ apiVersion,
providerId, coverage(bbox, {quantity?}), s111(bbox, opts?), s104(bbox, opts?), onChange(listener) }`.
  `onChange` registers on the change hub (`src/changeEvents.ts`). `s104` calls the `s104InProcess` stub (lazy import of `s100S104Route.js`; options
  `{start?, end?, source?, verticalDatum?, res?, ifNoneMatch?, signal?}`, result `{notModified: true, etag, fileName}` |
  `{notModified: false, etag, fileName, size, source, layout: 'grid', dataCodingFormat: 2, verticalDatum, servedDatum,
  datumValidated, pipeTo, chunks, bytes, destroy}`; `datumValidated` comes from the route module, so this file imports no S-100 code). `coverage` calls `handleCoverage` (the api.ts stub: lazy import of `s100Coverage.js`,
  `running` re-check after it) through `invoke`, so the JSON is the HTTP JSON. `s111` calls the `s111InProcess` stub
  (lazy import of `s100S111Route.js`) and is additive (apiVersion stays 1); see `src/s100S111Route.ts`.
  Same lifecycle as `currentsApi`: ONE frozen object per plugin instance,
  gated on `running`, emitted once in `start()` after `currentsApi` (each emit
  in its own try/catch; a failed emit is retried on the next start). It must
  import NO S-100 runtime code and is deliberately not named `s100*` (the
  zero-cost test's S-100 module pattern; the test asserts it loads at start).
  The `Coverage*Dto`, `S111InProcess*` and `S104InProcess*` types live here. `currentsApi` has no S-100 methods.
- `src/changeEvents.ts` — S-100 change events, the ALWAYS-LOADED half (not named `s100*`, imports no S-100 code at load;
  the zero-cost tests cover it): `createChangeHub(state, isRunning)` = the listener registry (one registration per
  `subscribe`), `notify(reason)` (a counter read when nobody listens: no timer, no import), the debounce (500 ms after the
  last notify, 2 s max wait, unref'd timers armed only while a listener exists), serialized runs and the restart /
  stop lifecycle. `index.ts` calls `notify` from `onDataChanged` ('download' / 'delete'), the priority setters, and the
  `onReload` hooks of the GRIB, UTCEF and water-level loaders ('reload' = a change the plugin did not cause: dropped
  from an event that already has a manager reason). Events are `S100ChangeEvent`; the one event with `changes: []` is
  the 'restart' one when a start finds no data (it tells the consumer the new `instance`).
- `src/s100Events.ts` — the LAZY half, `await import`ed by the hub on its first run (only once someone listens):
  `loadLevel` (water-level holder read, failures logged once), `takeSnapshot` (`coverageSnapshot` in `s100Coverage.ts`:
  box-independent, no node counting, etag = the `/coverage` etag), `diffSnapshots` (added / updated / removed / reranked;
  rerank = relative place among the entries both snapshots have) and `unionExtent`.
- `src/sseAdmission.ts` — `createSseAdmission`: the SSE viewer cap (`MAX_PUBLIC_SSE_CLIENTS`, admins unlimited) with ONE
  counter shared by `/downloads/events` (managerApi.ts) and `/s100/events` (api.ts, `registerS100Routes`).
- `src/s100S111Route.ts` — `GET /s111` and the in-process `s111()`: ONE core `runS111(state, query, {ifNoneMatch?,
signal?, isRunning?})` → `{kind:'error', status, body, retryAfterSec?}` | `{kind:'notModified', etag, fileName}` |
  `{kind:'file', etag, fileName, size, reader, source, layout, dataCodingFormat, depth}` (throws `AbortError` when the
  request is gone); the two adapters are thin, so answers are identical by construction. Loaded only by the `api.ts` stubs
  `handleS111` / `s111InProcess` (dynamic import, on the first call; the module name matches the zero-cost test's
  `s100[A-Za-z0-9]*`). **Order of checks**: stopped (503 `{error: '<provider> is not running'}`) -> `parseS111Query` (400; a
  RangeError from the clock is a 500) -> `s100WriterAvailable()` (501 with the reason) -> `noCurrentData` (503, same rule and
  message as /coverage, shared from s100Coverage.ts) -> `s111Contributing` (400 / 404) -> `s111Etag` + `s111FileName` ->
  `ifNoneMatch` (304: ETag + Cache-Control, no body, nothing generated) -> the queue. **Queue / pool wiring**: ONE
  module-level `createGenerationQueue` (maxQueued 4, `maxWaiters` 32 per entry: a further joiner gets `QueueFullError` -> 503 + Retry-After, `onError` = `console.warn` with the `[signalk-tidal-currents]`
  prefix) keyed by the ETag, `fanOut` = `shared.open()` wrapped with the metadata, `dispose` = `shared.close()`;
  ONE module-level `createAnswerPool()`; both are created on the first request, with no timer beyond the unref'd 60 s idle drops of the pool and the writer child. A 413
  also goes through the queue (its probes cost CPU). **The job** (one at a time): recompute the resolve ctx,
  `s111Contributing(state, req, ctx)` and the ETag in ONE synchronous block (`alias(newEtag)` when it changed; the answer
  carries the recomputed ETag), sample from THAT ctx (`ctx` option of both samplers, so ETag and bytes come from one
  snapshot), `data.issued = s111Issued(...)`, `writeS111Shared(data, {signal})`, lease released in a `finally`. Its signal
  aborts sampling and kills the writer child, so an abandoned generation stops promptly. Every waiter derives its OWN
  `fileName` from the job's `depths` (waiters of one run may have defaulted the window differently). **Error mapping** (`mapS111Failure`):
  `S100BudgetError` -> 413 `{error, values, budget, steps?, suggestion: {res?, end?, step?}, bound?}` (stride -> `res`,
  end ms -> ISO date-time, stepMs -> ISO duration via `isoDuration`; `suggestion` always present, `bound` only when
  non-empty); `S100NoDataError` (a `S100RequestError` subclass both samplers throw for no data / no nodes / no values,
  same messages) -> 404; other `S100RequestError` -> 400; `S100UnavailableError` -> 501; `QueueFullError` -> 503
  `{error, retryAfterSec}` + `Retry-After`; `AbortError` -> rethrown (HTTP: nothing is sent; in-process: rejects);
  anything else -> 500 `{error: 's111 unavailable'}`, the cause logged (never in the body). **HTTP**: `registerS100Routes`
  (plugin router only, behind `router.access('readonly')`, never the `/signalk/v2/api/currents` mount) gives 503 while
  stopped before the stub; 200 headers `Content-Type: application/x-hdf5`, `Content-Length`, weak `ETag`,
  `Content-Disposition: attachment; filename=...`, `Cache-Control: no-cache, no-transform` (also on 304 and HEAD: `compression` skips no-transform responses, and it does not forward write callbacks when it compresses, which `pipeS100Stream` needs), body by `pipeS100Stream` (only `write(chunk, cb)` / `end(cb)`; callers must bypass wrappers that drop callbacks); HEAD answers the 200 headers (no Content-Length) after the ETag / 304 step without generating, but both the 304 and the HEAD shortcut first run a plan-only pre-check (`precheckS111Grid` / `precheckS111Stations`: empty plan is 404, over budget falls through to the queue and its 413; ownership-dependent emptiness is not known cheaply); `*` in `If-None-Match` is a wildcard only as the whole trimmed value; probe mode stores no per-step views; a waiter whose `If-None-Match` matches the ETag the job finally produced gets a 304 (its reader destroyed); `pipeS100Stream(stream, dest, signal?)` rejects with an AbortError on abort even during the last write and never ends the destination; the writer delays a job's rejection until its input-file write settled (the caller's pooled arrays may be refilled after a rejection); `handleS111` skips the handler if the client closed during the lazy import; UTCEF, GRIB and legacy sources also reload at the next check when the directory/files no longer look as they did when the load started; UTCEF and GRIB files that change while they are read are re-statted after the read (re-read once, then skipped with a `retry` flag kept apart from the directory signature, so the source reloads at the next check; the legacy harmonics loader, which has no periodic re-check, still returns the last bytes read with `loadedSig` = `unstable:<sig>`: never a real signature, ignored for `issued`);
  `res.setTimeout(5 min)` is an IDLE timeout (no byte for 5 min, a generation wait included; not a deadline) and destroys the response; `res.on('close')` BEFORE the answer aborts that waiter (the queue
  detaches it, the last one aborts the generation), DURING streaming destroys only that reader (`req.on('close')` is not
  used: since Node 16 it fires when the request is read, not when the connection drops). `Req` / `Res` gained optional
  `headers`, `setHeader`, `setTimeout`, `on('close')`, `end`, `destroy`, `writableFinished`. **In-process**
  `s111(bbox, {start?, end?, step?, source?, layout?, depth?, res?, ifNoneMatch?, signal?})` maps to the same query strings
  (bbox `w,s,e,n`; `depth` / `res` numbers are formatted without exponent notation, non-finite gives 400) and resolves `{notModified: true,
etag, fileName}` or `{notModified: false, etag, fileName, size, source, layout, dataCodingFormat, depth, pipeTo(w),
chunks(), bytes(), destroy()}`; the body is consumed ONCE (a second consume rejects / throws), `chunks()` are views on
  one reused buffer, `bytes()` is one exact-size copy; an unread body is dropped by the writer's stall guard after 60 s,
  so call `destroy()` (consuming after the drop rejects with a plain `Error`). A caller abort ends an unfinished body with an `AbortError` (`S100FileStream.abort`; `pipeS100Stream` never ends the destination on a short file). Errors reject `CurrentsApiError(status, body)`; an aborted `signal` rejects `AbortError` and
  destroys the reader. **Plugin stop**: new calls answer 503 (both adapters; the core re-checks after the writer
  availability await and again in the job); an in-flight generation is not cancelled by stop (no static import in
  index.ts to do it): it finishes, or is aborted when its clients leave. `s111Stats()` exposes queue / pool / counters
  to tests (it is `generationStats` of `s100Generation.ts`: the numbers cover both routes). Refactor (8c, no behaviour
  change): the queue, the answer pool, the failure mapping (`mapGenerationFailure(e, tag)`, `S100Reject`) and the stats
  moved to `s100Generation.ts`; the HTTP streaming adapter (`serveStreamRequest`), the in-process outcome / body helpers
  (`inProcessOutcome`, `inProcessBody`) and `plainDecimal` to `s100Http.ts`; this module keeps the `/s111` core, job and
  query mapping, and re-exports `plainDecimal` / `S111_RESPONSE_TIMEOUT_MS`.
- `src/s100Generation.ts` — the generation machinery `/s111` and `/s104` SHARE: ONE queue (one generation at a time across
  both routes; `runGeneration(key, job, signal)`), ONE answer pool (`thePool()`, one 32 MiB slab), `generationStats()`,
  `S100Reject` and `mapGenerationFailure`. Lazy, module state created on first use, no timers beyond the unref'd ones of
  the queue and pool.
- `src/s100Http.ts` — shared adapters: `serveStreamRequest(tag, req, res, run)` (200 / 304 / HEAD / errors, idle socket
  timeout, client-close handling, `pipeS100Stream`), `inProcessOutcome` / `inProcessBody` and `plainDecimal` / `plainOrBad`.
- `src/s100S104.ts` — the pure pieces of `/s104`: `parseS104Query` (bbox, start, end, res, source, layout `grid` only,
  `verticalDatum` non-negative integer, `step` (at most a day) for harmonic series; `depth` is a 400), `s104Contributing(data, req, isCurrentSource?)`
  (ONE function for the 304 / HEAD shortcut, the file name and the job: merged = first group of `waterLevelGroups` with a
  value in the box AND window, or the `verticalDatum` group; series = exactly the group's CONTRIBUTING series (a valued own node in the box and window, the group-choice predicate; only they shadow, so a chosen group yields values unless the request is over budget, which answers 413); explicit =
  400 unknown / current source / not eligible (exactly `notEligibleReason`) / datum mismatch / `step` with a forecast, 404 no value),
  `s104Etag` (weak `W/"s104-<20 hex>"`: `S104_SCHEMA`, versions, precision, budget, step cap, group code, order of groups
  and of the group's series, the request, the contributing ids, `waterLevelSourceEtag` of every EXAMINED series = the chosen group plus the groups ranked before it: a changed file can flip a non-contributor), `s104FileName`
  (`S104_tidal-currents_grid_<datum>_<source>_<hash8>.h5`, defaulted window left out), `s104Issued`.
- `src/s100SampleLevel.ts` — `sampleS104Grid(req, opts)` -> `S104Data`, `precheckS104Grid`, `levelHasValueInBoxWindow`,
  `levelCellMask`, `levelClaimedByHigher` (the naive ownership definition the tests compare with, applied to the contributing higher series). Plans reuse
  `columnRuns` / `rowIndexes` / `windowIndexes` and the budget helpers (`shapesFit`, `suggestBounds`, `verifySuggestion`)
  of `s100Sample.ts`, so `/s104` boxes, strides, windows and 413 suggestions mean what they mean for `/s111`. Values come
  straight from the slot arrays. Ownership (merged only, by contributing series only: the route passes just those): the cell mask (bit 0 some corner defined in some slot, bit 1 all
  corners in every slot) is a module-level `WeakMap` keyed by the `LevelSeries` (freed with the data, no other cache);
  claims per range key, partially defined cells re-checked per step with `waterLevelSeriesSample`.
  The same per-series cache holds a per-node "valued in any slot" byte array: `levelHasValueInBoxWindow` skips unvalued
  nodes with one read, and answers `true` without scanning when the plan is over budget / step cap (an empty over-budget
  request is a 413, as in `/s111`, not a 404). Both arrays are built in blocks that yield (`prepareLevelSeries` before the
  synchronous contributor block of the route; the sampler's `turn` for the cell mask); the sync wrappers only serve tests.
- `src/s100S104Route.ts` — `GET`/`HEAD /s104` and the in-process `s104()`: `runS104(state, query, opts)` mirrors `runS111`
  (same outcome kinds). Order: stopped 503 -> parse 400 -> writer 501 -> `state.waterLevel?.get()` null = 503 `no
  water-level data loaded` (independent of current data; a throwing load = 500 `s104 unavailable`, logged) -> re-check
  running -> `s104Contributing` (400 / 404) -> ETag + file name -> 304 / HEAD (plan-only pre-check) -> the shared queue
  (503 + Retry-After when full). The job reloads the data (`holder.get()`) and recomputes group, series and ETag in one
  synchronous block (alias when the ETag changed), samples, sets `issued` (newest loaded mtime), `writeS104Shared`,
  releases the pool lease in a `finally`. Loaded only by the `api.ts` stubs `handleS104` / `s104InProcess`.
- `src/s100S104Levels.ts` — the in-process `s104Levels(points, start, end, opts?)`: water levels at <= 400 points as JSON, no
  file, no writer, queue or pool (it imports none of them directly; the test pins the direct imports only). One snapshot (`holder.get()` captured at entry;
  stop/restart = 503), ONE datum group (`verticalDatum`, else the first group in which a point gets a source), per point ONE
  source: the first series whose nearest VALUED cell corner has a value after ownership (`levelClaimedByHigher` at the node,
  as `/s104`, which holds for a `/s104` box covering the group's contributing series; only series with a window slot and a valued node shadow). `step` as `/s104`. Heights rounded as the writer (`S104_PRECISION`); > 1000 distinct times = 413 with a re-computed
  `suggestion.end`; ETag `s104l-<hex20>` over the `/coverage` source ETags of the examined series; time-sliced
  (`S100_DEFAULT_YIELD_MS`, then `setImmediate`). Stub `s104LevelsInProcess` in `api.ts`; `capabilities` (deep-frozen) on the
  handle announces additive options/fields, `apiVersion` stays 1.
- `src/api.ts` — REST routes, express-free (`RouterLike` shim). Mounted at
  `/plugins/signalk-tidal-currents` (via `registerWithRouter`) **and**
  `/signalk/v2/api/currents` (via an app.get prefix shim in `start()`).
  `resolveVector()`, `/vector`, `/timeline` (one `resolveAt` per sample, so
  windows past the GRIB horizon degrade to the other sources) and `/grid` all
  go through `resolve.ts`. Station endpoints (`/stations`,
  `/stations/:id[/timeline]`) serve **both** harmonics and UTCEF stations,
  and all three answer 503 (never 404) while neither is loaded
  (`rejectWithoutStationData`, checked before any parameter).
  `speedKn` is signed for legacy station samples, a magnitude for UTCEF and
  GRIB samples. Every resolved answer is tagged `source` (`grib` | `utcef` |
  `station`): `/vector` top-level, `/timeline` per sample, `/grid` per point —
  so a client can explain the step at the GRIB edge (`last + slack`), where a
  forced field hands over to an astronomical-only one. `/stations?bbox=w,s,e,n` (vs. the nearest-N
  `?latitude=&longitude=` form) returns the current stations inside a
  viewport (gathered through the cell index), thinned to `maxPoints` (default
  500, max 5000; legacy alias `limit`) via `thinByCellLadder()`. All count
  params (`limit`/`maxPoints`, incl. `/grid`) go through `parseLimit`:
  missing/NaN → default, `0` → the cap, negative → 400. Thinning is a stable
  spatial cell ladder (`CELL_LADDER_DEG`, fine→coarse) keeping ONE
  representative (nearest the cell centre) per occupied cell at the finest
  level whose occupancy fits. Cells are aligned to the **global origin**, not
  the bbox, so which stations survive depends only on where they are.
  **`/grid?bbox=…` has three rules** (`gridPoints`):
  1. _Single resolver._ `/grid` only chooses candidate positions (lattice
     nodes, in-view stations); every one is decided by `resolveAt`/`claimAt`.
     It never probes GRIB/UTCEF/legacy itself, so each point equals `/vector`
     at its coordinates — with two exceptions: by default `/grid` excludes
     legacy harmonic stations while `/vector` includes them, so the two can
     pick different sources at the same position (`stations=1` opts them in);
     and with `stations=1` a legacy station's `speedKn` is a magnitude in
     `/grid` while `/vector` keeps its sign.
  2. _Series model._ A lattice belongs to a grid geometry; a GRIB answer from
     another grid is dropped (that grid's own lattice shows it), a station
     answer is emitted as that station's vector (`stationId`) — but only at
     sea: where that grid has a value at the node in ANY slot
     (`gribSeriesDefinedAt`, cell mask + coastline sampling; any GRIB layer of
     the request on that grid counts, so a stack file-subset series does too).
     The coastline scan's result is memoized per series (WeakMap) keyed by the
     node's `posKey` (a hit needs the exact same lat/lon) — bounded by the
     grid's nodes, so no cap.
     The test is **time-independent**: past the GRIB range sea nodes keep the
     station fill. Land nodes are dropped: the resolver falls through to the
     nearest station there, and painting that vector on the lattice puts
     arrows over land (the station shows at its own position).
  3. _Geometry-only stride._ Per grid, a power-of-two base stride from the
     bbox size and the grid's cell size alone (`baseStride`), nodes = the
     grid's own (i, j) multiples of the stride from index 0 (lattices nest).
     An all-longitude grid can give two index windows (`gribLatticeWindows`:
     the box crosses its first/last column) sharing one base stride,
     without a meridian in both.
     Station winners are counted first — in-view stations are gathered as
     array positions through the cell index (`inBboxRanks`, unsorted), read
     from the `ownWin` array (`resolve.ts`) and only the time-dependent ones go
     through `claimAt`; winners live in parallel typed arrays (zoomed out with
     nothing covering them, ~200k stations all win: per-station objects there
     cost hundreds of MB of transient RSS), are thinned by index
     (`thinIndicesByCellLadder`, typed-array cell table — same selection as the
     object version) and only the survivors (<= `maxPoints`) re-derive their
     claim for sampling. Station points are therefore in thinning order, not
     station-array order. The
     fill level is the densest `max(1, base / 2^k)` with candidates + winners
     ≤ `maxPoints` (index arithmetic, one resolve pass, no trial passes).
     Total ≤ `maxPoints` by construction. No content-dependent heuristics.
     With no GRIB grid reaching the bbox there is no lattice: `/grid` returns
     only the in-view station winners (UTCEF; legacy with `stations=1`), each
     at its own position.
- `src/index.ts` — plugin entry. Publishes `environment.current` deltas
  (v1 data model) via `resolveVector` (GRIB not distance-limited;
  stations within `stationReachKm(state)`, i.e. `maxStationDistanceKm`
  capped at 50 km — the same reach as REST and `/grid`). Both **named and default
  exports** must point to `pluginConstructor` — Signal K's
  `importOrRequire()` returns `module.default` for ESM.

## File format cheat sheet

- IDX station line: `<type><zone> <lon> <lat> <TZH>:<TZM> <name>` where
  type ∈ `T` (tide ref), `t` (tide sub), `C` (current ref), `c` (current
  sub); `U/u` are legacy aliases of `C/c`.
- Current subordinate offsets line:
  `^<floodOffMin> <floodMpy> <floodAdd> <ebbOffMin> <ebbMpy> <ebbAdd>
<staId> <floodDir> <ebbDir> <refFileNum> <reference name>`
  (multiplier `0` means `1.0`; dir > 360 means unusable).
- HARMONIC: constituent speed table → equilibrium args per year → node
  factors per year (`*END*`-terminated) → station records
  (`name / meridian / datum+units / constituent rows`). Units `knots` ⇒
  current station.
- GRIB2 currents: discipline 10, category 1; params 0=dir(TOWARD),
  1=speed, 2=u, 3=v; surface type 1 or 160 (depth, shallowest wins).
  Longitudes stored 0–360; lat/lon in 1e-6°; scan flag 0x40 = south→north.

## Testing & validation

- Unit tests use the **synthetic fixture** in `test/fixtures/` (no
  provenance issues) — keep it synthetic; do not commit real harmonic data.
- GRIB2 tests are fully synthetic: `test/grib2-testutil.ts` is an
  independent encoder (simple packing + section builders); complex-packing
  tests hand-assemble the bit-level section 5/7 layouts. The decoder was
  additionally cross-validated (not in CI) against eccodes on a real NCEP
  GFS subset re-encoded as grid_complex and
  grid_complex_spatial_differencing — exact value match within packing
  quantization.
- Real-data integration test (`test/opencpn-data.test.ts`) uses the
  `HARMONICS_NO_US(.IDX)` pair from the OpenCPN repository. It is
  **downloaded on demand** into the gitignored `test/data-opencpn/` cache
  and the test **skips when offline**. The files are _not_ vendored into
  this repo: they carry no explicit license (derived from XTide harmonic
  data whose non-US portions were withdrawn over licensing; OpenCPN ships
  them under its GPL umbrella), so redistribution inside this Apache-2.0
  project is not safely possible.
- The prediction engine was validated against signalk-tides (independent
  Neaps/TICON implementation): HW/LW times for a Dutch reference station
  agreed within ±12 minutes over a full day.

## Before committing

- Run `npm pack --dry-run` and check the "Tarball Contents" listing before
  creating a commit that touches `package.json` `files`, adds new
  root-level assets (README/CHANGELOG/img/…), or changes what should ship.
  Catches the class of bug where a published tarball is missing something
  the App Store needs (README images, CHANGELOG.md) — cheaper to catch
  here than after a broken publish.

## Publishing

- npm keywords `signalk-node-server-plugin` + `signalk-category-*` make it
  appear in the Signal K AppStore; `signalk.displayName`/`appIcon` control
  presentation. Publishing to npm is done by CI, not locally — see
  [Release flow](#release-flow--npm-and-github-releases-must-stay-in-sync).
- **App Store README rendering**: raw HTML is NOT rendered (no rehype-raw)
  — use pure Markdown only. Relative image paths in `![…](…)` syntax are
  rewritten to `unpkg.com/<pkg>@<version>/<path>`, so referenced images
  must be inside the published tarball (`files`).
- **App Store Changelog tab**: prefers GitHub Releases (public
  `releases.atom` of the repo in package.json); falls back to
  `CHANGELOG.md` at the package root fetched from unpkg. Keep
  `CHANGELOG.md` updated per release and listed in `files`; creating a
  GitHub Release per version gives the nicest result.
- **Never bundle harmonic data files** — provenance/licensing varies.

### Release flow — npm and GitHub Releases must stay in sync

Day-to-day commits land on `main` without touching `version` or
`CHANGELOG.md` — those two only move together, at the moment of an
actual release. Every published npm version needs a matching GitHub
Release (same version number), because the App Store Changelog tab
prefers GitHub Releases over `CHANGELOG.md` — a gap between them means
the tab shows the wrong (or no) notes for the latest version.

**Publishing the GitHub Release IS the npm publish.**
`.github/workflows/publish-npm.yml` runs on `release: published`, checks
that the tag equals `v` + `package.json` `version`, builds and runs
`npm publish --provenance` via npm Trusted Publishing (OIDC, no token).
So npm and GitHub stay in sync by construction. **Never run `npm publish`
locally** (and don't ask the user to): this machine has no npm login, a
local publish ships without provenance, and the workflow then fails with
"cannot publish over the previously published version". When ready to cut
a release:

1. Add a section to `CHANGELOG.md` for the new version (this is also the
   source text for the release notes — keep them identical).
2. Bump `version` in `package.json` (+ `package-lock.json`:
   `npm version X.Y.Z --no-git-tag-version`).
3. Run the [Before committing](#before-committing) check, then commit
   (`release: vX.Y.Z`) and push to `main`.
4. Tag that commit and create the GitHub Release for the **same version**,
   using the matching CHANGELOG section as the release body:
   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z
   gh release create vX.Y.Z --title "vX.Y.Z" --verify-tag --notes-file <(sed -n '/## X.Y.Z/,/## /p' CHANGELOG.md | sed '1d;$d')
   ```
   (or paste the section manually into `gh release create --notes` /
   the GitHub UI — the `sed` one-liner is a convenience, not a requirement).
5. Check that the "Publish to npm" run succeeded and
   `npm view signalk-tidal-currents version` shows the new version. If the
   run fails on the version check, fix `package.json`, delete the release
   and tag, and redo step 4.

- Version numbering: small features and fixes go out as a patch bump
  (e.g. 0.6.2 → 0.6.3); ask before a minor/major bump.

## Roadmap notes

- `.tcd` (libtcd binary) support requires porting libtcd's bit-unpacking —
  the format is public domain (spec: Depner, OAML TCD, 2003); do NOT copy
  OpenCPN's GPLv2 `tcds_binary_harmonic.cpp`.
- signalk-routeiq integration: its `FlowField` provider interface consumes
  `GET /vector`-style samples; a `StationFlowField` there should prefer this
  plugin's stations and fall back to its height-gradient estimate.
