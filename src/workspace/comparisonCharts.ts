import { SCORE_SHADER_FIELDS } from '../earth-score/custom-shader.ts'
import { planetaryShaderMeasurements, type PlanetaryShaderSample } from '../earth-score/planetShaderSchema.ts'
import type { EarthCellValues } from '../earth-score/read-cells.ts'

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
  const planetary = new Map(planetaryShaderMeasurements(sample).map(field => [field.field, field]))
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
