// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { UTCEF_CHART_DATUMS } from '../dist/utcef.js';

import {
  WATER_LEVEL_DATUMS,
  WATER_LEVEL_FILE_TAGS,
  WATER_LEVEL_METHOD_DATUMS,
  datumMethodPairAllowed,
  resolveServedDatum,
  unknownServedDatum,
  waterLevelEligibility,
  waterLevelFileName,
} from '../dist/waterLevelDatum.js';

test('eligibility: chart datums pass, model-native and raw never, a missing datum is never defaulted', () => {
  assert.deepEqual(waterLevelEligibility('lat', 'official_grid'), { s100VerticalDatum: 23, s104Eligible: true });
  assert.equal(waterLevelEligibility('msl', 'model_mdt').s104Eligible, true);
  assert.deepEqual(waterLevelEligibility('msl', 'provider_field'), { s100VerticalDatum: 3, s104Eligible: true });
  assert.equal(waterLevelEligibility('mllw', 'provider_field').s100VerticalDatum, 12);
  assert.equal(waterLevelEligibility('model_native', 'raw').s104Eligible, false);
  assert.equal(waterLevelEligibility('lat', 'raw').s104Eligible, false);
  assert.equal(waterLevelEligibility(undefined, 'official_grid').s104Eligible, false);
  assert.equal(waterLevelEligibility('chs_cd', 'official_grid').s104Eligible, false, 'no S-100 code yet');
  assert.equal(waterLevelEligibility('lat', 'magic').s104Eligible, false);
});

test('every datum of the vocabulary has a file tag and the tags are the router-data#45 ones', () => {
  assert.deepEqual(Object.keys(WATER_LEVEL_FILE_TAGS).sort(), Object.keys(WATER_LEVEL_DATUMS).sort());
  assert.deepEqual(WATER_LEVEL_FILE_TAGS, {
    model_native: 'native',
    msl: 'msl',
    lat: 'lat',
    mllw: 'mllw',
    chs_cd: 'cd',
    igld85: 'igld85',
    lwd: 'lwd',
    bscd2000: 'bscd2000',
  });
});

test('method/datum pairs follow router-data#45 / #49', () => {
  assert.deepEqual(WATER_LEVEL_METHOD_DATUMS.raw, ['model_native']);
  assert.ok(datumMethodPairAllowed('msl', 'model_mean'));
  assert.ok(datumMethodPairAllowed('lwd', 'official_grid'));
  assert.ok(datumMethodPairAllowed('lat', 'tide_model_grid'));
  assert.ok(datumMethodPairAllowed('msl', 'provider_field'));
  assert.ok(!datumMethodPairAllowed('chs_cd', 'provider_field'));
  assert.ok(!datumMethodPairAllowed('lat', 'raw'));
  assert.ok(!datumMethodPairAllowed('lat', 'toString'), 'prototype keys are not methods');
});

test('waterLevelFileName builds <region>_wl_<tag>.grb2 and refuses an unknown datum', () => {
  assert.equal(waterLevelFileName('ibi', 'chs_cd'), 'ibi_wl_cd.grb2');
  assert.equal(waterLevelFileName('ibi', 'model_native'), 'ibi_wl_native.grb2');
  assert.equal(waterLevelFileName('ibi', 'nope'), null);
  assert.equal(waterLevelFileName('ibi', 'constructor'), null);
});

test('resolveServedDatum: direct eligibility first, a conversion only when the file itself is not eligible', () => {
  const grid = { toDatum: 'lat', method: 'tide_model_grid', grid: 'g1' };
  assert.deepEqual(resolveServedDatum('msl', 'model_mdt', [grid]), {
    eligible: true,
    s100VerticalDatum: 3,
    servedDatum: 'msl',
    fileDatum: 'msl',
    method: 'model_mdt',
  });
  const converted = resolveServedDatum('model_native', 'raw', [grid]);
  assert.equal(converted.eligible, true);
  assert.equal(converted.s100VerticalDatum, 23);
  assert.equal(converted.servedDatum, 'lat');
  assert.equal(converted.fileDatum, 'model_native');
  assert.deepEqual(converted.via, { toDatum: 'lat', grid: 'g1' });
});

test('resolveServedDatum: chart datum is preferred, a conversion that lands on an ineligible datum is skipped', () => {
  const msl = { toDatum: 'msl', method: 'official_grid', grid: 'msl-grid' };
  const lat = { toDatum: 'lat', method: 'official_grid', grid: 'lat-grid' };
  const mllw = { toDatum: 'mllw', method: 'official_grid', grid: 'mllw-grid' };
  assert.equal(resolveServedDatum('model_native', 'raw', [msl, mllw, lat]).via?.grid, 'lat-grid');
  assert.equal(resolveServedDatum('model_native', 'raw', [msl, mllw]).via?.grid, 'mllw-grid');
  const noCode = { toDatum: 'chs_cd', method: 'official_grid', grid: 'cd' };
  assert.equal(resolveServedDatum('model_native', 'raw', [noCode, msl]).via?.grid, 'msl-grid');
  // A conversion with no recorded method is not refused (only raw / unknown methods are).
  assert.equal(resolveServedDatum('model_native', 'raw', [{ toDatum: 'lat', method: undefined, grid: 'x' }]).via?.grid, 'x');
  assert.equal(resolveServedDatum('model_native', 'raw', [{ toDatum: 'lat', method: 'raw', grid: 'x' }]).eligible, false);
});

test('resolveServedDatum: not eligible keeps the direct reason, or the unusable grid reason when there is one; a datum is never defaulted', () => {
  const none = resolveServedDatum('model_native', 'raw', []);
  assert.equal(none.eligible, false);
  assert.match(none.reason!, /router-data#28/);
  const bad = resolveServedDatum('model_native', 'raw', [
    { toDatum: 'lat', method: 'tide_model_grid', grid: 'g', unusableReason: 'separation grid does not match the water-level grid' },
  ]);
  assert.equal(bad.eligible, false);
  assert.equal(bad.reason, 'separation grid does not match the water-level grid');
  assert.equal(bad.via, undefined);
  for (const d of [null, undefined, '']) {
    const r = resolveServedDatum(d, 'official_grid', [{ toDatum: 'lat', method: 'official_grid', grid: 'g' }]);
    assert.equal(r.fileDatum, null);
    assert.equal(r.servedDatum, 'unknown');
    assert.equal(r.eligible, false);
  }
  assert.equal(unknownServedDatum('why').eligible, false);
});

test('the catalog datum codes and the UTCEF chart datum codes agree on the shared datums', () => {
  assert.equal(WATER_LEVEL_DATUMS.lat, UTCEF_CHART_DATUMS.LAT);
  assert.equal(WATER_LEVEL_DATUMS.msl, UTCEF_CHART_DATUMS.MSL);
  assert.equal(WATER_LEVEL_DATUMS.mllw, UTCEF_CHART_DATUMS.MLLW);
  assert.deepEqual([UTCEF_CHART_DATUMS.LAT, UTCEF_CHART_DATUMS.MSL, UTCEF_CHART_DATUMS.MLLW], [23, 3, 12]);
});
