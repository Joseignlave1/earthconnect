import { EARTH_CELL_FIELDS } from '../../earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../../earth-score/planetShaderSchema.ts'

export function buildWgslReference(): string {
  const lines = [
    'fn score(cell: EarthCell) -> f32: return 0..1, or NO_SCORE to omit a cell.',
    'Built-ins: NO_DATA, NO_SCORE, has_data(x), moon_point(lat, lon), mars_point(lat, lon).',
    'Point coordinates must be constant, in degrees, north/east positive; bind the point to a let inside score or a helper.',
  ]
  for (const kind of ['measurement', 'coverage', 'coordinate'] as const) {
    lines.push(`EarthCell ${kind} fields (cell.name):`)
    for (const { name, unit, description } of EARTH_CELL_FIELDS.filter(field => field.kind === kind)) {
      lines.push(`${name} (${unit}): ${description}`)
    }
  }
  for (const body of ['moon', 'mars'] as const) {
    lines.push(`${body === 'moon' ? 'MoonPoint' : 'MarsPoint'} fields:`)
    for (const { group, fields } of PLANET_SHADER_FIELD_GROUPS[body]) {
      lines.push(fields.map(({ name, unit }) => `${group}.${name} (${unit})`).join(', '))
    }
  }
  lines.push('Check has_data before operating on fields. Compare dominant_lithology_code only for equality.')
  return lines.join('\n')
}
