import { wgslTokens } from '../earth-score/wgslLex.ts'

export type GeographicRegion = Readonly<{ south: number; north: number; west: number; east: number }>

export const geographicFields = [
  { name: 'south', label: 'South', limit: 90 },
  { name: 'north', label: 'North', limit: 90 },
  { name: 'west', label: 'West', limit: 180 },
  { name: 'east', label: 'East', limit: 180 },
] as const

export type GeographicDraft = Record<keyof GeographicRegion, string>

export function parseGeographicRegion(draft: GeographicDraft) {
  const region = { south: 0, north: 0, west: 0, east: 0 }
  for (const { name, label, limit } of geographicFields) {
    const text = draft[name].trim()
    const value = Number(text)
    if (!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(text) || !(Math.abs(value) <= limit)) {
      return { error: `${label} must be a number between −${limit}° and ${limit}°.`, field: name } as const
    }
    region[name] = value || 0
  }
  if (region.south >= region.north) return { error: 'North must be greater than South.', field: 'north' } as const
  if (region.west === region.east || (region.west === 180 && region.east === -180)) {
    return { error: 'West and East must enclose a nonzero longitude range.', field: 'east' } as const
  }
  return { region } as const
}

export function sameGeographicRegion(a: GeographicRegion | null, b: GeographicRegion | null) {
  return a === b || Boolean(a && b && geographicFields.every(({ name }) => a[name] === b[name]))
}

// Round toward the interior so an f32 comparison cannot admit a center just outside a decimal bound.
function boundLiteral(bound: number, lower: boolean) {
  const rounded = Math.fround(bound)
  let value = rounded
  if (lower ? rounded < bound : rounded > bound) {
    const bits = new Uint32Array(new Float32Array([rounded]).buffer)
    const positive = rounded > 0
    if (rounded === 0) bits[0] = lower ? 1 : 0x80000001
    else bits[0] += positive === lower ? 1 : -1
    value = new Float32Array(bits.buffer)[0]
  }
  return Number.isInteger(value) ? `${value}.0` : String(value)
}

export function composeGeographicShader(source: string, region: GeographicRegion | null) {
  if (!region) return { source }

  const identifiers = new Set<string>()
  const declarations: number[] = []
  let previous = ''
  for (const token of wgslTokens(source)) {
    if (token.identifier) identifiers.add(token.text)
    if (previous === 'fn' && token.text === 'score') declarations.push(token.offset)
    previous = token.text
  }
  // Leave missing or duplicate entry functions to the existing compiler diagnostics.
  if (declarations.length !== 1) return { source }

  let index = 0
  let alias: string
  do {
    // Five ASCII characters keep source positions and planetary call offsets intact.
    alias = `s${(index++).toString(36).padStart(4, '0')}`
    if (alias.length > 'score'.length) throw new Error('Could not allocate a private score function name.')
  } while (identifiers.has(alias))

  const [offset] = declarations
  const lines = source.split(/\r\n?|\n/)
  const preceding = source.slice(0, offset).split(/\r\n?|\n/)
  const originalScore = {
    line: preceding.length,
    column: preceding[preceding.length - 1].length + 1,
    length: 'score'.length,
  }
  const longitudeOperator = region.west > region.east ? '||' : '&&'
  // Keep the user's score call in uniform control flow as in the unwrapped shader.
  const wrapper = /* wgsl */ `
fn score(cell: EarthCell) -> f32 {
  let result = ${alias}(cell);
  let inside = has_data(cell.latitude_deg) && has_data(cell.longitude_deg) &&
    cell.latitude_deg >= ${boundLiteral(region.south, true)} && cell.latitude_deg <= ${boundLiteral(region.north, false)} &&
    (cell.longitude_deg >= ${boundLiteral(region.west, true)} ${longitudeOperator} cell.longitude_deg <= ${boundLiteral(region.east, false)});
  return select(NO_SCORE, result, inside);
}
`
  return {
    source: source.slice(0, offset) + alias + source.slice(offset + 'score'.length) + wrapper,
    wrapper: { alias, sourceLines: lines.length, originalScore },
  }
}
