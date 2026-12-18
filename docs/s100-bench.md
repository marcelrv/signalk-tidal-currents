# S-100 benchmark gate

Numbers for the "No cost for users who do not use S-100" gate in
[s100-design.md](s100-design.md). Every S-100 subproject reruns the bench and
must stay within noise of the baseline below.

## How to rerun

```
npm run bench
```

Not part of CI. It builds a synthetic world (200k UTCEF stations, a global
0.25 degree GRIB with a land mask, 20 orphan GRIB datasets in the stack),
then prints (1) the plugin footprint after `start()` on an empty data dir
(measured first, before the fixtures exist) and (2) per-request timings for
`/vector`, `/timeline`, `/grid` and `/stations?bbox` over a 48-step time
sweep. RSS and heap are read after a forced GC (`--expose-gc`, set by the
script). Run it twice and compare: run-to-run noise on the dev server is
about 1-3% on the means; RSS deltas on the first big request (`/grid`
Europe, `/stations` Europe) are index builds and dominate their rows.

Note: the GRIB fixture now has slots every 6 h from 0 to 72 h (it had only
0/6/12 h, so most of the 48 h sweep and the 24 h timelines fell past the GRIB
horizon and measured the fallback path), and the GRIB cases fail the run when
an answer does not come from GRIB. The GRIB rows in the tables below predate
this fix and are not comparable (a rerun without `--expose-gc` gave about 0.2
ms for `/vector` and 0.3 ms for the GRIB timeline); rerun `npm run bench` for
a new baseline.

## Machines

| machine      | CPU                                      | RAM    | OS            | node     |
| ------------ | ---------------------------------------- | ------ | ------------- | -------- |
| dev server   | AMD Ryzen 7 PRO 8845HS (8 cores/16 thr.) | 15 GiB | Linux 6.8 x64 | v24.24.0 |
| Raspberry Pi | **still to be run**                      |        |               |          |

## Baseline (before any S-100 change), dev server

Commit: `test(bench)` (bench extended; no `src/` change yet). Two runs.

Plugin footprint: see "Plugin footprint (child process)" below. The first
baseline measured it in-process (module load was not in the delta); that
method is replaced by the child-process one, and the old numbers are dropped.

Requests (mean ms over 48 steps; run 1 / run 2):

| request                                     | points | mean ms       | median ms     | max ms         |
| ------------------------------------------- | ------ | ------------- | ------------- | -------------- |
| /vector harbour (UTCEF cluster)             | 1      | 0.67 / 0.68   | 0.70 / 0.70   | 2.36 / 2.40    |
| /vector open sea (GRIB)                     | 1      | 0.22 / 0.21   | 0.20 / 0.20   | 0.39 / 0.37    |
| /timeline harbour, 24 h step 10 min         | 145    | 62.52 / 62.89 | 67.09 / 67.49 | 72.02 / 71.84  |
| /timeline open sea (GRIB), 24 h step 10 min | 145    | 1.83 / 1.88   | 1.89 / 1.93   | 1.96 / 2.46    |
| /grid Europe (zoomed out), maxPoints 500    | 295    | 29.27 / 28.77 | 29.03 / 29.44 | 172.7 / 163.86 |
| /grid harbour (zoomed in), maxPoints 2000   | 1214   | 7.46 / 7.51   | 9.71 / 9.67   | 10.98 / 11.47  |
| /grid world, maxPoints 500                  | 368    | 11.66 / 11.47 | 13.94 / 13.75 | 16.51 / 15.06  |
| /stations?bbox Europe, maxPoints 500        | 368    | 47.17 / 47.76 | 45.91 / 45.46 | 81.39 / 81.07  |
| /stations?bbox harbour, maxPoints 2000      | 1202   | 1.86 / 1.91   | 1.75 / 1.78   | 3.24 / 3.56    |

RSS after loading the fixtures: 965.8 / 972.0 MB. RSS deltas per request
(first sweep): `/grid` Europe about +75 MB, `/stations` Europe about +455 MB
(one-off index builds; the second sweep adds about 0-3 MB); all other rows
within a few MB.

## After subproject 1 (`Layer.datasetId`), dev server

Same machine and node. Three runs; the box had other load during them
(load average 1-3), so the later runs are noisier. Means over 48 steps in ms,
run 1 / run 3 (baseline run 1 / run 2 in brackets):

