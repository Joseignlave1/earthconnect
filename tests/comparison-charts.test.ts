import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SCORE_SHADER_FIELDS } from '../src/earth-score/custom-shader.ts'
import type { PlanetaryShaderMeasurement, PlanetaryShaderSample } from '../src/earth-score/planetShaderSchema.ts'
import type { EarthCellValues } from '../src/earth-score/read-cells.ts'
import { comparisonReference, comparisonRows, comparisonScale } from '../src/workspace/comparisonCharts.ts'

const earth = {
  ...Object.fromEntries(SCORE_SHADER_FIELDS.map(field => [field.name, null])),
  elevation_median_m: 42,
  slope_mean_deg: 0,
  relief_5km_m: 100,
  tpi_21km_m: -50,
  surface_high_c: 27,
} as EarthCellValues

function measurement(variableId: string, unit: string, decoded: number): PlanetaryShaderMeasurement {
  return { variableId, unit, decoded, status: 1, qualityFlags: [] }
}

test('charts use the documented terrain counterparts and preserve the signed measurements', () => {
  const moon: PlanetaryShaderSample = {
    body: 'moon',
    latitude: 0,
    longitude: 0,
    measurements: [
      measurement('moon.slope_1km', 'degree', 3.5),
      measurement('moon.relief_5km', 'm', 200),
      measurement('moon.tpi_21km', 'm', 75),
      measurement('moon.elevation', 'm', -425),
      measurement('moon.surface_max', 'K', 300),
    ],
  }

  assert.deepEqual(comparisonRows(earth, moon), [
    { label: 'Slope', unit: '°', earth: 0, planet: 3.5 },
    { label: 'Relief · 5 km', unit: 'm', earth: 100, planet: 200 },
    { label: 'Relief · 21 km', unit: 'm', earth: null, planet: null },
    { label: 'Topographic position · 5 km', unit: 'm', earth: null, planet: null },
    { label: 'Topographic position · 21 km', unit: 'm', earth: -50, planet: 75 },
  ])
})

test('unsupported units, missing or flagged values, and other bodies do not fill in missing data', () => {
  const mars: PlanetaryShaderSample = {
    body: 'mars',
    latitude: 0,
    longitude: 0,
    partial: true,
    measurements: [
      measurement('mars.slope_1km', 'radian', 0.1),
      { ...measurement('mars.relief_5km', 'm', 1), status: 2 },
      measurement('moon.relief_5km', 'm', 2),
      { ...measurement('mars.tpi_5km', 'm', 3), qualityFlags: ['semantic_review_required'] },
      measurement('mars.tpi_21km', 'm', Number.NaN),
      measurement('mars.relief_21km', 'm', 0),
    ],
  }

  assert.deepEqual(
    comparisonRows(earth, mars).map(row => row.planet),
    [null, null, 0, null, null],
  )
})

test('slope accepts equivalent degree units', () => {
  for (const unit of ['degree', 'degrees', '°']) {
    const rows = comparisonRows(earth, {
      body: 'mars',
      latitude: 0,
      longitude: 0,
      measurements: [measurement('mars.slope_1km', unit, 12)],
    })
    assert.deepEqual(rows[0], { label: 'Slope', unit: '°', earth: 0, planet: 12 })
  }
})

test('recovery, an idle preview, and a completed run without planetary references have distinct messages', () => {
  assert.deepEqual(comparisonReference({ busy: true, shaderActive: false, planetarySamples: undefined }, ''), {
    message: 'Loading shader results…',
  })
  assert.deepEqual(comparisonReference({ busy: false, shaderActive: false }, ''), {
    message: 'Run a shader with a Moon or Mars point to compare measurements.',
  })
  assert.deepEqual(comparisonReference({ busy: false, shaderActive: true, planetarySamples: [] }, ''), {
    message: 'This shader run has no sampled Moon or Mars references.',
  })
})

test('each bar group has its own zero-based scale, including signed and all-zero pairs', () => {
  assert.deepEqual(comparisonScale(2, 8), { min: 0, max: 8, zero: 0, earth: 25, planet: 100 })
  assert.deepEqual(comparisonScale(-20, 60), { min: -20, max: 60, zero: 25, earth: 0, planet: 100 })
  assert.deepEqual(comparisonScale(-8, -2), { min: -8, max: 0, zero: 100, earth: 0, planet: 75 })
  assert.deepEqual(comparisonScale(0, 0), { min: 0, max: 0, zero: 0, earth: 0, planet: 0 })
})
