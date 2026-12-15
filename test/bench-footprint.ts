// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

/**
 * Plugin footprint, run by `npm run bench` in a CHILD process (started with
 * --expose-gc) so the cost of loading the plugin's modules is inside the
 * measurement. Nothing is imported statically: the "before" numbers are taken
 * before `dist/index.js` is required. Prints one markdown table row.
 *
 * Steps: before -> import + construct + registerWithRouter (after load) ->
 * start() with default config on an empty data dir, a short settle delay for
 * the fire-and-forget work (catalog fetch fails offline) -> after start ->
 * wait out the auto-download boot tick (AUTO_DOWNLOAD_BOOT_DELAY_MS, 10 s,
 * which first runs the auto-download code) -> after boot tick -> stop().
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const gc = (globalThis as { gc?: () => void }).gc;
const snap = () => {
  gc?.();
  const m = process.memoryUsage();
  return { rss: m.rss / 1048576, heap: m.heapUsed / 1048576 };
};
const r2 = (x: number) => Math.round(x * 100) / 100;

const before = snap();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-tc-bench-start-'));
const { pluginConstructor } = await import('../dist/index.js');
const noop = () => {};
const app = {
  get: noop,
  emitPropertyValue: noop,
  getSelfPath: () => undefined,
  getDataDirPath: () => dataDir,
  setPluginStatus: noop,
  setPluginError: noop,
  handleMessage: noop,
};
const plugin = pluginConstructor(app);
const route = () => noop;
const router = {
  get: route,
  post: route,
  put: route,
  delete: route,
  access: () => ({ get: route, post: route, put: route, delete: route }),
};
plugin.registerWithRouter(router);
const loaded = snap();

const t = performance.now();
// Default config (deltas on), unroutable catalog URL so the refresh fails fast and offline.
plugin.start({ dataDir, catalogUrl: 'http://127.0.0.1:9/catalog.json' });
const startMs = performance.now() - t;
await new Promise((resolve) => setTimeout(resolve, 1500));
const started = snap();
// The auto-download boot tick fires after AUTO_DOWNLOAD_BOOT_DELAY_MS; wait for it (+ margin) and measure again.
const { AUTO_DOWNLOAD_BOOT_DELAY_MS } = await import('../dist/autoDownload.js');
await new Promise((resolve) => setTimeout(resolve, AUTO_DOWNLOAD_BOOT_DELAY_MS + 2000));
const afterBoot = snap();
plugin.stop();
fs.rmSync(dataDir, { recursive: true, force: true });

console.log(
  '| step | RSS before (MB) | RSS after load (MB) | RSS after start (MB) | RSS after boot tick (MB) | heap before (MB) | heap after load (MB) | heap after start (MB) | heap after boot tick (MB) | start() ms |',
);
console.log('|---|---|---|---|---|---|---|---|---|---|');
console.log(
  `| load + start, empty data dir | ${r2(before.rss)} | ${r2(loaded.rss)} | ${r2(started.rss)} | ${r2(afterBoot.rss)} | ${r2(before.heap)} | ${r2(loaded.heap)} | ${r2(started.heap)} | ${r2(afterBoot.heap)} | ${r2(startMs)} |`,
);
process.exit(0);