| request                                     | mean ms (after) | mean ms (baseline) |
| ------------------------------------------- | --------------- | ------------------ |
| /vector harbour (UTCEF cluster)             | 0.66 / 0.78     | 0.67 / 0.68        |
| /vector open sea (GRIB)                     | 0.24 / 0.25     | 0.22 / 0.21        |
| /timeline harbour, 24 h step 10 min         | 64.23 / 68.04   | 62.52 / 62.89      |
| /timeline open sea (GRIB), 24 h step 10 min | 1.90 / 1.88     | 1.83 / 1.88        |
| /grid Europe, maxPoints 500                 | 30.14 / 29.31   | 29.27 / 28.77      |
| /grid harbour, maxPoints 2000               | 7.71 / 7.70     | 7.46 / 7.51        |
| /grid world, maxPoints 500                  | 11.62 / 11.39   | 11.66 / 11.47      |
| /stations?bbox Europe, maxPoints 500        | 46.23 / 46.58   | 47.17 / 47.76      |
| /stations?bbox harbour, maxPoints 2000      | 2.24 / 2.01     | 1.86 / 1.91        |

The change adds one string field per layer, set when the layer list is built;
`claimAt` / `resolveAt` do not read it, so the hot path has no new work. The
differences above (at most about 3-8% on the longest requests) are inside
the run-to-run noise seen while the machine was shared; the `/grid`,
`/vector` and `/stations` rows do not move.

## Plugin footprint (child process)

`test/bench-footprint.ts`, started by `npm run bench` in its own node process
(`--expose-gc`), so module load is inside the numbers. Steps: GC and read
RSS/heap before requiring `dist/index.js`; require, construct the plugin and
call `registerWithRouter` with a stub router (after load); `start()` with the
default config (deltas on, unroutable catalog URL) on an empty data dir, wait
1.5 s for the fire-and-forget work, GC (after start); then wait out the
auto-download boot tick (`AUTO_DOWNLOAD_BOOT_DELAY_MS`, 10 s, plus 2 s margin)
and GC again (after boot tick), because that tick is the first run of the
auto-download code. Mock app has `get`,
`emitPropertyValue`, `getSelfPath`, `getDataDirPath` and the status/message
hooks.

Dev server, three runs each (MB; start() 24-28 ms in all):

| code                                                | RSS before | RSS after load | RSS after start | heap before | heap after load | heap after start |
| --------------------------------------------------- | ---------- | -------------- | --------------- | ----------- | --------------- | ---------------- |
| baseline, `16113b8` (before any S-100 `src` change) | 48.2       | 62.8-63.0      | 67.7-68.2       | 4.20        | 6.55            | 8.44             |
| current branch (all four subprojects + fixes)       | 48.2-48.3  | 56.7-57.3      | 62.0-62.3       | 4.19        | 6.56            | 8.45             |

Heap is identical (8.44 vs 8.45 MB after start): the new modules
(`bbox`, `gribwaterlevel`) are not loaded at start. The RSS difference
between the two rows (about 6 MB lower on the branch) is not a code effect
we can explain from the heap; the two builds were compiled in different
directories, so treat RSS to within a few MB and rely on the heap column.
The Pi run is still to be done.

Full bench after these fixes (one run, quiet box): `/vector` 0.71 harbour and
0.22 sea; `/timeline` 62.7 harbour and 1.86 sea; `/grid` 29.9 Europe, 7.6
harbour, 11.4 world; `/stations?bbox` 46.2 Europe and 1.9 harbour: all back
at the baseline (the 3-8% in the table above was machine load).

Boot-tick snapshot (added later, one run, dev server): RSS 48.2 before, 57.07
after load, 62.26 after start, 62.26 after boot tick; heap 4.19, 6.56, 8.45,
8.45. Auto-download defaults to Off, so the boot tick returns at once; the
snapshot shows that the boot timer itself adds no cost by default. A user who
turns auto-download on will see the sweep's cost after the tick, which this
run does not cover.

## After subproject 4a (GRIB sampling engine), dev server

