// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createCatalogClient } from '../dist/catalog.js';

const V1 = '1.0.0';
const V2 = '1.1.0';
const URL = 'https://example.org/catalog.json';
const HOUR = 3600_000;

function tmpCacheFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-tidal-currents-catalog-'));
  return path.join(dir, 'catalog-cache.json');
}

function validCatalogJson(sourceId = 'src-1') {
  return {
    catalog_schema_version: '1.0.0',
    version: 1,
    generated: '2026-07-03T10:30:00Z',
    source_count: 1,
    sources: [
      {
        id: sourceId,
        source: 'noaa',
        type: 'grib2',
        name: 'Test',
        description: '…',
        contributor: 'NOAA',
        url: 'https://example.org',
        tags: [],
        region: {
          name: 'Test',
          bounding_box: { min_lat: 0, min_lon: 0, max_lat: 1, max_lon: 1 },
          boundary_geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
                [0, 0],
              ],
            ],
          },
        },
        update_check: { method: 'sha256', last_checked: '2026-07-03T10:30:00Z' },
        files: [{ filename: 'f.grb2', url: 'https://example.org/f.grb2', sha256: 'x', size_bytes: 10 }],
      },
    ],
  };
}

test('starts empty with no cache file, refresh() populates it', async () => {
  const cacheFile = tmpCacheFile();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => ({ ok: true, json: async () => validCatalogJson() })) as any;
    const client = createCatalogClient({ url: 'https://example.org/catalog.json', cacheFile, pluginVersion: V1 });
    assert.equal(client.get().status, 'empty');
    const state = await client.refresh();
    assert.equal(state.status, 'cached');
    assert.equal(state.document?.sources.length, 1);
    assert.ok(state.fetchedAt);
    assert.equal(state.error, null);
    assert.ok(fs.existsSync(cacheFile));
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('a failed refresh() keeps serving the previously cached document, sets error', async () => {
  const cacheFile = tmpCacheFile();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => ({ ok: true, json: async () => validCatalogJson() })) as any;
    const client = createCatalogClient({ url: 'https://example.org/catalog.json', cacheFile, pluginVersion: V1 });
    await client.refresh();

    globalThis.fetch = (async () => {
      throw new Error('network down');
    }) as any;
    const state = await client.refresh();
    assert.equal(state.status, 'cached');
    assert.equal(state.document?.sources.length, 1); // unchanged, not nulled out
    assert.ok(state.error && /network down/.test(state.error));
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('loads the cached document from disk on startup (offline-first)', async () => {
  const cacheFile = tmpCacheFile();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => ({ ok: true, json: async () => validCatalogJson('from-disk') })) as any;
    const first = createCatalogClient({ url: 'https://example.org/catalog.json', cacheFile, pluginVersion: V1 });
    await first.refresh();

    // A brand new client instance, simulating a plugin restart with no network.
    globalThis.fetch = (async () => {
      throw new Error('should not be called on construction');
    }) as any;
    const second = createCatalogClient({ url: 'https://example.org/catalog.json', cacheFile, pluginVersion: V1 });
    const state = second.get();
    assert.equal(state.status, 'cached');
    assert.equal(state.document?.sources[0].id, 'from-disk');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('tolerates a missing/corrupt cache file', () => {
  const cacheFile = tmpCacheFile();
  fs.writeFileSync(cacheFile, '{not valid json');
  try {
    const client = createCatalogClient({ url: 'https://example.org/catalog.json', cacheFile, pluginVersion: V1 });
    assert.equal(client.get().status, 'empty');
  } finally {
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

// --- plugin-version stamp: refresh once after an upgrade ---------------------

function writeOldCache(cacheFile: string, pluginVersion: string | undefined, fetchedAt = new Date().toISOString()) {
  const shape: Record<string, unknown> = { fetchedAt, document: validCatalogJson('old') };
  if (pluginVersion !== undefined) shape.pluginVersion = pluginVersion;
  fs.writeFileSync(cacheFile, JSON.stringify(shape, null, 2));
}

/** Installs a counting fetch mock; returns a restore function and the counter. */
function mockFetch(impl: () => Promise<unknown>) {
  const original = globalThis.fetch;
  const counter = { calls: 0 };
  globalThis.fetch = (async () => {
    counter.calls++;
    return impl();
  }) as any;
  return { counter, restore: () => (globalThis.fetch = original) };
}

const okFetch = () => Promise.resolve({ ok: true, json: async () => validCatalogJson('new') });

test('cache from an older plugin version is stale; one refresh clears it and stamps the cache', async () => {
  const cacheFile = tmpCacheFile();
  writeOldCache(cacheFile, V1);
  const m = mockFetch(okFetch);
  try {
    const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V2 });
    assert.equal(client.get().document?.sources[0].id, 'old');
    assert.equal(client.isStale(24 * HOUR), true);
    if (client.isStale(24 * HOUR)) await client.refresh();
    assert.equal(m.counter.calls, 1);
    assert.equal(client.isStale(24 * HOUR), false);
    assert.equal(client.get().document?.sources[0].id, 'new');
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).pluginVersion, V2);
  } finally {
    m.restore();
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('cache without a pluginVersion (older plugin) is stale', () => {
  const cacheFile = tmpCacheFile();
  writeOldCache(cacheFile, undefined);
  try {
    const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 });
    assert.equal(client.isStale(24 * HOUR), true);
  } finally {
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('current cache (same version, fresh) is not stale and triggers no fetch', () => {
  const cacheFile = tmpCacheFile();
  writeOldCache(cacheFile, V1);
  const m = mockFetch(okFetch);
  try {
    const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 });
    assert.equal(client.isStale(24 * HOUR), false);
    assert.equal(m.counter.calls, 0);
  } finally {
    m.restore();
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('no cache at all is stale', () => {
  const cacheFile = tmpCacheFile();
  try {
    assert.equal(createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 }).isStale(24 * HOUR), true);
  } finally {
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('age-based staleness still applies with a matching version', () => {
  const cacheFile = tmpCacheFile();
  const fetchedAt = '2026-01-01T00:00:00.000Z';
  writeOldCache(cacheFile, V1, fetchedAt);
  try {
    const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 });
    const t0 = Date.parse(fetchedAt);
    assert.equal(client.isStale(24 * HOUR, t0 + 23 * HOUR), false);
    assert.equal(client.isStale(24 * HOUR, t0 + 25 * HOUR), true);
  } finally {
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

for (const [label, impl] of [
  ['network error', () => Promise.reject(new Error('network down'))],
  ['HTTP 500', () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) })],
  ['empty JSON body', () => Promise.resolve({ ok: true, json: async () => ({}) })],
  [
    'invalid document',
    () => Promise.resolve({ ok: true, json: async () => ({ ...validCatalogJson('bad'), catalog_schema_version: '99.0.0' }) }),
  ],
] as const) {
  test(`failed refresh (${label}) with an old-version cache keeps document, fetchedAt and file; stays stale`, async () => {
    const cacheFile = tmpCacheFile();
    writeOldCache(cacheFile, V1);
    const before = fs.readFileSync(cacheFile, 'utf8');
    const m = mockFetch(impl);
    try {
      const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V2 });
      const fetchedAt = client.get().fetchedAt;
      const state = await client.refresh(); // must not throw
      assert.equal(m.counter.calls, 1);
      assert.ok(state.error);
      assert.equal(state.status, 'cached');
      assert.equal(state.document?.sources[0].id, 'old');
      assert.equal(state.fetchedAt, fetchedAt);
      assert.equal(fs.readFileSync(cacheFile, 'utf8'), before);
      assert.equal(client.isStale(24 * HOUR), true);
    } finally {
      m.restore();
      fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
    }
  });
}

test('start() decision across a plugin upgrade and a restart: exactly one fetch in total', async () => {
  const cacheFile = tmpCacheFile();
  writeOldCache(cacheFile, V1);
  const m = mockFetch(okFetch);
  try {
    const start = async () => {
      const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V2 });
      if (client.isStale(24 * HOUR)) await client.refresh();
      return client;
    };
    await start();
    const second = await start();
    assert.equal(m.counter.calls, 1);
    assert.equal(second.isStale(24 * HOUR), false);
  } finally {
    m.restore();
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('a failed cache write after a successful fetch keeps the old state and stamp', async () => {
  const cacheFile = tmpCacheFile();
  writeOldCache(cacheFile, V1);
  const m = mockFetch(okFetch);
  try {
    const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V2 });
    const fetchedAt = client.get().fetchedAt;
    // Replace the cache file by a non-empty directory: renameSync onto it fails on every platform.
    fs.rmSync(cacheFile);
    fs.mkdirSync(cacheFile);
    fs.writeFileSync(path.join(cacheFile, 'blocker'), 'x');
    const state = await client.refresh(); // must not throw
    assert.equal(m.counter.calls, 1);
    assert.ok(state.error);
    assert.equal(state.document?.sources[0].id, 'old');
    assert.equal(state.fetchedAt, fetchedAt);
    assert.equal(client.isStale(24 * HOUR), true);
  } finally {
    m.restore();
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('an unparsable fetchedAt counts as stale', () => {
  const cacheFile = tmpCacheFile();
  writeOldCache(cacheFile, V1, 'not-a-date');
  try {
    const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 });
    assert.equal(client.isStale(24 * HOUR), true);
  } finally {
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('onRefreshed listeners run after a successful refresh only, and can unsubscribe', async () => {
  const cacheFile = tmpCacheFile();
  const originalFetch = globalThis.fetch;
  try {
    const client = createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 });
    const seen: number[] = [];
    const off = client.onRefreshed!((s) => seen.push(s.document?.sources.length ?? -1));
    client.onRefreshed!(() => {
      throw new Error('a failing listener does not break the refresh');
    });
    globalThis.fetch = (async () => ({ ok: true, json: async () => validCatalogJson() })) as any;
    const ok = await client.refresh();
    assert.equal(ok.status, 'cached');
    assert.equal(ok.error, null);
    globalThis.fetch = (async () => {
      throw new Error('network down');
    }) as any;
    await client.refresh();
    assert.deepEqual(seen, [1]);
    off();
    globalThis.fetch = (async () => ({ ok: true, json: async () => validCatalogJson() })) as any;
    await client.refresh();
    assert.deepEqual(seen, [1]);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});

test('a fetch that finishes after a newer one on the same cache file does not overwrite it', async () => {
  const cacheFile = tmpCacheFile();
  const originalFetch = globalThis.fetch;
  try {
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((r) => (releaseOld = r));
    globalThis.fetch = (async () => {
      await oldGate;
      return { ok: true, json: async () => validCatalogJson('old') };
    }) as any;
    const oldClient = createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 });
    const oldRefresh = oldClient.refresh();
    await new Promise((r) => setTimeout(r, 5));
    globalThis.fetch = (async () => ({ ok: true, json: async () => validCatalogJson('new') })) as any;
    const newClient = createCatalogClient({ url: URL, cacheFile, pluginVersion: V1 });
    await newClient.refresh();
    releaseOld();
    const late = await oldRefresh;
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(cached.document.sources[0].id, 'new');
    assert.equal(late.document?.sources[0].id, 'new', 'the late client adopts the newer cache');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(path.dirname(cacheFile), { recursive: true, force: true });
  }
});
