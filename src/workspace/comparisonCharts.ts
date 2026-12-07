import { SCORE_SHADER_FIELDS } from '../earth-score/custom-shader.ts'
import { planetaryShaderMeasurements, type PlanetaryShaderSample } from '../earth-score/planetShaderSchema.ts'
import type { EarthCellValues } from '../earth-score/read-cells.ts'
import { pointKey } from './planetaryPointCache.ts'
import type { Coordinates, InspectionReaders } from './pointInspection.ts'

type ComparisonRun = {
  busy: boolean
  shaderActive: boolean
  planetarySamples?: readonly PlanetaryShaderSample[]
}
export type ComparisonEngine = ComparisonRun & {
  inspection: Coordinates | null
  readCellAt: InspectionReaders['readCellAt']
}

export function comparisonReference(
  { busy, shaderActive, planetarySamples }: ComparisonRun,
  selectedKey: string,
): { message: string } | { reference: PlanetaryShaderSample } {
  if (!shaderActive) {
    return {
      message: busy ? 'Loading shader results…' : 'Run a shader with a Moon or Mars point to compare measurements.',
    }
  }
  const reference = planetarySamples?.find(sample => pointKey(sample) === selectedKey) ?? planetarySamples?.[0]
  return reference ? { reference } : { message: 'This shader run has no sampled Moon or Mars references.' }
}

// Earth Index's terrain counterparts share a physical quantity but differ in spatial support.
// Absolute elevation uses different datums. The thermal products use different statistics.
const terrainPairs = [
  ['slope_mean_deg', 'slope_1km_deg', 'Slope'],
  ['relief_5km_m', 'relief_5km_m', 'Relief · 5 km'],
  ['relief_21km_m', 'relief_21km_m', 'Relief · 21 km'],
  ['tpi_5km_m', 'tpi_5km_m', 'Topographic position · 5 km'],
  ['tpi_21km_m', 'tpi_21km_m', 'Topographic position · 21 km'],
] as const

export function comparisonRows(earth: EarthCellValues, sample: PlanetaryShaderSample) {
  // The shader schema expects the source spelling "degree" and reports its normalized unit as "degrees".
  const measurements = sample.measurements.map(measurement =>
    measurement.variableId === `${sample.body}.slope_1km` &&
    (measurement.unit === 'degrees' || measurement.unit === '°')
      ? { ...measurement, unit: 'degree' }
      : measurement,
  )
  const planetary = new Map(planetaryShaderMeasurements({ ...sample, measurements }).map(field => [field.field, field]))
  return terrainPairs.map(([earthField, planetField, label]) => {
    const unit = SCORE_SHADER_FIELDS.find(field => field.name === earthField)?.unit
    const match = planetary.get(`terrain.${planetField}`)
    // The planetary schema's “degrees” and Earth's “°” express the same angle at the same scale.
    const planetUnit = match?.unit === 'degrees' ? '°' : match?.unit
    const earthValue = earth[earthField]
    return {
      label,
      unit,
      earth: earthValue !== null && Number.isFinite(earthValue) ? earthValue : null,
      planet: unit === planetUnit ? (match?.value ?? null) : null,
    }
  })
}

export function comparisonScale(earth: number, planet: number) {
  const min = Math.min(0, earth, planet)
  const max = Math.max(0, earth, planet)
  const span = max - min
  const position = (value: number) => (span ? ((value - min) / span) * 100 : 0)
  return { min, max, zero: position(0), earth: position(earth), planet: position(planet) }
}
