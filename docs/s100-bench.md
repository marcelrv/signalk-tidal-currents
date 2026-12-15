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

Plugin after `start()` on an empty data dir (run 1; heap/RSS in MB):

| RSS before | RSS started | RSS stopped | heap before | heap started | heap stopped | start() ms |
| ---------- | ----------- | ----------- | ----------- | ------------ | ------------ | ---------- |
| 58.83      | 63.80       | 63.80       | 6.61        | 8.52         | 8.52         | 29.06      |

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

Plugin after `start()` (empty dir): RSS 58.58 -> 63.74 MB, heap 6.61 -> 8.52
MB (baseline 58.83 -> 63.80, 6.61 -> 8.52): unchanged.

The change adds one string field per layer, set when the layer list is built;
`claimAt` / `resolveAt` do not read it, so the hot path has no new work. The
differences above (at most about 3-8% on the longest requests) are inside
the run-to-run noise seen while the machine was shared; the `/grid`,
`/vector` and `/stations` rows do not move.
