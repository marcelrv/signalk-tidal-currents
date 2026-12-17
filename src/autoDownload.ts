// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Auto-download: a scheduled "Update All" (issue #1). One user-facing
 * setting, the interval: `0` = Off, otherwise every 1/6/12/24 h. While it is
 * on, every installed dataset that is not opted out (`autoUpdate !== false`)
 * and has gone stale is re-downloaded by `runAutoUpdateSweep`, the same set
 * the webapp's Update All banner would start.
 *
 * Persisted in `<dataDir>/auto-download.json` (written by the webapp, NOT the
 * Signal K plugin config): the interval, the last sweep's outcome and the two
 * water-level settings (`includeWaterLevel`, `declined`; see
 * waterLevelCompanions.ts). The
 * last sweep time is persisted so a plugin restart does not trigger an extra
 * round of downloads.
 *
 * Scheduling is a fixed short tick that asks "is a sweep due?" rather than
 * one timer per interval, so changing the interval needs no timer re-arm and
 * takes effect within one tick (or immediately via `setInterval`).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { AutoUpdateDeps, AutoUpdateResult, runAutoUpdateSweep } from './autoUpdate.js';
import { readManifest, writeManifestAtomic } from './manifest.js';

export const AUTO_DOWNLOAD_CHOICES = [0, 1, 6, 12, 24] as const;
export type AutoDownloadInterval = (typeof AUTO_DOWNLOAD_CHOICES)[number];
export const AUTO_DOWNLOAD_FILE = 'auto-download.json';
/** How often the scheduler checks whether a sweep is due. */
export const AUTO_DOWNLOAD_TICK_MS = 5 * 60_000;
/** First check after start(), so data already stale at boot is not left waiting a whole tick. */
export const AUTO_DOWNLOAD_BOOT_DELAY_MS = 10_000;
/** Interval the migration picks for installs that opted in under the old per-dataset model (whose default cadence was 30 min). */
export const MIGRATED_INTERVAL: AutoDownloadInterval = 1;
/** Retry delay after a sweep whose catalog refresh (or the sweep itself) failed — e.g. offline — instead of the full interval. */
export const AUTO_DOWNLOAD_RETRY_MS = 30 * 60_000;

export interface AutoDownloadSweepRecord extends AutoUpdateResult {
  /** ISO 8601 time the sweep ran. */
  at: string;
  /** Set when the sweep itself failed (e.g. unreadable manifest). */
  error?: string;
  /** Set when the catalog refresh before the sweep failed (e.g. offline); the sweep ran on the cached catalog. */
  catalogError?: string;
}

export interface AutoDownloadSettings {
  intervalHours: AutoDownloadInterval;
  lastSweep: AutoDownloadSweepRecord | null;
  /** Opt-in (default false): queue the S-104 water level of every installed currents region, see waterLevelCompanions.ts. */
  includeWaterLevel: boolean;
  /** Install ids of companion water-level files the user deleted by hand; the planner does not bring them back. */
  declined: string[];
}

function defaultSettings(): AutoDownloadSettings {
  return { intervalHours: 0, lastSweep: null, includeWaterLevel: false, declined: [] };
}

export interface AutoDownloadStatus extends AutoDownloadSettings {
  choices: readonly AutoDownloadInterval[];
  /** When the next sweep is expected (ISO 8601), null while Off. */
  nextCheckAt: string | null;
  running: boolean;
}

export function isValidInterval(v: unknown): v is AutoDownloadInterval {
  return typeof v === 'number' && (AUTO_DOWNLOAD_CHOICES as readonly number[]).includes(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function parseSweepRecord(raw: unknown): AutoDownloadSweepRecord | null {
  const r = raw as Partial<AutoDownloadSweepRecord> | null;
  if (!r || typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at))) return null;
  return {
    at: r.at,
    started: isStringArray(r.started) ? r.started : [],
    skippedInFlight: isStringArray(r.skippedInFlight) ? r.skippedInFlight : [],
    skippedDiskFull: isStringArray(r.skippedDiskFull) ? r.skippedDiskFull : [],
    ...(typeof r.error === 'string' ? { error: r.error } : {}),
    ...(typeof r.catalogError === 'string' ? { catalogError: r.catalogError } : {}),
  };
}

