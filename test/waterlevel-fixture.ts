// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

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
