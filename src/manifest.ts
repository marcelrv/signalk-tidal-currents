// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Local install manifest (PRD §8) — the source of truth for update
 * detection: which catalog source produced which files on disk, with which
 * hash/cycle. Lives at `<dataDir>/install-manifest.json`.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { CatalogSourceType } from './catalogTypes.js';
import type { SourceType } from './priority.js';

export const MANIFEST_VERSION = 1;

/** Who owns an install: the user (absent field), the water-level planner for a currents region ('companion'), or a separation grid a water-level install needs ('dependency'). */
export type InstallOrigin = 'user' | 'companion' | 'dependency';

export interface ManifestInstall {
  /** Stable id for this install: usually catalogSourceId, or `${catalogSourceId}:${region_id}:${fileType}[:${variant}]` for a template multi-file install (see templateInstallId in downloads.ts). */
  id: string;
  catalogSourceId: string;
  type: CatalogSourceType;
  /**
   * Paths relative to the plugin's single configured Data Directory,
   * forward-slash joined regardless of platform — not bare filenames. The
   * download engine organizes its own downloads into `harmonic/`, `grib/`,
   * `utcef/` subfolders (further split by region for GRIB2/UTCEF) purely as
   * its own convention; nothing reads `files` as implying that structure, so
   * a manually-dropped file anywhere under Data Directory works the same.
   * Must match `listDataFilesRecursive`'s relative-path format exactly, since
   * per-dataset priority (PRD §5.3 Phase 3) matches lookups against these
   * strings.
   */
  files: string[];
  /** Absent for template/expiry-type installs (no single hash covers multiple forecast-hour files). */
  sha256?: string;
  size_bytes: number;
  downloaded_at: string;
  /** ISO 8601 — present for expiry-type (grib2 forecast) installs. */
  cycle?: string;
  /** Present for template (forecast/nowcast) installs — the catalog file's `region_id`, needed to re-select the same template file on a future update without parsing it back out of `id`. */
  regionId?: string;
  /** Present for template installs — a region can carry BOTH a `forecast` and a `nowcast` file under the same region_id (observed in the real NOAA catalog), so region_id alone doesn't uniquely identify which one this install is. */
  fileType?: 'forecast' | 'nowcast';
  /** Present for template installs where region_id + fileType still doesn't uniquely identify the file (e.g. BSH's separate +24h/+48h/+72h forecast-day files, all "forecast" under the same region_id). */
  variant?: string;
  /** Auto-download opt-out: `false` = never re-downloaded automatically; absent or `true` = included while auto-download is on (see `autoDownload.ts`). Only meaningful for manifest-tracked installs (not orphans), since it drives `runAutoUpdateSweep`'s re-download decision. */
  autoUpdate?: boolean;
  /** Absent = 'user'. Only 'companion'/'dependency' are ever written. */
  origin?: InstallOrigin;
  /** Water-level installs: install ids of the separation grids they use, recorded even when the grid was already installed. */
  datumDeps?: string[];
  /** Water-level installs: the currents source and region the catalog linked the file to when it was installed. Lets a delete decline it even when the catalog is not there. */
  currentsLink?: { sourceId: string; regionId: string };
  /** Per-file static installs (a separation grid, id `${catalogSourceId}:${filename}`): the catalog file this install holds, which the sha256 status compares against. */
  filename?: string;
  /**
   * Water-level installs: the catalog `vertical_datum` and `datum_method` the files were installed with. The loader
   * reads the datum from here first (the R1 tag in the file name is the offline fallback and encodes the datum only).
   * Absent on installs made before 8b: their files carry no tag either, so they resolve as an unknown datum (not
   * S-104 eligible) until the auto-update re-downloads them; nothing is backfilled from the catalog.
   */
  verticalDatum?: string;
  datumMethod?: string;
  /** Separation-grid installs: the datums the grid converts between (`level_to = level_from + separation`); `regionId` and `datumMethod` above are the grid's. */
  fromDatum?: string;
  toDatum?: string;
  /**
   * Separation-grid installs: true when the catalog marks this exact grid (matching sha256) as tide-gauge validated
   * (router-data#56). Water-level installs: true when the catalog marks the file's own chart datum as validated; it covers
   * the method, not one file, so it carries over from cycle to cycle and follows the catalog (signalk-tidal-currents#53).
   */
  datumValidated?: boolean;
}

/** True for the two 1.1.0 types that live under `waterlevel/` and never take part in the currents stack. */
export function isWaterLevelType(type: CatalogSourceType): boolean {
  return type === 'grib2-waterlevel' || type === 'grib2-datum-separation';
}

/**
 * The installs the currents priority stack ranks: water-level and separation
 * installs are not currents, so they never enter `resolveDatasetStack` (they
 * stay in the manifest, in Smart Cleanup and in `/datasets`).
 */
export function currentsInstalls(installs: ManifestInstall[]): Array<ManifestInstall & { type: SourceType }> {
  return installs.filter((i): i is ManifestInstall & { type: SourceType } => !isWaterLevelType(i.type));
}

export interface InstallManifest {
  manifest_version: 1;
  installs: ManifestInstall[];
}

function emptyManifest(): InstallManifest {
  return { manifest_version: MANIFEST_VERSION, installs: [] };
}

/** Tolerant read: missing file or corrupt JSON never throws, just returns an empty manifest; non-object entries (null, numbers) are dropped. */
export function readManifest(manifestPath: string): InstallManifest {
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!raw || !Array.isArray(raw.installs)) return emptyManifest();
    return { manifest_version: MANIFEST_VERSION, installs: raw.installs.filter((i: unknown) => !!i && typeof i === 'object') };
  } catch {
    return emptyManifest();
  }
}

/** Pure — replace-by-id or append. */
export function upsertInstall(manifest: InstallManifest, install: ManifestInstall): InstallManifest {
  const installs = manifest.installs.filter((i) => i.id !== install.id);
  installs.push(install);
  return { manifest_version: MANIFEST_VERSION, installs };
}

/** Pure. */
export function removeInstall(manifest: InstallManifest, id: string): InstallManifest {
  return { manifest_version: MANIFEST_VERSION, installs: manifest.installs.filter((i) => i.id !== id) };
}

/**
 * Atomic write: write the full new JSON to a temp file in the SAME directory
 * (so the rename is same-filesystem, hence atomic on POSIX and Windows),
 * then rename over the target. A crash mid-write leaves either the old file
 * or the new one, never a half-written one.
 */
export function writeManifestAtomic(manifestPath: string, manifest: InstallManifest): void {
  const dir = path.dirname(manifestPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(manifestPath)}.tmp-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmp, manifestPath);
}