One run, quiet box. `src/s100Sample.ts` is not imported by `index.ts` or
`api.ts`; `resolve.ts` only gained an optional `td` argument on `claimAt`
(passed straight to the loop that already took it). Means over 48 steps in ms
(baseline run 1 / run 2 in brackets): `/vector` harbour 0.67 (0.67 / 0.68) and
sea 0.23 (0.22 / 0.21); `/timeline` harbour 63.17 (62.52 / 62.89) and sea 1.86
(1.83 / 1.88); `/grid` Europe 29.58 (29.27 / 28.77), harbour 7.57 (7.46 /
7.51), world 10.90 (11.66 / 11.47); `/stations?bbox` Europe 45.97 (47.17 /
47.76), harbour 1.88 (1.86 / 1.91). All inside run-to-run noise. Footprint:
RSS 48.2 / 56.95 / 62.34 / 62.34 MB (before, after load, after start, after
boot tick), heap 4.19 / 6.56 / 8.46 / 8.46 MB, `start()` 25.6 ms: unchanged.

## After subproject 6 (`/s111` endpoint), dev server

`npm run bench`, branch (`feat/s100-s111`) against its baseline (`origin/main` c334898 in a
second worktree), alternating, 6 runs each (two sets of 3). Median over the 6 runs of the per-run
mean and median, in ms. Same machine, Node v24.24.0.

| request                                     | baseline mean / median ms | branch mean / median ms |
| ------------------------------------------- | ------------------------- | ----------------------- |
| /vector harbour (UTCEF cluster)             | 0.225 / 0.18              | 0.235 / 0.185           |
| /vector open sea (GRIB)                     | 0.20 / 0.19               | 0.20 / 0.19             |
| /timeline harbour, 24 h step 10 min         | 0.465 / 0.455             | 0.43 / 0.355            |
| /timeline open sea (GRIB), 24 h step 10 min | 0.405 / 0.335             | 0.40 / 0.34             |
| /grid Europe (zoomed out), maxPoints 500    | 7.84 / 5.41               | 7.05 / 4.99             |
| /grid harbour (zoomed in), maxPoints 2000   | 0.515 / 0.40              | 0.50 / 0.40             |
| /grid world, maxPoints 500                  | 4.08 / 3.65               | 3.91 / 3.49             |
| /stations?bbox Europe, maxPoints 500        | 47.5 / 44.4               | 47.2 / 44.2             |
| /stations?bbox harbour, maxPoints 2000      | 2.08 / 1.88               | 2.12 / 1.91             |

**Verdict: within noise.** No row is slower beyond noise: the slower-looking ones (`/vector harbour`
+0.01 ms on 0.225) are one print step of the 0.01 ms columns. Several rows are faster on the branch, some by
more than a few percent (`/grid` Europe 7.84 to 7.05 ms, about -10 %; `/timeline` harbour 0.455 to 0.355 ms,
about -22 % on the second figure). The branch does not touch those paths, so these are run-to-run
variance, not a gain. The loaders and `resolve.ts` changed only by per-file load
signatures and a helper, `bbox.ts` by a refactor. The RSS deltas of the sweeps match too (e.g.
`/stations?bbox` Europe peak 531.9 against 532.2 MB).

**Plugin RSS after `start()`** (empty data dir), both run from a clean worktree: baseline 63.5 MB
(63.2-63.6), branch 64.0 MB (63.9-64.1), so +0.5 MB for the extra modules and the larger OpenAPI object
(JS heap after import 6.98 against 7.06 MB; `start()` 26 against 25 ms). Nothing S-100 loads at start (the
zero-cost loader-hook test pins it). A caution on method: a first set of runs with the branch in its own
long-lived worktree showed 70.2 MB against 63.6 MB. That +6.6 MB was not the code: the identical baseline
`dist/` run from the branch worktree reads 62.5 MB at import against 58.0 MB from its own, and the branch
`dist/` copied elsewhere reads 58.8 MB. The difference is about 5 MB more resident pages of the `node`
binary itself (Private_Clean of `/usr/bin/node` in `/proc/self/smaps`), depending on where the process is
started. Compare RSS only between identical locations.

**One real `/s111` answer near the budget** (dev server, synthetic data, in process):
`node --expose-gc scripts/s111-size-sim/measure-s111-e2e.mjs` (needs `dist-test/`, built by `npm test` or
`npm run bench`): one GRIB with 300 x 300 nodes at 0.01 degree and 40 hourly slots = 3.6 M values (budget
4 M), real writer child, `tidalCurrentsS100.s111()` then `bytes()`: 1.57 s for the first run (child cold),
then 1.29 and 1.23 s, file 4.9 MB (smooth synthetic data compresses far better than real fields, so it is
not a size figure). The Pi number stays open.