export function saveAutoDownloadSettingsAtomic(dataDir: string, settings: AutoDownloadSettings): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, AUTO_DOWNLOAD_FILE);
  const tmp = path.join(dataDir, `.${AUTO_DOWNLOAD_FILE}.tmp-${crypto.randomBytes(6).toString('hex')}`);
  // The water-level fields are written only when they differ from their defaults: a file of a user
  // who never touched them stays exactly as it was.
  const { includeWaterLevel, declined, ...rest } = settings;
  const out: Record<string, unknown> = { ...rest };
  if (includeWaterLevel) out.includeWaterLevel = true;
  if (declined.length > 0) out.declined = declined;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * Tolerant read. A missing file triggers the one-time migration from the old
 * per-dataset opt-in model: if any install has `autoUpdate: true`, auto-
 * download is switched on at `MIGRATED_INTERVAL` and every OTHER install is
 * marked opted out (`autoUpdate: false`), so exactly the same datasets keep
 * being refreshed. The result is saved at once, so it runs only once. A file
 * that exists but is corrupt falls back to Off without migrating.
 */
export function loadAutoDownloadSettings(dataDir: string, manifestPath: string): AutoDownloadSettings {
  const file = path.join(dataDir, AUTO_DOWNLOAD_FILE);
  let text: string | null = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    text = null;
  }
  if (text !== null) {
    try {
      const raw = JSON.parse(text);
      return {
        intervalHours: isValidInterval(raw?.intervalHours) ? raw.intervalHours : 0,
        lastSweep: parseSweepRecord(raw?.lastSweep),
        // Tolerant: a file from before 8d has neither field; anything but a real boolean / string list reads as the default.
        includeWaterLevel: raw?.includeWaterLevel === true,
        declined: isStringArray(raw?.declined) ? [...new Set<string>(raw.declined)] : [],
      };
    } catch {
      return defaultSettings();
    }
  }

  const manifest = readManifest(manifestPath);
  const settings: AutoDownloadSettings = defaultSettings();
  if (manifest.installs.some((i) => i.autoUpdate === true)) {
    try {
      writeManifestAtomic(manifestPath, {
        ...manifest,
        installs: manifest.installs.map((i) => (i.autoUpdate === true ? i : { ...i, autoUpdate: false })),
      });
    } catch {
      // Unwritable data dir: skip the migration (Off, nothing saved) so it re-runs next start.
      return settings;
    }
    const migrated: AutoDownloadSettings = { ...settings, intervalHours: MIGRATED_INTERVAL };
    try {
      saveAutoDownloadSettingsAtomic(dataDir, migrated);
      return migrated;
    } catch {
      // Only switch on once that is persisted: an unsaved "on" would come back
      // after the user turned it Off. The manifest marking is idempotent, so
      // the migration simply re-runs next start.
      return settings;
    }
  }
  try {
    saveAutoDownloadSettingsAtomic(dataDir, settings);
  } catch {
    // Read-only data dir: still usable (Off), re-checked next start.
  }
  return settings;
}

/**
 * Epoch ms when the next sweep is due: null while Off, 0 when it has never run
 * or the last sweep lies in the future (clock corrected backwards) — due now.
 * A sweep whose catalog refresh or run failed is retried after
 * `AUTO_DOWNLOAD_RETRY_MS` (when shorter than the interval).
 */
export function nextDueAt(settings: AutoDownloadSettings, nowMs: number = Date.now()): number | null {
  if (settings.intervalHours === 0) return null;
  if (!settings.lastSweep) return 0;
  const at = Date.parse(settings.lastSweep.at);
  if (at > nowMs) return 0;
  const intervalMs = settings.intervalHours * 3600_000;
  const failed = settings.lastSweep.error !== undefined || settings.lastSweep.catalogError !== undefined;
  return at + (failed ? Math.min(intervalMs, AUTO_DOWNLOAD_RETRY_MS) : intervalMs);
}

