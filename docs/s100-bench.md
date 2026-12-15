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

**What was wrong first.** With one big IPC message in each direction (the job as one
11 MB message, the file back as one 4-5 MB message) a reviewer measured the
parent at 169-176 MB after 2-20 write cycles, against 60 MB with no writer; all of it
freed memory kept by glibc (`malloc_trim` brought it back to 61). A big IPC
buffer raises glibc's dynamic mmap threshold, after which large buffers come
from the brk heap and fragment it.

**What is done** (`s100Writer.ts`). The plugin process never changes V8
flags or forces a GC. Instead it allocates and serializes as little as
possible:

1. IPC carries only small control messages (the job header, `run`, `start`,
   `error`); a test checks the largest is below 128 KB.
2. The data goes over a separate raw pipe (stdio fd 4). The job's typed
   arrays are written as `Buffer` views on the caller's own memory: no
   serializer, no copy. (Chunked IPC messages, one time step each, still left
   +30 MB: the serializer's buffers and each message's ArrayBuffer are garbage
   that V8 frees late and glibc keeps as a high-water mark.)
3. The file comes back as the pipe's own reads (at most 64 KB, each its own
   small Buffer); after 4 unread chunks the socket is paused and the kernel
   pipe blocks the child. `writeS111Stream` hands the chunks on without
   concatenating.

**Measured** (`node scripts/s111-size-sim/measure-writer-memory.mjs`; Linux,
default malloc, no tuning). A fresh process per row. Answer: 65 × 65 grid, 337
steps (3.8 MB file at the default precision), built before the baseline;
one cycle = 3 writes then the child is killed; 3 s wait and a forced GC (in the
measuring script only), then RSS. "stream" consumes the chunks and discards them;
"concat" is `writeS111File`. RSS in MB:

| mode                | cycles | before | peak | after |
| ------------------- | ------ | ------ | ---- | ----- |
| control (no writer) | 1      | 70     | 70   | 70    |
| stream              | 1      | 69     | 77   | 81    |
| stream              | 5      | 70     | 84   | 78    |
| stream              | 20     | 70     | 85   | 85    |
| concat              | 1      | 70     | 89   | 89    |
| concat              | 5      | 70     | 95   | 95    |
| concat              | 20     | 70     | 106  | 92    |

For comparison, the reviewer's first fork version (one big message each way):
169-176 MB; the same chunked-IPC version without the raw pipe and without any GC
help: about 100 MB (stream, 5 cycles); the worker-thread version: 126-139 MB.

**What remains, honestly.** After a burst of writes the plugin process keeps
about +8 to +15 MB with the stream form (+22 to +25 MB with the concatenating
`writeS111File`, which also holds the whole file): the result chunks are
garbage that glibc keeps as a high-water mark, and Node offers no way to read
a child's pipe into a reused buffer without handing the consumer a chunk it
may not copy. It does not grow with the number of cycles beyond that (78-85 MB
from 5 to 20 cycles), and it is a plateau, not a leak. It is not zero. `MALLOC_MMAP_THRESHOLD_` is not part of these numbers and no
tuning of the server's environment is required.

Why a child process and not a worker thread: the reviewer measured that
with a `worker_threads` Worker 40-45 MB stayed in the plugin process after
the idle exit, even after malloc_trim (126-139 MB against 57 MB with no
writer at all), which breaks "a user who made one map an hour ago carries
nothing". With `fork` the WASM heap goes back to the OS when the child
exits, spawn plus load takes about 76-135 ms, and the copy cost is small. The
trade-off is that the input arrays are copied (not transferred), so the
caller keeps its data.

Installed size (npm install, dev machine): `@dirkwa/s-100` 352 KB, `h5wasm`
15 MB (`dist/esm` 4.1 MB, `dist/node` 4.1 MB, `dist/iife` 5.5 MB; a Node
process uses one of the builds), `wasmoon` 0.5 MB, `xslt-processor` 6.1 MB
(portrayal, unused); `ol` (optional peer) is not installed. About 22 MB in
total, only on Node >= 22.18 (optional dependency).
