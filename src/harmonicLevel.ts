// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Height grids (`heightGrid.ts`) as water-level series, so `/coverage`, `/s104` and `s104Levels` treat them like a GRIB
 * water level: same nodes, datum groups, ownership and window rule.
 *
 * A harmonic series is valid at any time, so it is loaded without slots. {@link levelDataAt} gives it the slots of one
 * request: one per `step`, on whole steps since 1970-01-01T00:00Z (so the same instants whatever the window), from the last
 * one at or before `start` to the first one at or after `end`. A slot holds no field: `LevelSlot.at` predicts a node when
 * it is read.
 *
 * Loaded lazily with the other S-100 code.
 */

import type { LevelSeries, LevelSlot, WaterLevelData } from './gribwaterlevel.js';
import { rankGroups, waterLevelSeriesIds } from './gribwaterlevel.js';
import { HeightGrid, heightsAt } from './heightGrid.js';
import type { ManifestInstall } from './manifest.js';
import { MAX_EPOCH_MS } from './s100Sample.js';
import { S100_MAX_STEPS } from './s100Types.js';

function harmonicSeries(h: HeightGrid, installs: readonly ManifestInstall[]): LevelSeries {
  const { nx, ny, lon0, lat0, dlon, dlat } = h.grid;
  /** Lattice position -> node index, -1 = no node. */
  const nodeAt = new Int32Array(nx * ny).fill(-1);
  const valuedMask = new Float32Array(nx * ny).fill(NaN);
  for (let n = 0; n < h.i.length; n++) {
    const k = h.j[n] * nx + h.i[n];
    nodeAt[k] = n;
    valuedMask[k] = 0;
  }
  return {
    grid: { ni: nx, nj: ny, lat0, lon0, di: dlon, dj: dlat, globalLon: nx * dlon >= 360 - dlon / 2 },
    datum: h.datum,
    files: [h.file],
    slots: [],
    installIds: installs
      .filter((i) => Array.isArray(i?.files) && typeof i.id === 'string' && i.files.includes(h.file))
      .map((i) => i.id)
      .sort(),
    valuedMask,
    harmonic: {
      heightsAt(timeMs) {
        const height = heightsAt(h, timeMs);
        return (k) => (nodeAt[k] < 0 ? NaN : height(nodeAt[k]));
      },
    },
  };
}

/** `base` with the height grids added as series, ranked after the forecasts of their datum group. */
export function withHeightGrids(base: WaterLevelData, grids: readonly HeightGrid[], installs: readonly ManifestInstall[]): WaterLevelData {
  if (grids.length === 0) return base;
  const series = [...base.series, ...grids.map((g) => harmonicSeries(g, installs))];
  const seriesIds = waterLevelSeriesIds(series);
  const fileSigs = new Map([...base.fileSigs, ...grids.map((g) => [g.file, g.sig] as const)]);
  return {
    ...base,
    files: [...base.files, ...grids.map((g) => g.file)],
    series,
    seriesIds,
    groups: rankGroups(series, seriesIds),
    fileSigs,
  };
}

/** The data as one request sees it: every harmonic series with its slots for the window (see the file header). */
export function levelDataAt(data: WaterLevelData, start: number, end: number, stepMs: number): WaterLevelData {
  if (!data.series.some((s) => s.harmonic)) return data;
  const first = Math.floor(start / stepMs);
  const count = Math.ceil(end / stepMs) - first + 1;
  // One more than an instance may hold is enough to refuse the request; `windowSteps` keeps the real number for the message.
  const times: number[] = [];
  for (let i = 0; i < Math.min(count, S100_MAX_STEPS + 1); i++) {
    const t = (first + i) * stepMs;
    if (Math.abs(t) <= MAX_EPOCH_MS) times.push(t);
  }
  const views = new Map(data.series.map((s) => [s, s.harmonic ? viewOf(s, times, count) : s]));
  const view = (s: LevelSeries): LevelSeries => views.get(s)!;
  return {
    ...data,
    series: data.series.map(view),
    seriesIds: new Map([...data.seriesIds].map(([s, id]) => [view(s), id])),
    groups: data.groups.map((g) => ({ ...g, series: g.series.map(view) })),
  };
}

const NO_VALUES = new Float32Array(0);

function viewOf(series: LevelSeries, times: readonly number[], count: number): LevelSeries {
  const harmonic = series.harmonic!;
  const slots = times.map((time): LevelSlot => {
    let height: ((k: number) => number) | undefined;
    return {
      time,
      grid: series.grid,
      values: NO_VALUES,
      at: (k) => (height ??= harmonic.heightsAt(time))(k),
      file: series.files[0],
      datum: series.datum,
      refTime: NaN,
      run: null,
    };
  });
  return { ...series, slots, ...(count > S100_MAX_STEPS ? { windowSteps: count } : {}) };
}
