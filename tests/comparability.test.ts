import { strict as assert } from 'node:assert'
import test from 'node:test'
import { EARTH_CELL_FIELDS } from '../src/earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../src/earth-score/planetShaderSchema.ts'
import {
  COMPARABILITY_POLICY,
  TERRAIN_COMPARISON_PAIRS,
  contextualOnlyEarthFields,
  contextualOnlyPlanetaryFields,
  VARIABLE_COMPARISONS,
} from '../src/workspace/comparability.ts'

test('comparability policy defines separate direct, derived, and conceptual meanings', () => {
  assert.deepEqual(
    COMPARABILITY_POLICY.map(item => item.classification),
    ['direct', 'derived', 'conceptual'],
  )
  assert.match(
    COMPARABILITY_POLICY[0].definition,
    /same physical quantity, reference, time statistic and spatial support/i,
  )
  assert.match(COMPARABILITY_POLICY[1].definition, /explicit calculations on elevation data/)
  assert.match(COMPARABILITY_POLICY[2].definition, /approximate analogue, proxy or preference/)
})

test('only the five documented terrain pairs are classified as derived', () => {
  const derived = VARIABLE_COMPARISONS.filter(item => item.classification === 'derived')
  assert.equal(derived.length, 10)
  for (const field of ['slope_mean_deg', 'relief_5km_m', 'relief_21km_m', 'tpi_5km_m', 'tpi_21km_m']) {
    assert.deepEqual(
      derived
        .filter(item => item.earthField === field)
        .map(item => item.body)
        .sort(),
      ['mars', 'moon'],
    )
  }
  assert.ok(derived.every(item => /4 km cells|spatial support differs/.test(item.warning)))
})

test('elevation, thermal analogues, and bare-ground preference carry their documented limits', () => {
  const elevation = VARIABLE_COMPARISONS.filter(item => item.earthField === 'elevation_median_m')
  assert.equal(elevation.length, 2)
  assert.ok(elevation.every(item => item.classification === 'conceptual' && /datums|datum/.test(item.warning)))

  const bare = VARIABLE_COMPARISONS.filter(item => item.earthField === 'bare_fraction')
  assert.equal(bare.length, 2)
  assert.ok(bare.every(item => item.classification === 'conceptual' && /land cover on Earth only/.test(item.warning)))
  assert.ok(bare.every(item => item.planetaryField.startsWith('No planetary field')))

  const thermal = VARIABLE_COMPARISONS.filter(item => item.earthField.startsWith('surface_'))
  assert.equal(thermal.length, 7)
  assert.ok(thermal.every(item => item.classification === 'conceptual' && /temporal|statistics/i.test(item.warning)))
  assert.ok(!thermal.some(item => item.earthField === 'surface_day_c' && item.body === 'mars'))
  assert.ok(!thermal.some(item => item.earthField === 'surface_night_c' && item.body === 'mars'))
})

test('unmapped channels remain contextual instead of being assigned an invented class', () => {
  assert.ok(contextualOnlyEarthFields().includes('annual_precip_mm'))
  assert.ok(contextualOnlyEarthFields().includes('permafrost_fraction'))
  assert.ok(contextualOnlyEarthFields().includes('dominant_lithology_code'))
  assert.ok(contextualOnlyPlanetaryFields('moon').includes('composition.feo_wt_percent'))
  assert.ok(contextualOnlyPlanetaryFields('mars').includes('minerals.olivine_fraction'))
  assert.equal(VARIABLE_COMPARISONS.length, 21)
  assert.equal(VARIABLE_COMPARISONS.filter(item => item.classification === 'direct').length, 0)
})

test('every mapped counterpart names an existing Earth or planetary shader field', () => {
  const earthFields = new Set(EARTH_CELL_FIELDS.map(field => field.name))
  for (const item of VARIABLE_COMPARISONS) {
    assert.ok(earthFields.has(item.earthField), `unknown Earth field: ${item.earthField}`)
    if (item.planetaryField.startsWith('No planetary field')) continue
    const [groupName, fieldName] = item.planetaryField.split('.')
    assert.ok(
      PLANET_SHADER_FIELD_GROUPS[item.body].some(
        group => group.group === groupName && group.fields.some(field => field.name === fieldName),
      ),
      `unknown ${item.body} field: ${item.planetaryField}`,
    )
    assert.ok(item.warning.length > 0, `missing warning for ${item.earthField} ↔ ${item.planetaryField}`)
  }
})

test('comparison charts and guide use the same labeled terrain pairs', () => {
  assert.equal(TERRAIN_COMPARISON_PAIRS.length, 5)
  for (const [earth, planet, label] of TERRAIN_COMPARISON_PAIRS) {
    assert.ok(label.trim())
    const pairs = VARIABLE_COMPARISONS.filter(item => item.classification === 'derived' && item.earthField === earth)
    assert.deepEqual(
      pairs.map(item => item.planetaryField),
      Array(2).fill('terrain.' + planet),
    )
  }
})

test('lunar absolute temperatures require the Celsius offset and carry temporal caveats', () => {
  const lunar = VARIABLE_COMPARISONS.filter(
    item => item.body === 'moon' && item.planetaryField.startsWith('temperature.'),
  )
  assert.equal(lunar.length, 4)
  assert.ok(lunar.every(item => /°C = K − 273.15/.test(item.warning) && /temporal/.test(item.warning)))
  assert.ok(contextualOnlyEarthFields().includes('surface_range_c'))
  assert.ok(contextualOnlyPlanetaryFields('moon').includes('temperature.range_k'))
})
