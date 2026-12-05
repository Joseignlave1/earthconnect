export type ShaderFieldDocumentation = Readonly<{
  name: string
  type: string
  structName: string
  unit?: string
  description?: string
}>

export const WGSL_BUILTIN_DOCUMENTATION: Readonly<Record<string, string>> = {
  abs: 'Returns the absolute value.',
  clamp: 'Clamps a value between a lower and upper bound.',
  distance: 'Returns the distance between two points.',
  dot: 'Returns the dot product of two vectors.',
  exp: 'Raises e to the power of its argument.',
  length: 'Returns the magnitude of a vector.',
  max: 'Returns the larger of two values.',
  min: 'Returns the smaller of two values.',
  mix: 'Interpolates linearly between two values.',
  normalize: 'Returns a unit vector in the same direction.',
  pow: 'Raises the first argument to the power of the second.',
  select: 'Returns the first value when the condition is false, or the second when true.',
  smoothstep: 'Interpolates smoothly between two edge values.',
  sqrt: 'Returns the square root of a nonnegative value.',
  has_data: 'Returns true when this field contains a usable measurement.',
  NO_DATA: 'Sentinel for missing measurement values. Use has_data(value) before using a field in calculations.',
  moon_point: 'Return typed Moon measurements at a constant latitude and longitude in degrees.',
  mars_point: 'Return typed Mars measurements at a constant latitude and longitude in degrees.',
  NO_SCORE: 'Return this value to exclude the current cell from the map.',
}

function fieldComments(lines: readonly string[]) {
  let unit: string | undefined
  let description = ''
  const plain: string[] = []
  for (const line of lines) {
    const unitMatch = line.match(/^Unit:\s*(.+)$/)
    if (unitMatch) {
      unit = unitMatch[1].trim().replace(/\.$/, '')
      continue
    }
    const descriptionMatch = line.match(/^Description:\s*(.+)$/)
    if (descriptionMatch) {
      description = descriptionMatch[1].trim()
      continue
    }
    plain.push(line)
  }
  if (!description) {
    const text = plain.join(' ').trim()
    const match = text.match(/^(.*) \(([^()]*)\)\.?$/)
    if (match) {
      description = match[1]
      unit = unit ?? match[2]
    } else {
      description = text
    }
  }
  return { unit, description: description.replace(/\.$/, '') }
}

export function parseShaderFieldDocumentation(prelude: string): ShaderFieldDocumentation[] {
  const fields: ShaderFieldDocumentation[] = []
  const structs = prelude.matchAll(/struct\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g)
  for (const [, structName, body] of structs) {
    let comments: string[] = []
    for (const line of body.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (trimmed.startsWith('//')) {
        comments.push(trimmed.slice(2).trim())
        continue
      }
      const field = trimmed.match(/^([A-Za-z_]\w*)\s*:\s*([A-Za-z_]\w*)\s*,?$/)
      if (field) {
        const documentation = fieldComments(comments)
        fields.push({
          name: field[1],
          type: field[2],
          structName,
          ...(documentation.unit && { unit: documentation.unit }),
          ...(documentation.description && { description: documentation.description }),
        })
      }
      comments = []
    }
  }
  return fields
}

function ownerName(structName: string) {
  if (structName.startsWith('Moon')) return 'Moon'
  if (structName.startsWith('Mars')) return 'Mars'
  if (structName === 'EarthCell') return 'Earth'
  return 'Planetary'
}

function uniqueFields(fields: readonly ShaderFieldDocumentation[]) {
  const found = new Set<string>()
  return fields.filter(field => {
    const key = `${field.type}\0${field.unit ?? ''}\0${field.description ?? ''}`
    if (found.has(key)) return false
    found.add(key)
    return true
  })
}