## Writer (subproject 5), dev server

Real `@dirkwa/s-100` 1.4.0 through `src/s100Writer.ts` (a forked child
process, data copied over IPC with `serialization: 'advanced'`), node
v24.24.0, same machine as above. An earlier version used a `worker_threads`
Worker; see "Why a child process" below.

### Sizes on real UTCEF predictions

Data: the real UTCEF datasets from router-data (`ptc_philippines_indonesia`,
`norkyst_norway_hd`), predicted with the plugin's own `utcefSampleAt`, 30 min
steps, one instance (`dataDynamicity` 2). Tool:
`scripts/s111-size-sim/measure-writer.mjs` (needs `npm run build` and
router-data next to the repo). Sizes in MB (1 MB = 10^6 bytes). Write ms is
main-thread wall time of the first call of that process, i.e. it **includes
the cold child start** (about 130 ms, see below). **Caveat:**
`utcefSampleAt` already rounds speed to 0.01 kn and direction to 0.1 degree,
so the "precision null" column is _not_ full-mantissa data; the truly
unrounded rows are in the next table.

| Area                        | layout   | nodes | steps | simulated (gzip+shuffle) | writer, default precision | writer, `precision: null` | first call ms | predict ms |
| --------------------------- | -------- | ----- | ----- | ------------------------ | ------------------------- | ------------------------- | ------------- | ---------- |
| Philippines 2°×2°, 7 d      | grid     | 1,089 | 337   | 2.6                      | 1.80                      | 1.99                      | 382           | 173        |
| Philippines 4°×4°, 7 d      | grid     | 4,225 | 337   | 5.7                      | 3.66                      | 4.32                      | 867           | 676        |
| Philippines 4°×4°, 7 d      | stations | 2,535 | 337   | 4.7                      | 3.23                      | 3.87                      | 646           | 628        |
| Philippines 4°×4°, 3 d      | grid     | 4,225 | 145   | 2.4                      | 1.57                      | 1.86                      | 430           | 268        |
| Norway 5-7°E, 60-62°N, 7 d  | stations | 1,516 | 337   | (6.3 for 2,905 stations) | 2.47                      | 2.85                      | 474           | 496        |
| Norway 9-11°E, 63-65°N, 7 d | stations | 1,706 | 337   | (6.3 for 2,905 stations) | 2.73                      | 3.18                      | 467           | 682        |

The grid layout writes every lattice node (4,225, FILL where no station),
which is why grid > stations in size; the simulation's grid number did the
same. The Norway boxes are not the one used for the simulation (its bbox was
not recorded; 2,905 stations there against 1,516 and 1,706 here), so
compare per station: 2.17 KB in the simulation, 1.63 and 1.60 KB with the
writer.

### Sizes on full-mantissa synthetic data

`scripts/s111-size-sim/measure-writer-synthetic.mjs`: smooth tidal-like u/v
fields, float32 with all mantissa bits, so rounding has real work to do.
Row 1 has the shape of the Philippines 4°×4° stations box (2,535 × 337).
Row 2 is a GRIB-like grid (160 × 120 nodes, 73 hourly steps, 30 % land as
NaN).

| data                             | writer, default precision | writer, `precision: null` | write ms (warm, default / null) |
| -------------------------------- | ------------------------- | ------------------------- | ------------------------------- |
| 2,535 stations × 337 steps       | 3.49                      | 7.11                      | 421-432 / 361-374               |
| GRIB-like grid 19,200 × 73 steps | 3.73                      | 7.70                      | 587-593 / 460-465               |

An independent run of the same stations shape (reviewer, other synthetic
field) gave 3.96 MB default and 7.22 MB unrounded, against 6.27 MB for raw
deflate-6 and 5.44 MB for deflate-6 + shuffle: the writer's rounding is what
beats the simulation's shuffle, and the default precision roughly halves
full-mantissa data.

### Findings

