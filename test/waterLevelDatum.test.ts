// SPDX-FileCopyrightText: 2026 Marcel Verpaalen
// SPDX-License-Identifier: Apache-2.0

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  WATER_LEVEL_DATUMS,
  WATER_LEVEL_FILE_TAGS,
  WATER_LEVEL_METHOD_DATUMS,
  datumMethodPairAllowed,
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
