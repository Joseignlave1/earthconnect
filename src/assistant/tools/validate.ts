import { ASSISTANT_TOOLS, TOOL_LIMITS } from './contract.ts'
import type { JsonSchema, JsonSchemaObject, JsonValue, ToolError, ToolInput, ToolName } from './contract.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../../earth-score/planetShaderSchema.ts'

type Validation<T = unknown> = { ok: true; value: T } | { ok: false; error: ToolError }

function invalid(path: string, message: string, field?: string): Validation<never> {
  return {
    ok: false,
    error: {
      code: 'INVALID_ARGUMENTS',
      message: `${path || 'input'} ${message}. Correct the arguments and retry.`,
      details: { path, ...(field === undefined ? {} : { field }) },
    },
  }
}

type SchemaOf<T extends JsonSchema['type']> = Extract<JsonSchema, Readonly<{ type: T }>>

function childPath(path: string, key: string) {
  return path ? `${path}.${key}` : key
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const prototype: unknown = Object.getPrototypeOf(input)
  return prototype === Object.prototype || prototype === null
}

/** An omitted optional property without a default validates to undefined and stays omitted. */
function validateProperty(
  schema: JsonSchemaObject,
  key: string,
  source: Record<string, unknown>,
  path: string,
): Validation<JsonValue | undefined> {
  const property = schema.properties[key]
  if (Object.hasOwn(source, key)) return validate(property, source[key], path)
  if (property.default !== undefined) return validate(property, property.default, path)
  if (schema.required?.includes(key)) return invalid(path, 'is required')
  return { ok: true, value: undefined }
}

function validateObject(schema: JsonSchemaObject, input: unknown, path: string): Validation<JsonValue> {
  if (!isPlainObject(input)) return invalid(path, 'must be an object')
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(schema.properties, key)) return invalid(childPath(path, key), 'is not allowed')
  }
  const result: Record<string, JsonValue> = {}
  for (const key of Object.keys(schema.properties)) {
    const checked = validateProperty(schema, key, input, childPath(path, key))
    if (!checked.ok) return checked
    if (checked.value !== undefined) result[key] = checked.value
  }
  return { ok: true, value: result }
}

function validateArray(schema: SchemaOf<'array'>, input: unknown, path: string): Validation<JsonValue> {
  if (!Array.isArray(input)) return invalid(path, 'must be an array')
  if (schema.minItems !== undefined && input.length < schema.minItems) {
    return invalid(path, `must contain at least ${schema.minItems} item(s)`)
  }
  if (schema.maxItems !== undefined && input.length > schema.maxItems) {
    return invalid(path, `must contain at most ${schema.maxItems} item(s)`)
  }
  const result: JsonValue[] = []
  for (let index = 0; index < input.length; index++) {
    const checked = validate(schema.items, input[index], `${path}[${index}]`)
    if (!checked.ok) return checked
    result.push(checked.value)
  }
  return { ok: true, value: result }
}

function validateString(schema: SchemaOf<'string'>, input: unknown, path: string): Validation<JsonValue> {
  if (typeof input !== 'string') return invalid(path, 'must be a string')
  const length = Array.from(input).length
  if (schema.minLength !== undefined && length < schema.minLength) {
    return invalid(
      path,
      schema.minLength === 1 ? 'must not be empty' : `must have at least ${schema.minLength} characters`,
    )
  }
  if (schema.maxLength !== undefined && length > schema.maxLength) {
    return invalid(path, `must have at most ${schema.maxLength} characters`)
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(input)) {
    return invalid(path, `must match ${schema.pattern}`)
  }
  if (schema.enum && !schema.enum.includes(input)) {
    return invalid(path, 'must be one of the documented values', path.startsWith('fields[') ? input : undefined)
  }
  return { ok: true, value: input }
}

function validateNumber(schema: SchemaOf<'number' | 'integer'>, input: unknown, path: string): Validation<JsonValue> {
  if (typeof input !== 'number' || !Number.isFinite(input)) return invalid(path, 'must be a finite number')
  if (schema.type === 'integer' && !Number.isInteger(input)) return invalid(path, 'must be an integer')
  if (schema.minimum !== undefined && input < schema.minimum) return invalid(path, `must be at least ${schema.minimum}`)
  if (schema.maximum !== undefined && input > schema.maximum) return invalid(path, `must be at most ${schema.maximum}`)
  if (schema.enum && !schema.enum.includes(input)) return invalid(path, 'must be one of the documented values')
  return { ok: true, value: input }
}

function validateBoolean(schema: SchemaOf<'boolean'>, input: unknown, path: string): Validation<JsonValue> {
  if (typeof input !== 'boolean') return invalid(path, 'must be a boolean')
  if (schema.enum && !schema.enum.includes(input)) return invalid(path, 'must be one of the documented values')
  return { ok: true, value: input }
}

function validate(schema: JsonSchema, input: unknown, path: string): Validation<JsonValue> {
  switch (schema.type) {
    case 'object':
      return validateObject(schema, input, path)
    case 'array':
      return validateArray(schema, input, path)
    case 'string':
      return validateString(schema, input, path)
    case 'number':
    case 'integer':
      return validateNumber(schema, input, path)
    case 'boolean':
      return validateBoolean(schema, input, path)
  }
}

export function validateToolInput<N extends ToolName>(name: N, input: unknown): Validation<ToolInput<N>>
export function validateToolInput(name: string, input: unknown): Validation
export function validateToolInput(name: string, input: unknown): Validation {
  const tool = ASSISTANT_TOOLS.find(tool => tool.name === name)
  if (!tool) return invalid('name', `is unknown (${name}); choose a name from ASSISTANT_TOOLS`)
  const checked = validate(tool.inputSchema, input, '')
  if (!checked.ok) return checked

  if (name === 'compare_region') {
    const { bounds } = checked.value as ToolInput<'compare_region'>
    if (bounds.south >= bounds.north) return invalid('bounds.north', 'must be greater than bounds.south')
    if (bounds.west >= bounds.east)
      return invalid('bounds.east', 'must be greater than bounds.west; do not cross the antimeridian')
    if (bounds.north - bounds.south > TOOL_LIMITS.maxRegionSpanDeg) {
      return invalid('bounds.north', `must be within ${TOOL_LIMITS.maxRegionSpanDeg} degrees of bounds.south`)
    }
    if (bounds.east - bounds.west > TOOL_LIMITS.maxRegionSpanDeg) {
      return invalid('bounds.east', `must be within ${TOOL_LIMITS.maxRegionSpanDeg} degrees of bounds.west`)
    }
  }
  if (name === 'sample_planetary_point') {
    const { body, fields } = checked.value as ToolInput<'sample_planetary_point'>
    const allowed = new Set(
      PLANET_SHADER_FIELD_GROUPS[body].flatMap(({ group, fields }) => fields.map(field => `${group}.${field.name}`)),
    )
    for (const [index, field] of (fields ?? []).entries()) {
      if (!allowed.has(field))
        return invalid(`fields[${index}]`, `is unavailable for ${body}; read get_wgsl_reference`, field)
    }
  }
  return checked
}
