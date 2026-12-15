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
