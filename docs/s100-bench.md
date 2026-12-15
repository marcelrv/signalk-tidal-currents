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

Real `@dirkwa/s-100` 1.4.0 through `src/s100Writer.ts` (worker thread,
transferred buffers), node v24.24.0, same machine as above. Data: the
**real** UTCEF datasets from router-data (`ptc_philippines_indonesia`,
`norkyst_norway_hd`), predicted with the plugin's own `utcefSampleAt`, 30 min
steps, written with the default precision (0.01 kn, 1 degree), one instance
(`dataDynamicity` 2). Tool: `scripts/s111-size-sim/measure-writer.mjs`
(needs `npm run build` and router-data next to the repo). Sizes in MB (1 MB =
10^6 bytes); write time is main-thread wall time from the call to the
bytes, including the worker round trip; prediction is the same as in the
simulation.

| Area                          | layout   | nodes | steps | simulated (gzip+shuffle, unrounded) | writer, default precision | writer, unrounded (1e-6) | write ms (warm) | predict ms |
| ----------------------------- | -------- | ----- | ----- | ----------------------------------- | ------------------------- | ------------------------ | --------------- | ---------- |
| Philippines 2°×2°, 7 d        | grid     | 1,089 | 337   | 2.6                                 | 1.80                      | 1.99                     | 184             | 167        |
| Philippines 4°×4°, 7 d        | grid     | 4,225 | 337   | 5.7                                 | 3.66                      | 4.32                     | 530             | 636        |
| Philippines 4°×4°, 7 d        | stations | 2,535 | 337   | 4.7                                 | 3.23                      | 3.87                     | 432             | 660        |
| Philippines 4°×4°, 3 d        | grid     | 4,225 | 145   | 2.4                                 | 1.57                      | 1.86                     | 225             | 267        |
| Norway 5-7°E, 60-62°N, 7 d    | stations | 1,516 | 337   | (6.3 for 2,905 stations)            | 2.47                      | 2.85                     | 287             | 554        |
| Norway 9-11°E, 63-65°N, 7 d   | stations | 1,706 | 337   | (6.3 for 2,905 stations)            | 2.73                      | 3.18                     | 295             | 743        |

The grid layout writes every lattice node (4,225, FILL where no station), which is why
grid > stations in size; the simulation's grid number did the same.
The Norway boxes
are not the one used for the simulation (its bbox was not recorded; 2,905
stations there against 1,516 and 1,706 here), so compare per station: 2.17 KB in
the simulation, 1.63 and 1.60 KB with the writer.

Findings:

- The real writer is **smaller** than the simulation for every row (0.62-0.75
  of it) even though it has no shuffle: the 1-degree / 0.01 kn rounding
  more than makes up for it. Unrounded, the writer is still below the
  simulation (cause not investigated: chunking and compound layout
  differ from `write.py`). Rounding alone saves 13-17 %.
- The design table's "Areas" figures (2.6 / 5.7 / 4.7 / 2.4 / 6.3 MB) are
  therefore conservative; the budget can use them or the new numbers.
- Write time is 0.2-0.5 s warm for 3-4 MB files: the same order as
  prediction. It runs in the worker, so the event loop is not blocked.
- **Worker start (cold):** the first call, with a tiny file (6 nodes, 2
  steps), takes 147-148 ms (worker thread + loading `@dirkwa/s-100` and
  h5wasm); a warm call takes 3-5 ms. After the idle exit a new worker costs
  about 110 ms (module cache warm).
- **Memory:** process RSS 49 MB before the first call, 113 MB after it (worker
  with h5wasm, small file), 98 MB after the idle exit and a forced GC
  (glibc keeps part of the freed heap; the worker's own isolate is gone).
  The "RSS without requests stays flat" gate holds because the worker is not
  created until the first call (nothing imports `s100Writer` yet).
- **Still open:** armv7 / Raspberry Pi verification (h5wasm on 32-bit
  ARM, cold start, write time for the budget). Expect the 5-10x slowdown
  assumed in the design for time; WASM memory on armv7 is the risk.

Installed size (npm install, dev machine): `@dirkwa/s-100` 352 KB, `h5wasm`
15 MB (`dist/esm` 4.1 MB, `dist/node` 4.1 MB, `dist/iife` 5.5 MB; a Node process uses one of the builds), `wasmoon` 0.5 MB, `xslt-processor` 6.1 MB (portrayal, unused);
`ol` (optional peer) is not installed. About 22 MB in total.