- The real writer is smaller than the simulation on every real-data row
  (0.62-0.75 of it) even without shuffle, because of the rounding. The
  design table's "Areas" figures (2.6 / 5.7 / 4.7 / 2.4 / 6.3 MB) are
  therefore conservative. On data that is already rounded (UTCEF), the
  writer's rounding saves 13-17 %; on full-mantissa data about 50 %.
- Write time is 0.2-0.6 s warm for 2-4 MB files, the same order as
  prediction. It runs in the child, so the plugin's event loop is not blocked.
- **Spawn time (cold):** the first call, with a 2-node, 1-step file, takes
  129-135 ms: `fork` + Node start-up + loading
  `@dirkwa/s-100` and h5wasm + the warm-up write. A warm call takes 3 ms. After
  an idle kill a new child costs the same again.
- **Still open:** armv7 / Raspberry Pi verification (h5wasm on 32-bit ARM,
  cold start, write time for the budget). Expect the 5-10x slowdown assumed
  in the design for time; WASM memory on armv7 is the risk.

### Memory in the plugin process

Requirement: the S-100 feature must have no significant memory impact on the
plugin. What matters is the RSS of the PLUGIN process after a request, not of
the child (which is killed when idle and takes its WASM heap with it).

**What was tried, in order** (each number: plugin RSS growth after a few jobs,
against a control without a writer):

| data path between plugin and child                                      | left behind in the plugin                |
| ----------------------------------------------------------------------- | ---------------------------------------- |
| worker thread, arrays transferred                                       | +40-45 MB (never returned)               |
| fork, one IPC message each way (job 11 MB, file 4-5 MB)                 | +110 MB (reviewer)                       |
| fork, small IPC messages, one time step each                            | +30 MB                                   |
| fork, raw pipe for the data (result read in 80 reads of 64 KB per file) | +30-45 MB (reviewer, fresh data per job) |
| fork, temp files, result read through one reused 64 KB buffer           | +2-20 MB (below)                         |

IPC and pipe traffic leaves freed memory in the receiving and sending process:
big messages raise glibc's dynamic mmap threshold, many small buffers are
garbage that V8 frees late and glibc keeps as a high-water mark. A new buffer
per file read left +20, `createReadStream` +16-19 (reviewer). Reusing one
buffer is what helps, so the data now goes through files:
the parent writes the job's arrays to `in.bin` straight from the sampler's
typed-array views (`FileHandle.write`, no copy, no serializer), the child
writes `out.bin`, and `writeS111Stream` reads it with `FileHandle.read` into
one 64 KB buffer. The plugin never changes V8 flags or forces a GC.

**Measured** (re-measured for subproject 6 on the dev server, Node v24.24.0, Linux x64 glibc;
`npm run build`, then `node --expose-gc scripts/s111-size-sim/measure-writer-memory.mjs`, and the same
with `MALLOC_MMAP_THRESHOLD_=131072` in the environment; a single row:
`node --expose-gc scripts/s111-size-sim/measure-writer-memory.mjs pool 5`).
A fresh process per row. Each job builds a FRESH sampler-style answer (65 × 65
grid, 337 steps, speeds and directions as views on one new shared buffer each,
11 MB), writes it (3.8 MB file at the default precision) and drops it; one
cycle = 3 jobs (a burst), then the child is killed (and, in `pool`, the pool's idle
drop is fired, as 60 s without a request would); after the last cycle a forced GC (in the
measuring script only), a 3 s wait, then RSS. "stream" reads the chunks and
discards them; "concat" is `writeS111File`; "control" builds and drops the same
answers without a writer; "pool" is "stream" with the answer arrays leased from
`createAnswerPool()` and released after every job, as the endpoint does. RSS in MB,
before = 55 in every row. "peak" is the highest RSS seen by a 20 ms interval sampler
(a sampled peak, not a true high-water mark). The control loop never yields to the timer,
so its rows have no measured peak ("—"); their "after" values are valid.

