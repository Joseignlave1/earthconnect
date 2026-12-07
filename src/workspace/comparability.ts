import { EARTH_CELL_FIELDS } from '../earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../earth-score/planetShaderSchema.ts'
import type { BodyId } from '../explorerData.ts'

export type ComparabilityClass = 'direct' | 'derived' | 'conceptual'

export type VariableComparison = Readonly<{
  earthField: string
  body: BodyId
  planetaryField: string
  classification: ComparabilityClass
  warning: string
}>

export const COMPARABILITY_POLICY = [
  {
    classification: 'direct' as const,
    definition:
      'Same physical quantity, reference, time statistic and spatial support. Values can be compared after unit conversion.',
  },
  {
    classification: 'derived' as const,
    definition:
      'Same terrain quantity from explicit calculations on elevation data, with scale or spatial-support limits.',
  },
  {
    classification: 'conceptual' as const,
    definition: 'An approximate analogue, proxy or preference. The relationship depends on the query.',
  },
] as const

const terrainWarning =
  'Spatial support differs. Earth aggregates DEM estimates to 4 km cells. The planetary calculation uses a local DEM sampled at 1 km intervals.'
const thermalWarning =
  'Earth uses extrema of clear-sky MODIS composite means from 2023. The planetary extrema have different temporal support.'

export const TERRAIN_COMPARISON_PAIRS = [
  ['slope_mean_deg', 'slope_1km_deg', 'Slope'],
  ['relief_5km_m', 'relief_5km_m', 'Relief · 5 km'],
  ['relief_21km_m', 'relief_21km_m', 'Relief · 21 km'],
  ['tpi_5km_m', 'tpi_5km_m', 'Topographic position · 5 km'],
  ['tpi_21km_m', 'tpi_21km_m', 'Topographic position · 21 km'],
] as const

function comparison(
  earthField: string,
  body: BodyId,
  planetaryField: string,
  classification: ComparabilityClass,
  warning: string,
): VariableComparison {
  const lunarTemperature = body === 'moon' && planetaryField.startsWith('temperature.')
  return {
    earthField,
    body,
    planetaryField,
    classification,
    warning: lunarTemperature ? warning + ' Convert lunar temperatures with °C = K − 273.15.' : warning,
  }
}

export const VARIABLE_COMPARISONS: readonly VariableComparison[] = Object.freeze([
  ...TERRAIN_COMPARISON_PAIRS.flatMap(([earthField, planetaryField]) =>
    (['moon', 'mars'] as const).map(body =>
      comparison(
        earthField,
        body,
        `terrain.${planetaryField}`,
        'derived',
        earthField === 'slope_mean_deg' ? terrainWarning + ' The slope operators also differ.' : terrainWarning,
      ),
    ),
  ),
  ...(['moon', 'mars'] as const).map(body =>
    comparison(
      'elevation_median_m',
      body,
      'terrain.elevation_m',
      'conceptual',
      'Earth and planetary DEMs use different elevation datums. Earth Index requires manual opt-in to compare absolute heights.',
    ),
  ),
  ...(['moon', 'mars'] as const).map(body =>
    comparison(
      'bare_fraction',
      body,
      'No planetary field (Earth preference only)',
      'conceptual',
      'Bare-ground fraction expresses a preference for terrestrial analogues. It describes land cover on Earth only.',
    ),
  ),
  ...(['moon', 'mars'] as const).flatMap(body =>
    (['surface_low_c', 'surface_high_c'] as const).map((earthField, index) =>
      comparison(
        earthField,
        body,
        `temperature.${index === 0 ? 'min' : 'max'}${body === 'moon' ? '_k' : '_c'}`,
        'conceptual',
        thermalWarning,
      ),
    ),
  ),
  comparison(
    'surface_mean_c',
    'mars',
    'temperature.mean_c',
    'conceptual',
    'Earth uses paired day/night clear-sky composites. Mars uses a modeled annual mean. The two statistics summarize different observations.',
  ),
  comparison(
    'surface_day_c',
    'moon',
    'temperature.noon_k',
    'conceptual',
    'Earth daytime clear-sky composites and Diviner local-noon bolometric temperature differ in temporal definition.',
  ),
  comparison(
    'surface_night_c',
    'moon',
    'temperature.midnight_k',
    'conceptual',
    'Earth nighttime clear-sky composites and Diviner local-midnight bolometric temperature differ in temporal definition.',
  ),
])

export function contextualOnlyEarthFields() {
  const matched = new Set(VARIABLE_COMPARISONS.map(item => item.earthField))
  return EARTH_CELL_FIELDS.filter(field => field.kind === 'measurement' && !matched.has(field.name)).map(
    field => field.name,
  )
}

export function contextualOnlyPlanetaryFields(body: BodyId) {
  const matched = new Set(VARIABLE_COMPARISONS.filter(item => item.body === body).map(item => item.planetaryField))
  return PLANET_SHADER_FIELD_GROUPS[body].flatMap(group =>
    group.fields.map(field => `${group.group}.${field.name}`).filter(name => !matched.has(name)),
  )
}
