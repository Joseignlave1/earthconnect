import type { ScoreShaderFieldName } from '../earth-score/index.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../earth-score/planetShaderSchema.ts'
import type { PointInspection } from './pointInspection.ts'

type InspectionWithMeasurements = Exclude<PointInspection, { kind: 'no-cell' }>
type Group = InspectionWithMeasurements['groups'][number]
type Measurement = Group['measurements'][number]

const earthCategories = ['Terrain', 'Climate', 'Surface temperature', 'Surface & geology', 'Data quality'] as const
type EarthCategory = (typeof earthCategories)[number]
const earthCategoryByField: Partial<Record<string, EarthCategory>> = {
  elevation_median_m: 'Terrain',
  slope_mean_deg: 'Terrain',
  relief_5km_m: 'Terrain',
  relief_21km_m: 'Terrain',
  tpi_5km_m: 'Terrain',
  tpi_21km_m: 'Terrain',
  annual_precip_mm: 'Climate',
  coldest_month_air_c: 'Climate',
  warmest_month_air_c: 'Climate',
  surface_day_c: 'Surface temperature',
  surface_night_c: 'Surface temperature',
  surface_mean_c: 'Surface temperature',
  surface_low_c: 'Surface temperature',
  surface_high_c: 'Surface temperature',
  surface_range_c: 'Surface temperature',
  bare_fraction: 'Surface & geology',
  permanent_snow_ice_fraction: 'Surface & geology',
  permafrost_fraction: 'Surface & geology',
  dominant_lithology_code: 'Surface & geology',
  landcover_valid_fraction: 'Data quality',
  terrain_valid_fraction: 'Data quality',
  permafrost_valid_fraction: 'Data quality',
  surface_day_valid_fraction: 'Data quality',
  surface_night_valid_fraction: 'Data quality',
  surface_paired_valid_fraction: 'Data quality',
} satisfies Record<ScoreShaderFieldName, EarthCategory>

export function inspectionCategories(result: InspectionWithMeasurements): Group[] {
  if (result.kind === 'planetary') return result.groups
  const measurements = result.groups.flatMap(group => group.measurements)
  return earthCategories.map(label => ({
    label,
    measurements: measurements.filter(({ id }) => earthCategoryByField[id] === label),
  }))
}

const planetaryFractionIds = new Set(
  Object.entries(PLANET_SHADER_FIELD_GROUPS).flatMap(([body, groups]) =>
    groups.flatMap(({ fields }) => fields.filter(({ unit }) => unit === '0–1').map(({ id }) => `${body}.${id}`)),
  ),
)
const fractionUnits = new Set(['fraction', 'areal_fraction', '1'])
const angleUnits = new Set(['°', 'deg', 'degree', 'degrees'])

const decimal = new Intl.NumberFormat('en', { maximumFractionDigits: 2 })
const smallDecimal = new Intl.NumberFormat('en', { maximumFractionDigits: 3 })
const scientific = new Intl.NumberFormat('en', { notation: 'scientific', maximumSignificantDigits: 3 })

export function formatInspectionNumber(value: number) {
  if (value === 0) return '0'
  const magnitude = Math.abs(value)
  if (magnitude > 0 && magnitude < 0.001) return scientific.format(value)
  // Keep small nonzero values visible at the display precision.
  if (magnitude > 0 && magnitude < 0.01) return smallDecimal.format(value)
  return decimal.format(value)
}

export function formatInspectionMeasurement({ id, unit, value }: Pick<Measurement, 'id' | 'unit'> & { value: number }) {
  const isFraction = unit === '0–1' || unit === '0-1' || (planetaryFractionIds.has(id) && fractionUnits.has(unit))
  if (isFraction && value >= 0 && value <= 1) {
    return { number: formatInspectionNumber(value * 100), unit: '%' }
  }
  return { number: formatInspectionNumber(value), unit: angleUnits.has(unit) ? '°' : unit }
}