function declaredType(source: string, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const typed = new RegExp(`\\b${escaped}\\s*:\\s*([A-Za-z_]\\w*)`).exec(source)?.[1]
  if (typed) return typed
  const sampled = new RegExp(`\\b(?:let|var|const)\\s+${escaped}\\s*=\\s*(moon_point|mars_point)\\s*\\(`).exec(
    source,
  )?.[1]
  if (sampled === 'moon_point') return 'MoonPoint'
  if (sampled === 'mars_point') return 'MarsPoint'
  return undefined
}

function typeAtPath(fields: readonly ShaderFieldDocumentation[], source: string, path: string) {
  const segments = path
    .split('.')
    .map(segment => segment.trim())
    .filter(Boolean)
  if (!segments.length) return undefined
  let type = declaredType(source, segments[0])
  if (!type) return undefined
  for (const segment of segments.slice(1)) {
    type = fields.find(field => field.structName === type && field.name === segment)?.type
    if (!type) return undefined
  }
  return type
}

export function shaderFieldsForReceiver(prelude: string, source: string, receiver: string) {
  const fields = parseShaderFieldDocumentation(prelude)
  const type = typeAtPath(fields, source, receiver)
  return type ? fields.filter(field => field.structName === type) : []
}

function matchingFields(fields: readonly ShaderFieldDocumentation[], name: string, preferredDocumentation = '') {
  const matches = uniqueFields(fields.filter(field => field.name === name))
  if (matches.length <= 1 || !preferredDocumentation) return matches
  const specific = matches.filter(field => field.description && preferredDocumentation.includes(field.description))
  return specific.length ? specific : matches
}

function formattedUnit(fields: readonly ShaderFieldDocumentation[]) {
  const variants = new Map<string, Set<string>>()
  for (const field of fields) {
    const unit = field.unit ?? 'not applicable'
    const owners = variants.get(unit) ?? new Set<string>()
    owners.add(ownerName(field.structName))
    variants.set(unit, owners)
  }
  if (variants.size === 1) return `Unit: ${variants.keys().next().value}`
  return `Unit: ${[...variants].map(([unit, owners]) => `${[...owners].join('/')} — ${unit}`).join('; ')}`
}

export function formatCompletionField(fields: readonly ShaderFieldDocumentation[]) {
  const unique = uniqueFields(fields)
  if (!unique.length) return undefined
  const descriptions = unique
    .filter(field => field.description)
    .map(field => {
      const owner = unique.length > 1 ? ` (${ownerName(field.structName)})` : ''
      return `Description${owner}: ${field.description}`
    })
  return {
    detail: `${unique.map(field => field.type).join(' / ')} · ${formattedUnit(unique)}`,
    documentation: descriptions.join('\n\n') || 'No description available.',
  }
}

export function formatHoverField(fields: readonly ShaderFieldDocumentation[]) {
  const unique = uniqueFields(fields)
  if (!unique.length) return undefined
  const formatted = formatCompletionField(unique)!
  return [
    `\`${unique[0].name}: ${unique.map(field => field.type).join(' / ')}\``,
    formatted.detail.slice(formatted.detail.indexOf(' · ') + 3),
    formatted.documentation,
  ]
}

export function shaderFieldHelp(
  prelude: string,
  source: string,
  name: string,
  receiver?: string,
  preferredDocumentation = '',
) {
  const allFields = parseShaderFieldDocumentation(prelude)
  const contextual = receiver ? shaderFieldsForReceiver(prelude, source, receiver) : []
  const candidates = contextual.some(field => field.name === name)
    ? contextual
    : receiver || preferredDocumentation
      ? allFields
      : []
  return matchingFields(candidates, name, preferredDocumentation)
}

export function completionReceiver(sourceBeforeCursor: string) {
  return sourceBeforeCursor.match(/([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\.\s*[A-Za-z_]*$/)?.[1]?.replace(/\s/g, '')
}

export function hoverReceiver(sourceBeforeField: string) {
  return sourceBeforeField.match(/([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\.\s*$/)?.[1]?.replace(/\s/g, '')
}
