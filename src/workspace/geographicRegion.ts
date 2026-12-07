import type { GeographicRegion } from '../earth-score/custom-shader.ts'
export type { GeographicRegion } from '../earth-score/custom-shader.ts'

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
