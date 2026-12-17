// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CatalogClient, CatalogState } from '../dist/catalog.js';
import { CatalogDocument, validateCatalogDocument } from '../dist/catalogTypes.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** The raw JSON of a synthetic catalog fixture (a fresh copy per call, tests may mutate it). */
export function rawCatalogFixture(name: 'catalog-1.1.0-waterlevel.json' | 'catalog-1.0.0-currents.json'): any {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
}

/** The validated 1.1.0 fixture: currents `cur-grib` (A forecast+nowcast, B, C), `cur-wl` (A lat, B via grid, C raw), `sep-grids` (B, Z). */
export function waterLevelCatalog(): CatalogDocument {
  return validateCatalogDocument(rawCatalogFixture('catalog-1.1.0-waterlevel.json')).document;
}

/** The 1.1.0 fixture with every `https://example.invalid` URL moved to `baseUrl` (a local test server). */
export function waterLevelCatalogAt(baseUrl: string): CatalogDocument {
  const raw = JSON.parse(JSON.stringify(rawCatalogFixture('catalog-1.1.0-waterlevel.json')).split('https://example.invalid').join(baseUrl));
  return validateCatalogDocument(raw).document;
}

/** A catalog client that serves `document`. */
export function fakeCatalog(document: CatalogDocument): CatalogClient {
  const state: CatalogState = {
    status: 'cached',
    document,
    fetchedAt: new Date().toISOString(),
    error: null,
    sourceUrl: 'https://example.invalid/tide-current-index.json',
    warnings: [],
  };
  return { get: () => state, refresh: async () => state, isStale: () => false };
}
