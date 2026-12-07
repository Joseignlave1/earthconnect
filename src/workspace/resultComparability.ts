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

// Track only the shader interface structs. A root is Earth, a planet, or a planet.group.
// A shared PointTerrain can carry different origins through different calls of the same helper.
type Roots = readonly string[]
type Bindings = Map<string, Roots>
type Span = { start: number; end: number }
type ShaderFunction = { parameters: { name: string; type: string }[]; body: Span; returnType: string }
const earthFields = new Set(EARTH_CELL_FIELDS.map(field => field.name))
const typedRoots: ReadonlyMap<string, Roots> = new Map([
  ['EarthCell', ['earth']],
  ['MoonPoint', ['moon']],
  ['MarsPoint', ['mars']],
])
const groups = new Map<string, ReadonlySet<string>>()
for (const body of ['moon', 'mars'] as const) {
  for (const group of PLANET_SHADER_FIELD_GROUPS[body]) {
    groups.set(body + '.' + group.group, new Set(group.fields.map(field => field.name)))
  }
}

class ShaderModule {
  readonly tokens: string[]
  readonly identifiers = new Set<string>()
  readonly functions = new Map<string, ShaderFunction>()
  readonly globals = new Map<string, Span>()
  readonly closing = new Map<number, number>()

  constructor(source: string) {
    this.tokens = Array.from(wgslTokens(source), token => {
      if (token.identifier) this.identifiers.add(token.text)
      return token.text
    })
    const stack: number[] = []
    for (const [i, token] of this.tokens.entries()) {
      if (['(', '{', '['].includes(token)) stack.push(i)
      if ([')', '}', ']'].includes(token)) {
        const open = stack.pop()
        if (open !== undefined) this.closing.set(open, i)
      }
    }
    for (let i = 0; i < this.tokens.length; i++) {
      if (this.tokens[i] === 'fn') i = this.indexFunction(i)
      else if (this.tokens[i] === 'const') i = this.indexConstant(i)
      else i = this.closing.get(i) ?? i
    }
  }

  until(start: number, end: number, delimiter: string) {
    for (let i = start; i < end; i++) {
      if (this.tokens[i] === delimiter) return i
      i = this.closing.get(i) ?? i
    }
    return end
  }

  arguments(start: number, end: number) {
    const spans: Span[] = []
    while (start < end) {
      const comma = this.until(start, end, ',')
      spans.push({ start, end: comma })
      start = comma + 1
    }
    return spans
  }

  private indexFunction(i: number) {
    const close = this.closing.get(i + 2)
    if (close === undefined) return i
    const open = this.until(close + 1, this.tokens.length, '{')
    const end = this.closing.get(open)
    if (end === undefined) return i
    const parameters = this.arguments(i + 3, close).map(span => {
      const colon = this.until(span.start, span.end, ':')
      return { name: this.tokens[colon - 1], type: this.tokens[colon + 1] }
    })
    this.functions.set(this.tokens[i + 1], {
      parameters,
      returnType: this.tokens[open - 1],
      body: { start: open + 1, end },
    })
    return end
  }

  private indexConstant(i: number) {
    const end = this.until(i + 1, this.tokens.length, ';')
    const equals = this.until(i + 2, end, '=')
    this.globals.set(this.tokens[i + 1], { start: equals + 1, end })
    return end
  }
}

class ScoreScanner {
  readonly references = { earth: new Set<string>(), planets: new Set<string>(), bodies: new Set<BodyId>() }
  private readonly returns = new Map<string, Roots>()
  private readonly constants: Bindings = new Map()
  private readonly module: ShaderModule
  private readonly live: ReadonlySet<BodyId>

  constructor(module: ShaderModule, bodies: readonly BodyId[]) {
    this.module = module
    this.live = new Set(bodies)
  }

  call(name: string, args: Roots[]): Roots {
    const fn = this.module.functions.get(name)
    if (fn) return this.visitFunction(name, fn, args)
    if (name === 'moon_point' || name === 'mars_point') {
      const body = name === 'moon_point' ? 'moon' : 'mars'
      if (!this.live.has(body)) return []
      this.references.bodies.add(body)
      return [body]
    }
    if (name === 'MoonPoint' || name === 'MarsPoint') {
      this.references.bodies.add(name === 'MoonPoint' ? 'moon' : 'mars')
    }
    return typedRoots.get(name) ?? []
  }

  private visitFunction(name: string, fn: ShaderFunction, args: Roots[]) {
    const bindings: Bindings = new Map()
    fn.parameters.forEach((param, i) => {
      bindings.set(param.name, args[i]?.length ? args[i] : (typedRoots.get(param.type) ?? []))
    })
    const key = JSON.stringify([name, ...bindings.values()])
    const cached = this.returns.get(key)
    if (cached) return cached
    this.returns.set(key, []) // Break cycles in incomplete editor input.
    const result = new Set<string>()
    this.block(fn.body, bindings, result)
    const roots = result.size ? [...result].sort() : (typedRoots.get(fn.returnType) ?? [])
    this.returns.set(key, roots)
    return roots
  }

