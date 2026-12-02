import { PLANET_NO_DATA } from '../../earth-score/planetShaderSchema.ts'
import { TOOL_LIMITS } from './contract.ts'
import type { JsonValue, ToolResult } from './contract.ts'

export function roundCoordinate(value: number): number | null {
  return Number.isFinite(value) ? Number(value.toFixed(3)) || 0 : null
}

export function roundScore(value: number): number | null {
  return Number.isFinite(value) ? Number(value.toFixed(3)) || 0 : null
}

export function roundMeasurement(value: number): number | null {
  if (!Number.isFinite(value) || value <= PLANET_NO_DATA) return null
  const rounded = Number(value.toPrecision(4))
  return Number.isFinite(rounded) ? rounded : null
}

function cloneJson(value: unknown, ancestors = new Set<object>()): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || value === null || ancestors.has(value)) throw new Error('Expected JSON data.')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) return Array.from(value, item => cloneJson(item, ancestors))
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new Error('Expected a plain JSON object.')
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item, ancestors)]))
  } finally {
    ancestors.delete(value)
  }
}

type JsonObject = { [key: string]: JsonValue }
type ArrayContainer = { array: JsonValue[]; owner: JsonObject }

function arraysIn(value: JsonValue, result: ArrayContainer[], owner?: JsonObject) {
  if (Array.isArray(value)) {
    if (value.length && owner) result.push({ array: value, owner })
    for (const item of value) arraysIn(item, result, owner)
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) arraysIn(item, result, value)
  }
}

/** Size includes the success envelope. Only array tails are removed; the input is never mutated. */
export function limitResult<T>(value: T, maxChars: number = TOOL_LIMITS.maxResultChars): ToolResult<T> {
  const failure = (message: string): ToolResult<T> => ({ ok: false, error: { code: 'INTERNAL', message } })
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    return failure('The response size limit must be a positive integer. Correct the configured limit and retry.')
  }
  let data: JsonValue
  try {
    data = cloneJson(value)
  } catch {
    return failure('The response contains non-JSON data. Return plain objects, arrays, and finite numbers, then retry.')
  }
  const size = () => JSON.stringify({ ok: true, data }).length
  while (size() > maxChars) {
    const candidates: ArrayContainer[] = []
    arraysIn(data, candidates)
    // Prefer the largest list so small, unrelated lists remain intact when possible.
    const target = candidates.sort((a, b) => JSON.stringify(b.array).length - JSON.stringify(a.array).length)[0]
    if (!target) {
      return failure(
        'The response exceeds the size limit after trimming arrays. Request fewer files or fields, or a smaller response.',
      )
    }
    target.owner.truncated = true
    let excess = size() - maxChars
    while (excess > 0) {
      // JsonValue never contains undefined, so undefined means the array is empty.
      const last = target.array.pop()
      if (last === undefined) break
      excess -= JSON.stringify(last).length + (target.array.length ? 1 : 0)
    }
  }
  return { ok: true, data: data as T }
}
