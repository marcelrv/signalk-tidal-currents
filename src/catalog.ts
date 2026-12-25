// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Fetches and caches the tide/current catalog document (see catalogTypes.ts).
 *
 * Offline-first: a failed refresh() never clears the last known-good
 * document — it keeps serving the cached copy and reports the error
 * alongside it, so the manager UI can render "Last catalog sync: X ago"
 * even with no connectivity (PRD §5.5 / §9 airplane-mode acceptance test).
 *
 * The cache holds the VALIDATED (filtered) document, so it is stamped with
 * the plugin version that wrote it: after an upgrade that accepts new source
 * types, isStale() reports true once so the caller refreshes immediately.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { CatalogDocument, validateCatalogDocument } from './catalogTypes.js';

export type CatalogStatus = 'empty' | 'cached' | 'error';

export interface CatalogState {
  status: CatalogStatus;
  document: CatalogDocument | null;
  /** ISO 8601 of the last SUCCESSFUL fetch, or null before one has happened. */
  fetchedAt: string | null;
  /** Most recent refresh error, if any — set even while status is 'cached' (stale-but-usable). */
  error: string | null;
  sourceUrl: string;
  warnings: string[];
}

export interface CatalogClient {
  get(): CatalogState;
  refresh(): Promise<CatalogState>;
  /**
   * True when there is no successful fetch yet, the last one is older than
   * staleAfterMs, or the cache was written by a different plugin version.
   */
  isStale(staleAfterMs: number, now?: number): boolean;
  /** Called after each successful refresh (not after a failed one). Returns the unsubscribe. */
  onRefreshed?(listener: (state: CatalogState) => void): () => void;
}

export interface CatalogClientOptions {
  url: string;
  cacheFile: string;
  /** Running plugin version; a cache stamped with a different (or no) version counts as stale. */
  pluginVersion: string;
}

interface CacheFileShape {
  /** Plugin version that wrote the cache; absent in caches written by older plugins. */
  pluginVersion?: string;
  fetchedAt: string;
  document: CatalogDocument;
}

function writeAtomic(file: string, contents: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

function loadCachedCatalog(cacheFile: string): { document: CatalogDocument; fetchedAt: string; pluginVersion?: string } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as CacheFileShape;
    if (!raw || typeof raw.fetchedAt !== 'string' || !raw.document) return null;
    return {
      document: raw.document,
      fetchedAt: raw.fetchedAt,
      pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion : undefined,
    };
  } catch {
    return null;
  }
}

function writeCachedCatalogAtomic(cacheFile: string, document: CatalogDocument, fetchedAt: string, pluginVersion: string): void {
  const shape: CacheFileShape = { pluginVersion, fetchedAt, document };
  writeAtomic(cacheFile, JSON.stringify(shape, null, 2));
}

export function createCatalogClient(opts: CatalogClientOptions): CatalogClient {
  const cached = loadCachedCatalog(opts.cacheFile);
  let state: CatalogState = cached
    ? { status: 'cached', document: cached.document, fetchedAt: cached.fetchedAt, error: null, sourceUrl: opts.url, warnings: [] }
    : { status: 'empty', document: null, fetchedAt: null, error: null, sourceUrl: opts.url, warnings: [] };

  let cachedPluginVersion: string | undefined = cached?.pluginVersion;
  const listeners = new Set<(state: CatalogState) => void>();

  return {
    get(): CatalogState {
      return state;
    },
    isStale(staleAfterMs: number, now: number = Date.now()): boolean {
      if (!state.fetchedAt || cachedPluginVersion !== opts.pluginVersion) return true;
      const age = now - Date.parse(state.fetchedAt);
      return Number.isNaN(age) || age > staleAfterMs; // unparsable fetchedAt counts as stale
    },
    onRefreshed(listener: (s: CatalogState) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async refresh(): Promise<CatalogState> {
      const startedAt = new Date().toISOString();
      try {
        const resp = await fetch(opts.url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching catalog`);
        const raw = await resp.json();
        const { document, warnings } = validateCatalogDocument(raw);
        // A fetch that began after this one and already wrote the cache (another client on the same file, after a
        // restart) is newer: keep it rather than overwrite it with this older answer.
        const onDisk = loadCachedCatalog(opts.cacheFile);
        if (onDisk && onDisk.fetchedAt > startedAt && onDisk.pluginVersion === opts.pluginVersion) {
          cachedPluginVersion = onDisk.pluginVersion;
          state = {
            status: 'cached',
            document: onDisk.document,
            fetchedAt: onDisk.fetchedAt,
            error: null,
            sourceUrl: opts.url,
            warnings: [],
          };
        } else {
          const fetchedAt = new Date().toISOString();
          writeCachedCatalogAtomic(opts.cacheFile, document, fetchedAt, opts.pluginVersion);
          cachedPluginVersion = opts.pluginVersion;
          state = { status: 'cached', document, fetchedAt, error: null, sourceUrl: opts.url, warnings };
        }
        for (const l of listeners) {
          try {
            l(state);
          } catch (e) {
            console.warn(`catalog refresh listener failed: ${e}`);
          }
        }
      } catch (e) {
        // Keep serving the previous document (if any) — never null it out on
        // a transient network failure.
        state = {
          ...state,
          status: state.document ? 'cached' : 'error',
          error: e instanceof Error ? e.message : String(e),
        };
      }
      return state;
    },
  };
}