| mode    | cycles | default malloc: peak / after | `MALLOC_MMAP_THRESHOLD_=131072`: peak / after |
| ------- | ------ | ---------------------------- | --------------------------------------------- |
| control | 1      | — / 63                       | — / 63                                        |
| control | 5      | — / 64                       | — / 63                                        |
| control | 20     | — / 140                      | — / 64                                        |
| concat  | 1      | 117 / 88                     | 111 / 86                                      |
| concat  | 5      | 193 / 135                    | 185 / 115                                     |
| concat  | 20     | 247 / 207                    | 223 / 149                                     |
| stream  | 1      | 120 / 88                     | 108 / 86                                      |
| stream  | 5      | 169 / 136                    | 177 / 112                                     |
| stream  | 20     | 235 / 170                    | 218 / 151                                     |
| pool    | 1      | 96 / 86                      | 97 / 86                                       |
| pool    | 5      | 139 / 120                    | 136 / 117                                     |
| pool    | 20     | 184 / 161                    | 173 / 150                                     |

One run per cell, so single-digit MB differences are noise.

**How to read it.**

- The control row alone grows from 64 to 140 MB over 20 cycles with default malloc and stays at 64 with the
  threshold pinned: allocating and freeing the 11 MB answers (what the sampler does on every
  request) ratchets glibc's mmap threshold up, after which those buffers come from the brk heap and are
  not returned. That is the effect the pool removes at the source.
- `pool` against `stream` (the same work, only the answer arrays differ): under default malloc the PEAK is
  24-51 MB lower (96 / 139 / 184 against 120 / 169 / 235 after 1 / 5 / 20 cycles; one reused slab replaces a
  fresh 11 MB allocation per job) and the RSS afterwards 2-16 MB lower (86 / 120 / 161 against 88 / 136 / 170).
  With the threshold pinned the pool is within noise of stream on the RSS afterwards (86 / 117 / 150 against
  86 / 112 / 151) and its peak is lower (97 / 136 / 173 against 108 / 177 / 218).
- What the pool does NOT fix: after 20 cycles (60 files) every writer row ends 85-100 MB above the pinned
  control, with or without the pool. The baseline (`origin/main`) code, which has no pool and no endpoint,
  gives the same with the stream form (pinned: 108 after 5 and 148 after 20 cycles), so it is not a
  regression of subproject 6. It is also much more than an earlier measurement recorded for the stream form
  (`MALLOC_MMAP_THRESHOLD_=131072`: 61 / 70 / 79 after 1 / 5 / 20 cycles), which this machine and Node
  version do not reproduce. Where the difference comes from (Node 24.24.0, the child's temp-file traffic, the
  GC cadence of the measuring loop) is open, together with the Pi number; the writer's residue, not the
  answer buffers, is the item to chase.
- The pool's and the threshold's effect is 64-bit glibc specific: 32-bit glibc (armv7) caps the dynamic
  threshold at 512 KB, and musl and macOS have no such ratchet, so there the control row is flat without
  any measure and the pool mainly lowers the peak.
- The slab is just above 32 MiB because glibc raises the threshold when it frees an mmapped chunk of up to
  32 MiB; a larger one does not move it, so the slab stays mmapped and goes back to the OS when the pool
  drops it. Only the pages `fill(NaN)` touches become resident (11 MB for the answer above, not the 34 MB
  mapping).

On memory-tight installs (Pi, Cerbo) setting `MALLOC_MMAP_THRESHOLD_=131072` in the server environment
reduces the residue further (optional, not required). A user who never uses S-100
sees nothing (nothing is loaded; the no-cost tests above). Not measured:
the same on a Pi (armv7 is still open), and disk traffic: each job writes about
input + output bytes (here 11 MB + 3.8 MB; about 16 MB for a 4 M-value job) to
the temp directory, which is RAM on a tmpfs and storage writes on a Pi's SD card.

Why a child process and not a worker thread: the reviewer measured that
with a `worker_threads` Worker 40-45 MB stayed in the plugin process after
the idle exit, even after malloc_trim (126-139 MB against 57 MB with no
writer at all), which breaks "a user who made one map an hour ago carries
nothing". With `fork` the WASM heap goes back to the OS when the child
exits and spawn plus load takes about 76-135 ms. The trade-off is that the
input arrays are copied (to a file), so the caller keeps its data.

Installed size (npm install, dev machine): `@dirkwa/s-100` 352 KB, `h5wasm`
15 MB (`dist/esm` 4.1 MB, `dist/node` 4.1 MB, `dist/iife` 5.5 MB; a Node
process uses one of the builds), `wasmoon` 0.5 MB, `xslt-processor` 6.1 MB
(portrayal, unused); `ol` (optional peer) is not installed. About 22 MB in
total, only on Node >= 22.18 (optional dependency).