export interface AutoDownloadController {
  status(): AutoDownloadStatus;
  /** Persists the new interval and, when that makes a sweep due, starts it without waiting. */
  setInterval(hours: AutoDownloadInterval): AutoDownloadStatus;
  /**
   * Changes the interval and/or the water-level switch in ONE save. Turning
   * the switch on while the interval is Off runs the one-off companion
   * catch-up (nothing else is refreshed); while the interval is on, a sweep is
   * made due at once so that sweep does the catch-up. Throws when the file
   * cannot be saved, like `setInterval`.
   */
  update(change: { intervalHours?: AutoDownloadInterval; includeWaterLevel?: boolean }): AutoDownloadStatus;
  /** The current water-level settings, for the sweep and the download hooks (no I/O). */
  waterLevel(): { includeWaterLevel: boolean; declined: string[] };
  /** Adds `id` to `declined` (a companion the user removed by hand). Returns false (and changes nothing) when it could not be saved. */
  decline(id: string): boolean;
  /** Removes `id` from `declined` (the user installed it again, or its currents region came back). No-op (true) when absent; false, and nothing changed, when it could not be saved. */
  undecline(id: string): boolean;
  /** Runs a sweep if one is due. Resolves when it is done (or immediately when not due / already running). */
  tick(): Promise<void>;
  stop(): void;
}

export interface AutoDownloadSchedulerOptions {
  now?: () => number;
  /** Start the boot + recurring timers (default true; tests drive `tick()` by hand). */
  timers?: boolean;
  log?: (msg: string) => void;
  /**
   * The one-off companion catch-up, run when the water-level switch turns on
   * while the interval is Off. Injected so this module does not know the planner.
   */
  catchUp?: (declined: string[], stillOn: () => boolean) => void | Promise<void>;
}

