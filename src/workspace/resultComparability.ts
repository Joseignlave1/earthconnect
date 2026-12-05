import { EARTH_CELL_FIELDS } from '../earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../earth-score/planetShaderSchema.ts'
import type { BodyId } from '../explorerData.ts'
import { wgslTokens } from '../earth-score/wgslLex.ts'
import { VARIABLE_COMPARISONS, type ComparabilityClass } from './comparability.ts'

export type ResultComparabilityNotice = Readonly<{
  id: string
  body: BodyId
  earthField: string
  planetaryField: string
  classification: ComparabilityClass | null
  warning: string
}>

type Root = Readonly<{ body: 'earth' | BodyId; group?: string }>
type Token = ReturnType<typeof wgslTokens> extends Generator<infer Value> ? Value : never

function bodyForType(name: string): BodyId | undefined {
  if (name === 'MoonPoint') return 'moon'
  if (name === 'MarsPoint') return 'mars'
}

function typedRoots(tokens: readonly Token[]) {
  const roots = new Map<string, Root>()
  for (let index = 0; index < tokens.length - 2; index++) {
    const token = tokens[index]
    const next = tokens[index + 1]
    const type = tokens[index + 2]
    if (!token.identifier || next.text !== ':' || !type.identifier) continue
    if (type.text === 'EarthCell') roots.set(token.text, { body: 'earth' })
    const body = bodyForType(type.text)
    if (body) roots.set(token.text, { body })
  }
  return roots
}

function pointAliases(tokens: readonly Token[], roots: Map<string, Root>) {
  for (let index = 0; index < tokens.length - 4; index++) {
    if (!['let', 'var', 'const'].includes(tokens[index].text)) continue
    const name = tokens[index + 1]
    if (!name.identifier) continue
    if (tokens[index + 2].text === '=' && tokens[index + 3].identifier) {
      const body = tokens[index + 3].text === 'moon_point'
        ? 'moon'
        : tokens[index + 3].text === 'mars_point'
          ? 'mars'
          : undefined
      if (body && tokens[index + 4].text === '(') roots.set(name.text, { body })
    }
  }
}

function pointGroupAlias(tokens: readonly Token[], index: number, roots: ReadonlyMap<string, Root>) {
  if (!['let', 'var', 'const'].includes(tokens[index].text) || index + 5 >= tokens.length) return
  const name = tokens[index + 1]
  const source = tokens[index + 3]
  const member = tokens[index + 5]
  if (!name.identifier || tokens[index + 2].text !== '=' || !source.identifier) return
  if (tokens[index + 4].text !== '.' || !member.identifier) return
  const parent = roots.get(source.text)
  if (!parent || parent.body === 'earth') return
  const group = PLANET_SHADER_FIELD_GROUPS[parent.body].find(item => item.group === member.text)
  return group && { body: parent.body, group: group.group }
}

function groupAliases(tokens: readonly Token[], roots: Map<string, Root>) {
  // Resolve aliases to point groups, such as `let terrain = lunar.terrain`.
  for (let index = 0; index < tokens.length - 5; index++) {
    const name = tokens[index + 1]
    if (!name.identifier) continue
    const alias = pointGroupAlias(tokens, index, roots)
    if (alias) roots.set(name.text, alias)
  }
}

function rootsInShader(tokens: readonly Token[]) {
  const roots = typedRoots(tokens)
  pointAliases(tokens, roots)
  groupAliases(tokens, roots)
  return roots
}

function referencedFields(tokens: readonly Token[], roots: ReadonlyMap<string, Root>) {
  const earth = new Set<string>()
  const planets = new Set<string>()
  const earthNames = new Set(EARTH_CELL_FIELDS.map(field => field.name))
  for (let index = 0; index < tokens.length - 2; index++) {
    const rootName = tokens[index]
    if (!rootName.identifier || tokens[index + 1].text !== '.' || !tokens[index + 2].identifier) continue
    const root = roots.get(rootName.text)
    if (!root) continue
    if (root.body === 'earth' && earthNames.has(tokens[index + 2].text)) {
      earth.add(tokens[index + 2].text)
      continue
    }
    const first = tokens[index + 2].text
    if (root.body === 'earth') continue
    const second = tokens[index + 3]?.text === '.' && tokens[index + 4]?.identifier
      ? tokens[index + 4].text
      : undefined
    const groupName = root.group ?? first
    const fieldName = root.group ? first : second
    if (!fieldName) continue
    const group = PLANET_SHADER_FIELD_GROUPS[root.body].find(item => item.group === groupName)
    if (group?.fields.some(field => field.name === fieldName)) planets.add(`${root.body}:${groupName}.${fieldName}`)
  }
  return { earth, planets }
}

export function usedVariableComparisons(source: string, bodies: readonly BodyId[]): ResultComparabilityNotice[] {
  if (!bodies.length) return []
  const tokens = [...wgslTokens(source)]
  const roots = rootsInShader(tokens)
  const references = referencedFields(tokens, roots)
  const sampledBodies = new Set(bodies)
  const comparisons = VARIABLE_COMPARISONS.filter(item => {
    if (!sampledBodies.has(item.body) || !references.earth.has(item.earthField)) return false
    if (item.planetaryField.startsWith('No planetary field')) return true
    return references.planets.has(`${item.body}:${item.planetaryField}`)
  })
  const notices: ResultComparabilityNotice[] = comparisons.map(item => ({
    ...item,
    id: `${item.body}:${item.earthField}:${item.planetaryField}`,
  }))
  for (const body of sampledBodies) {
    const matchedEarth = new Set(comparisons.filter(item => item.body === body).map(item => item.earthField))
    const matchedPlanets = new Set(
      comparisons.filter(item => item.body === body).map(item => item.planetaryField),
    )
    for (const earthField of references.earth) {
      if (matchedEarth.has(earthField)) continue
      const known = VARIABLE_COMPARISONS.some(item => item.body === body && item.earthField === earthField)
      notices.push({
        id: `${body}:${earthField}:contextual`,
        body,
        earthField,
        planetaryField: known ? 'Mapped counterpart is not used in this query' : 'No mapped counterpart',
        classification: null,
        warning: known
          ? 'Earth Index documents a counterpart, but this query does not use that planetary field; no cross-body class is applied to this result.'
          : 'No Earth-indexed planetary counterpart is documented for this field; treat it as contextual evidence, not a cross-body equivalent.',
      })
    }
    for (const planetaryField of references.planets) {
      const [planetBody] = planetaryField.split(':')
      if (planetBody !== body || matchedPlanets.has(planetaryField.slice(planetBody.length + 1))) continue
      notices.push({
        id: `${body}:contextual:${planetaryField}`,
        body,
        earthField: 'No matched Earth field in this query',
        planetaryField: planetaryField.slice(planetBody.length + 1),
        classification: null,
        warning: 'This planetary channel has no mapped Earth counterpart in this query and remains contextual evidence.',
      })
    }
  }
  return notices
}
