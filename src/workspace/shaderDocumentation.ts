import { wgslTokens } from '../earth-score/wgslLex.ts'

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

function readFields(prelude: string) {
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

export function matchingFields(fields: readonly ShaderFieldDocumentation[], name: string, preferredDocumentation = '') {
  const matches = fields.filter(field => field.name === name)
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

function fieldPresentation(fields: readonly ShaderFieldDocumentation[]) {
  const unique = uniqueFields(fields)
  if (!unique.length) return undefined
  const descriptions = unique
    .filter(field => field.description)
    .map(field => {
      const owner = unique.length > 1 ? ` (${ownerName(field.structName)})` : ''
      return `Description${owner}: ${field.description}`
    })
  return {
    type: [...new Set(unique.map(field => field.type))].join(' / '),
    unit: formattedUnit(unique),
    documentation: descriptions.join('\n\n') || 'No description available.',
  }
}

export function formatCompletionField(fields: readonly ShaderFieldDocumentation[]) {
  const field = fieldPresentation(fields)
  return field && { detail: `${field.type} · ${field.unit}`, documentation: field.documentation }
}

export function formatHoverField(fields: readonly ShaderFieldDocumentation[]) {
  const field = fieldPresentation(fields)
  return field ? [`\`${fields[0].name}: ${field.type}\``, field.unit, field.documentation] : []
}

type Token = ReturnType<typeof wgslTokens> extends Generator<infer T> ? T : never
type Bindings = Map<string, string | undefined | null>

function parenPairs(tokens: Token[]) {
  const stack: number[] = []
  const pairs = new Map<number, number>()
  for (const [i, token] of tokens.entries()) {
    if (token.text === '(') stack.push(i)
    if (token.text !== ')') continue
    const open = stack.pop()
    if (open !== undefined) {
      pairs.set(i, open)
      pairs.set(open, i)
    }
  }
  return pairs
}

function parameterBindings(tokens: Token[], start: number, end: number) {
  const bindings: Bindings = new Map()
  for (let i = start; i < end; i++) {
    if (tokens[i].identifier && tokens[i + 1]?.text === ':') bindings.set(tokens[i].text, tokens[i + 2]?.text)
  }
  return bindings
}

function functionResult(tokens: Token[], close: number) {
  let body = close + 1
  const hasArrow = tokens[body]?.text === '-' && tokens[body + 1]?.text === '>'
  const result = hasArrow && tokens[body + 2]?.identifier ? tokens[body + 2].text : undefined
  // Return types may have template arguments between the name and body.
  while (tokens[body] && !['{', ';', '}', 'fn'].includes(tokens[body].text)) body++
  return { body, result }
}

// Function return types are module-scoped, including declarations after the cursor.
// Each parameter list becomes visible only inside its own function body.
function functionSignatures(tokens: Token[], pairs: Map<number, number>) {
  const returns = new Map<string, string>()
  const parameters = new Map<number, Bindings>()
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text === 'struct' && tokens[i + 1]?.identifier) {
      const name = tokens[i + 1].text
      returns.set(name, name)
    }
    if (tokens[i].text !== 'fn' || tokens[i + 2]?.text !== '(') continue
    const close = pairs.get(i + 2)
    if (close === undefined) continue
    const { body, result } = functionResult(tokens, close)
    if (result) returns.set(tokens[i + 1].text, result)
    if (tokens[body]?.text !== '{') continue
    parameters.set(body, parameterBindings(tokens, i + 3, close))
  }
  return { returns, parameters }
}

function indexPrelude(prelude: string) {
  const fields = readFields(prelude)
  const structs = new Map<string, Map<string, ShaderFieldDocumentation>>()
  for (const field of fields) {
    let members = structs.get(field.structName)
    if (!members) {
      members = new Map()
      structs.set(field.structName, members)
    }
    members.set(field.name, field)
  }
  const tokens = [...wgslTokens(prelude)]
  const { returns } = functionSignatures(tokens, parenPairs(tokens))
  return { prelude, fields, structs, returns }
}

let cachedPrelude: ReturnType<typeof indexPrelude> | undefined
function documentation(prelude: string) {
  if (cachedPrelude?.prelude !== prelude) cachedPrelude = indexPrelude(prelude)
  return cachedPrelude
}

export function parseShaderFieldDocumentation(prelude: string): readonly ShaderFieldDocumentation[] {
  return documentation(prelude).fields
}

type Resolution = {
  tokens: Token[]
  pairs: Map<number, number>
  scopes: Bindings[]
  returns: Map<string, string>
  moduleSource?: string
  schema: ReturnType<typeof indexPrelude>
}

function bindingType(scopes: Bindings[], name: string) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i].has(name)) return scopes[i].get(name)
  }
}

let cachedModule: { source: string; returns: Map<string, string> } | undefined