export function createAutoDownloadScheduler(deps: AutoUpdateDeps, opts: AutoDownloadSchedulerOptions = {}): AutoDownloadController {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  let settings = loadAutoDownloadSettings(deps.dataDir, deps.manifestPath);
  let running = false;
  // Set when the water-level switch turns on while a sweep is scheduled: the
  // next tick runs one at once instead of waiting out the interval.
  let sweepNow = false;
  let stopped = false;

  // A pending sweep is abandoned when the scheduler stops or the user turns
  // auto-download Off meanwhile (a later re-enable schedules a fresh one).
  const cancelled = () => stopped || settings.intervalHours === 0;
  const persist = () => {
    try {
      saveAutoDownloadSettingsAtomic(deps.dataDir, settings);
    } catch (e) {
      log(`could not save ${AUTO_DOWNLOAD_FILE}: ${e}`);
    }
  };

  const tick = async () => {
    const due = nextDueAt(settings, now());
    if (stopped || running || due === null || (now() < due && !sweepNow)) return;
    sweepNow = false;
    running = true;
    const intervalMs = settings.intervalHours * 3600_000;
    // Set when the catalog could not be refreshed (offline): the sweep still
    // runs on the cached catalog and is recorded, but `nextDueAt` retries it
    // after AUTO_DOWNLOAD_RETRY_MS instead of a whole interval.
    let catalogError: string | undefined;
    try {
      // sha256-checked sources only show as stale once the catalog has the
      // new hash; the catalog's own refresh runs daily by default, which
      // would make the hourly choice meaningless. Best effort: on failure
      // the cached catalog is used.
      const fetchedAt = deps.catalog.get().fetchedAt;
      if (!fetchedAt || now() - Date.parse(fetchedAt) > intervalMs) {
        try {
          const refreshed = await deps.catalog.refresh();
          if (refreshed.error) {
            catalogError = refreshed.error;
            log(`catalog refresh before auto-download failed: ${refreshed.error}`);
          }
        } catch (e) {
          catalogError = String(e);
          log(`catalog refresh before auto-download failed: ${e}`);
        }
        if (cancelled()) return;
      }
      const result = await runAutoUpdateSweep(
        { ...deps, waterLevel: () => ({ ...settings, declined: [...settings.declined] }) },
        cancelled,
      );
      if (cancelled()) return;
      settings = {
        ...settings,
        lastSweep: { at: new Date(now()).toISOString(), ...result, ...(catalogError !== undefined ? { catalogError } : {}) },
      };
      if (result.started.length > 0 || result.skippedDiskFull.length > 0) {
        log(`auto-download: started ${result.started.length}, skipped (disk almost full) ${result.skippedDiskFull.length}`);
      }
    } catch (e) {
      if (stopped) return;
      settings = {
        ...settings,
        lastSweep: { at: new Date(now()).toISOString(), started: [], skippedInFlight: [], skippedDiskFull: [], error: String(e) },
      };
      log(`auto-download sweep failed: ${e}`);
    } finally {
      running = false;
      // A stopped scheduler must not overwrite the file its successor owns.
      if (!stopped) persist();
    }
  };

  const status = (): AutoDownloadStatus => {
    const due = nextDueAt(settings, now());
    return {
      ...settings,
      choices: AUTO_DOWNLOAD_CHOICES,
      nextCheckAt: due === null ? null : new Date(Math.max(due, now())).toISOString(),
      running,
    };
  };

  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  if (opts.timers !== false) {
    bootTimer = setTimeout(() => void tick(), AUTO_DOWNLOAD_BOOT_DELAY_MS);
    tickTimer = setInterval(() => void tick(), AUTO_DOWNLOAD_TICK_MS);
  }

  const update: AutoDownloadController['update'] = (change) => {
    const next: AutoDownloadSettings = {
      ...settings,
      ...(change.intervalHours !== undefined ? { intervalHours: change.intervalHours } : {}),
      ...(change.includeWaterLevel !== undefined ? { includeWaterLevel: change.includeWaterLevel } : {}),
    };
    // Throws on failure so the caller reports it: an unsaved change would
    // silently revert on the next restart.
    saveAutoDownloadSettingsAtomic(deps.dataDir, next);
    const turnedOn = !settings.includeWaterLevel && next.includeWaterLevel;
    settings = next;
    if (turnedOn && next.intervalHours === 0 && opts.catchUp) {
      // Only the companions: nothing else is refreshed while auto-download is Off.
      Promise.resolve()
        .then(() => opts.catchUp!([...settings.declined], () => settings.includeWaterLevel && !stopped))
        .catch((e) => log(`water-level catch-up failed: ${e}`));
    } else if (turnedOn && next.intervalHours > 0) {
      sweepNow = true;
    }
    void tick();
    return status();
  };

  return {
    status,
    setInterval: (hours) => update({ intervalHours: hours }),
    update,
    waterLevel: () => ({ includeWaterLevel: settings.includeWaterLevel, declined: [...settings.declined] }),
    decline(id) {
      if (settings.declined.includes(id)) return true;
      const before = settings;
      settings = { ...settings, declined: [...settings.declined, id] };
      try {
        saveAutoDownloadSettingsAtomic(deps.dataDir, settings);
        return true;
      } catch (e) {
        log(`could not save ${AUTO_DOWNLOAD_FILE}: ${e}`);
        settings = before;
        return false;
      }
    },
    undecline(id) {
      if (!settings.declined.includes(id)) return true;
      const before = settings;
      settings = { ...settings, declined: settings.declined.filter((d) => d !== id) };
      try {
        saveAutoDownloadSettingsAtomic(deps.dataDir, settings);
        return true;
      } catch (e) {
        log(`could not save ${AUTO_DOWNLOAD_FILE}: ${e}`);
        settings = before;
        return false;
      }
    },
    tick,
    stop() {
      stopped = true;
      if (bootTimer) clearTimeout(bootTimer);
      if (tickTimer) clearInterval(tickTimer);
      bootTimer = tickTimer = null;
    },
  };
}