  private lookup(name: string, bindings: Bindings) {
    const cached = bindings.get(name) ?? this.constants.get(name)
    if (cached) return cached
    const span = this.module.globals.get(name)
    if (!span) return []
    this.constants.set(name, [])
    const roots = this.expression(span, new Map())
    this.constants.set(name, roots)
    return roots
  }

  private member(roots: Roots, field: string): Roots {
    const next: string[] = []
    for (const root of roots) {
      const path = root + '.' + field
      if (groups.has(path)) next.push(path)
      else if (root === 'earth' && earthFields.has(field)) this.references.earth.add(field)
      else if (groups.get(root)?.has(field)) this.references.planets.add(path.replace('.', ':'))
    }
    return next
  }

  // Evaluate a primary and its member chain, recursively visiting call arguments before the callee.
  private primary(start: number, end: number, bindings: Bindings) {
    const { tokens, closing } = this.module
    const name = tokens[start]
    let next = start + 1
    let roots: Roots
    if (name === '(' && closing.has(start)) {
      next = (closing.get(start) ?? start) + 1
      roots = this.expression({ start: start + 1, end: next - 1 }, bindings)
    } else if (this.module.identifiers.has(name) && tokens[next] === '(' && closing.has(next)) {
      const close = closing.get(next) ?? next
      const args = this.module.arguments(next + 1, close).map(span => this.expression(span, bindings))
      roots = this.call(name, args)
      next = close + 1
    } else roots = this.lookup(name, bindings)
    while (next + 1 < end && tokens[next] === '.') {
      roots = this.member(roots, tokens[next + 1])
      next += 2
    }
    return { next, roots }
  }

  private expression({ start, end }: Span, bindings: Bindings): Roots {
    for (let i = start; i < end; ) {
      const primary = this.primary(i, end, bindings)
      if (i === start && primary.next === end) return primary.roots
      i = primary.next
    }
    return []
  }

  private declaration(i: number, end: number, bindings: Bindings, locals: Set<string>) {
    const { tokens } = this.module
    const equals = this.module.until(i + 2, end, '=')
    const type = tokens[i + 2] === ':' ? tokens[i + 3] : ''
    const roots = this.expression({ start: equals + 1, end }, bindings)
    locals.add(tokens[i + 1])
    bindings.set(tokens[i + 1], roots.length ? roots : (typedRoots.get(type) ?? []))
  }

  private block({ start, end }: Span, bindings: Bindings, returns: Set<string>): Set<string> {
    const { tokens, closing } = this.module
    const locals = new Set<string>()
    for (let i = start; i < end; ) {
      const token = tokens[i]
      if (token === '{') {
        const close = closing.get(i) ?? end
        const child = new Map(bindings)
        const childLocals = this.block({ start: i + 1, end: close }, child, returns)
        for (const [name, roots] of child) {
          if (childLocals.has(name) || !bindings.has(name)) continue
          const existing = bindings.get(name) ?? []
          bindings.set(name, [...new Set([...existing, ...roots])])
        }
        i = close + 1
      } else if (['let', 'var', 'const', 'return'].includes(token)) {
        const stop = this.module.until(i + 1, end, ';')
        if (token === 'return') {
          this.expression({ start: i + 1, end: stop }, bindings).forEach(root => returns.add(root))
        } else this.declaration(i, stop, bindings, locals)
        i = stop + 1
      } else if (bindings.has(token) && tokens[i + 1] === '=' && tokens[i + 2] !== '=') {
        const stop = this.module.until(i + 2, end, ';')
        bindings.set(token, this.expression({ start: i + 2, end: stop }, bindings))
        i = stop + 1
      } else i = this.primary(i, end, bindings).next
    }
    return locals
  }
}

function scanScore(source: string, bodies: readonly BodyId[]) {
  const scanner = new ScoreScanner(new ShaderModule(source), bodies)
  scanner.call('score', [])
  return scanner.references
}

export function usedVariableComparisons(source: string, bodies: readonly BodyId[]): ResultComparabilityNotice[] {
  const references = scanScore(source, bodies)
  const sampledBodies = references.bodies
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
    const matchedPlanets = new Set(comparisons.filter(item => item.body === body).map(item => item.planetaryField))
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
          ? 'The default mapping includes a counterpart. This query uses only the Earth side of that pair.'
          : 'This Earth field provides context outside the default Earth Index mapping.',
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
        warning:
          'This planetary channel has no mapped Earth counterpart in this query and remains contextual evidence.',
      })
    }
  }
  return notices
}
