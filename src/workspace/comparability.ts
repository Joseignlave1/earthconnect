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
    definition: 'Same physical quantity, reference, time statistic and spatial support; only unit conversion is needed.',
  },
  {
    classification: 'derived' as const,
    definition: 'Same terrain quantity from explicit calculations on elevation data, with scale or spatial-support limits.',
  },
  {
    classification: 'conceptual' as const,
    definition: 'An approximate analogue, proxy or preference; values are not interchangeable measurements.',
  },
] as const

const terrainWarning =
  'Terrain counterpart described by Earth Index as measured. The fields are derived from DEMs: Earth aggregates to 4 km cells, while the planetary values are 1 km point estimates; support differs, and the slope operators also differ.'
const thermalWarning =
  'Approximate thermal counterpart: Earth MODIS clear-sky 2023 composites and planetary model/composite values use different temporal definitions and statistics.'

const terrainPairs = [
  ['slope_mean_deg', 'slope_1km_deg'],
  ['relief_5km_m', 'relief_5km_m'],
  ['relief_21km_m', 'relief_21km_m'],
  ['tpi_5km_m', 'tpi_5km_m'],
  ['tpi_21km_m', 'tpi_21km_m'],
] as const

function comparison(
  earthField: string,
  body: BodyId,
  planetaryField: string,
  classification: ComparabilityClass,
  warning: string,
): VariableComparison {
  return { earthField, body, planetaryField, classification, warning }
}

export const VARIABLE_COMPARISONS: readonly VariableComparison[] = Object.freeze([
  ...terrainPairs.flatMap(([earthField, planetaryField]) =>
    (['moon', 'mars'] as const).map(body =>
      comparison(earthField, body, `terrain.${planetaryField}`, 'derived', terrainWarning),
    ),
  ),
  ...(['moon', 'mars'] as const).map(body =>
    comparison(
      'elevation_median_m',
      body,
      'terrain.elevation_m',
      'conceptual',
      'Different planetary elevation datums; Earth Index requires manual opt-in. Do not compare absolute heights as equivalent.',
    ),
  ),
  ...(['moon', 'mars'] as const).map(body =>
    comparison(
      'bare_fraction',
      body,
      'No planetary field (Earth preference only)',
      'conceptual',
      'This is an Earth analogue preference, not a planetary measurement or land mask.',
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
    'Earth uses paired day/night clear-sky composites; Mars uses a modeled annual mean. These statistics are not equivalent.',
  ),
  comparison(
    'surface_day_c',
    'moon',
    'temperature.noon_k',
    'conceptual',
    'Approximate lunar counterpart only; Earth daytime clear-sky composites and Diviner local-noon bolometric temperature differ in temporal definition.',
  ),
  comparison(
    'surface_night_c',
    'moon',
    'temperature.midnight_k',
    'conceptual',
    'Approximate lunar counterpart only; Earth nighttime clear-sky composites and Diviner local-midnight bolometric temperature differ in temporal definition.',
  ),
])

export function contextualOnlyEarthFields() {
  const matched = new Set(VARIABLE_COMPARISONS.map(item => item.earthField))
  return EARTH_CELL_FIELDS.filter(field => field.kind === 'measurement' && !matched.has(field.name)).map(field => field.name)
}

export function contextualOnlyPlanetaryFields(body: BodyId) {
  const matched = new Set(
    VARIABLE_COMPARISONS.filter(item => item.body === body)
      .map(item => item.planetaryField)
      .filter(field => field.startsWith('terrain.') || field.startsWith('temperature.')),
  )
  return PLANET_SHADER_FIELD_GROUPS[body].flatMap(group =>
    group.fields
      .map(field => `${group.group}.${field.name}`)
      .filter(name => !matched.has(name)),
  )
}