function callType(ctx: Resolution, name: string) {
  const type = ctx.returns.get(name) ?? ctx.schema.returns.get(name)
  if (type || !ctx.moduleSource) return type
  // Helper files share module-level functions, but their local bindings are private.
  if (cachedModule?.source !== ctx.moduleSource) {
    const tokens = [...wgslTokens(ctx.moduleSource)]
    cachedModule = { source: ctx.moduleSource, returns: functionSignatures(tokens, parenPairs(tokens)).returns }
  }
  return cachedModule.returns.get(name)
}

// Walk the postfix expression backwards. Skip call arguments as a balanced group,
// but unwrap grouping parentheses so the inner expression supplies the receiver.
function expressionType(ctx: Resolution, end: number) {
  const members: string[] = []
  let type: string | undefined | null
  for (let i = end; i >= 0; i--) {
    const token = ctx.tokens[i]
    if (token.text === ')') {
      const open = ctx.pairs.get(i)
      if (open === undefined) return undefined
      const callee = ctx.tokens[open - 1]
      if (!callee?.identifier || callee.text === 'return') continue
      type = callType(ctx, callee.text)
      break
    }
    if (!token.identifier) return undefined
    if (ctx.tokens[i - 1]?.text === '.') {
      members.push(token.text)
      i--
      continue
    }
    type = bindingType(ctx.scopes, token.text)
    break
  }
  for (const member of members.reverse()) {
    if (!type) break
    const fields = ctx.schema.structs.get(type)
    if (fields && !fields.has(member)) return null
    type = fields?.get(member)?.type
  }
  return type
}

function bindDeclaration(ctx: Resolution, start: number, end: number) {
  const { tokens, scopes } = ctx
  const name = tokens[start + 1]
  if (!name?.identifier) return
  const type = tokens[start + 2]?.text === ':' ? tokens[start + 3]?.text : expressionType(ctx, end - 1)
  scopes[scopes.length - 1].set(name.text, type)
}

function receiverType(ctx: Resolution, parameters: Map<number, Bindings>, dot: number) {
  let declaration: number | undefined
  for (let i = 0; i < dot; i++) {
    switch (ctx.tokens[i].text) {
      case 'for':
        ctx.scopes.push(new Map())
        break
      case '{': {
        // A for initializer is in scope through the end of the loop body.
        const open = ctx.pairs.get(i - 1)
        const forBody = open !== undefined && ctx.tokens[open - 1]?.text === 'for'
        if (!forBody) ctx.scopes.push(parameters.get(i) ?? new Map())
        declaration = undefined
        break
      }
      case '}':
        if (ctx.scopes.length > 1) ctx.scopes.pop()
        declaration = undefined
        break
      case 'let':
      case 'var':
      case 'const':
        declaration = i
        break
      case ';':
        if (declaration !== undefined) bindDeclaration(ctx, declaration, i)
        declaration = undefined
        break
    }
  }
  return expressionType(ctx, dot - 1)
}

function memberDot(tokens: Token[], offset: number) {
  const next = tokens.findIndex(token => token.offset >= offset)
  let i = (next < 0 ? tokens.length : next) - 1
  const token = tokens[i]
  if (token?.identifier && offset <= token.offset + token.text.length) i--
  const receiver = tokens[i - 1]
  return tokens[i]?.text === '.' && (receiver?.identifier || receiver?.text === ')') ? i : undefined
}

/** Undefined outside member access, an empty list for a known type with no documented members. */
export function shaderFieldsAt(prelude: string, source: string, offset: number, moduleSource?: string) {
  const tokens = [...wgslTokens(source)]
  const dot = memberDot(tokens, offset)
  if (dot === undefined) return undefined
  const schema = documentation(prelude)
  const pairs = parenPairs(tokens)
  const { returns, parameters } = functionSignatures(tokens, pairs)
  const type = receiverType(
    {
      tokens,
      pairs,
      returns,
      schema,
      scopes: [new Map()],
      moduleSource: moduleSource === source ? undefined : moduleSource,
    },
    parameters,
    dot,
  )
  if (type === undefined) return schema.fields
  return type ? Array.from(schema.structs.get(type)?.values() ?? []) : []
}

/** The analyzer owns the signature. Add only metadata absent from its hover. */
export function missingHoverMetadata(analyzer: readonly string[], local: readonly string[]) {
  const existing = analyzer.join('\n').replace(/\\([_*])/g, '$1')
  return local
    .flatMap(block => block.split('\n\n'))
    .filter(line => {
      const label = /^(Unit|Description(?: \([^)]+\))?):\s*/.exec(line)
      if (!label) return false
      if (existing.toLowerCase().includes(label[0].trim().toLowerCase())) return false
      const value = line.slice(label[0].length)
      return label[1] === 'Unit' ? !existing.includes(`(${value})`) : !existing.includes(value)
    })
}
