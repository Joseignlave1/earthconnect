/**
 * Everything specific to the OpenAI Responses API: which request fields the chat may send, what the proxy fixes
 * itself, and how the call is forwarded. Another provider would get its own module like this one.
 */

export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
export const OPENAI_COMPACT_URL = 'https://api.openai.com/v1/responses/compact'

export type OpenAIConfig = {
  apiKey: string
  model: string
  allowedModels?: readonly string[]
  maxOutputTokens: number
  reasoningEffort?: string
}

export type BodyCheck = { ok: true; body: Record<string, unknown> } | { ok: false; message: string }

type JsonObject = Record<string, unknown>
type FieldCheck = (value: unknown) => string | undefined

const MAX_TOOLS = 32
const TOOL_KEYS = new Set(['type', 'name', 'description', 'parameters', 'strict'])
const ITEM_TYPES = new Set([
  'message',
  'function_call',
  'function_call_output',
  'reasoning',
  'compaction',
  'item_reference',
])
// Text only: images, files and audio cost far more and the chat never sends them.
const CONTENT_TYPES = new Set(['input_text', 'output_text', 'refusal'])
const INCLUDE_VALUES = new Set(['reasoning.encrypted_content'])
const TOOL_CHOICES = new Set(['auto', 'none', 'required'])
const REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const SERVICE_TIERS = new Set(['default', 'fast'])

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isString: FieldCheck = value => (typeof value === 'string' ? undefined : 'must be a string')
const isBoolean: FieldCheck = value => (typeof value === 'boolean' ? undefined : 'must be a boolean')

function checkContent(content: unknown, index: number) {
  if (typeof content === 'string') return undefined
  if (!Array.isArray(content)) return `input[${index}].content must be a string or an array`
  const part = content.find(entry => !isObject(entry) || !CONTENT_TYPES.has(String(entry.type)))
  if (part === undefined) return undefined
  return `input[${index}] has unsupported content ${isObject(part) ? `type "${String(part.type)}"` : 'part'}`
}

function checkItem(item: unknown, index: number) {
  if (!isObject(item)) return `input[${index}] must be an object`
  // An item without a type is the short form of a message: { role, content }.
  const type = item.type ?? 'message'
  if (!ITEM_TYPES.has(String(type))) return `input[${index}] has unsupported type "${String(type)}"`
  return type === 'message' ? checkContent(item.content, index) : undefined
}

const checkInput: FieldCheck = value => {
  if (typeof value === 'string') return value ? undefined : 'must not be empty'
  if (!Array.isArray(value) || value.length === 0) return 'must be a non-empty string or array'
  for (const [index, item] of value.entries()) {
    const problem = checkItem(item, index)
    if (problem) return problem
  }
  return undefined
}

function checkTool(tool: unknown, index: number) {
  if (!isObject(tool) || tool.type !== 'function') return `tools[${index}] must be a function tool`
  const extra = Object.keys(tool).find(key => !TOOL_KEYS.has(key))
  if (extra) return `tools[${index}] has unsupported field "${extra}"`
  if (typeof tool.name !== 'string' || !tool.name) return `tools[${index}].name must be a non-empty string`
  if (!isObject(tool.parameters)) return `tools[${index}].parameters must be a JSON schema object`
  return undefined
}

const checkTools: FieldCheck = value => {
  if (!Array.isArray(value)) return 'must be an array'
  if (value.length > MAX_TOOLS) return `must have at most ${MAX_TOOLS} tools`
  for (const [index, tool] of value.entries()) {
    const problem = checkTool(tool, index)
    if (problem) return problem
  }
  return undefined
}

const checkToolChoice: FieldCheck = value => {
  if (typeof value === 'string' && TOOL_CHOICES.has(value)) return undefined
  if (isObject(value) && value.type === 'function' && typeof value.name === 'string') return undefined
  return 'must be "auto", "none", "required" or { type: "function", name }'
}

const checkInclude: FieldCheck = value =>
  Array.isArray(value) && value.every(entry => INCLUDE_VALUES.has(entry))
    ? undefined
    : `may only contain ${[...INCLUDE_VALUES].map(entry => `"${entry}"`).join(', ')}`

const checkReasoning: FieldCheck = value => {
  if (!isObject(value)) return 'must be an object with "effort"'
  const extra = Object.keys(value).find(key => key !== 'effort')
  if (extra) return `has unsupported field "${extra}"`
  if (typeof value.effort !== 'string' || !REASONING_EFFORTS.has(value.effort)) {
    return `effort must be one of ${[...REASONING_EFFORTS].map(entry => `"${entry}"`).join(', ')}`
  }
  return undefined
}

const checkServiceTier: FieldCheck = value =>
  typeof value === 'string' && SERVICE_TIERS.has(value)
    ? undefined
    : `must be one of ${[...SERVICE_TIERS].map(entry => `"${entry}"`).join(', ')}`

/** The fields the chat may send. Anything else is refused rather than silently dropped. */
const FIELD_CHECKS: Record<string, FieldCheck> = {
  model: isString,
  input: checkInput,
  instructions: isString,
  tools: checkTools,
  tool_choice: checkToolChoice,
  parallel_tool_calls: isBoolean,
  previous_response_id: isString,
  stream: isBoolean,
  store: isBoolean,
  include: checkInclude,
  reasoning: checkReasoning,
  service_tier: checkServiceTier,
}

/** The fields the compact endpoint accepts from the chat. */
const COMPACT_FIELD_CHECKS: Record<string, FieldCheck> = {
  model: isString,
  input: checkInput,
  instructions: isString,
}

function resolveModel(rawModel: unknown, config: Pick<OpenAIConfig, 'model' | 'allowedModels'>) {
  if (rawModel === undefined) return { ok: true as const, model: config.model }
  const allowed = new Set([config.model, ...(config.allowedModels ?? [])])
  if (typeof rawModel !== 'string' || !allowed.has(rawModel)) {
    return {
      ok: false as const,
      message: `Field "model": must be one of ${[...allowed].map(m => `"${m}"`).join(', ')}.`,
    }
  }
  return { ok: true as const, model: rawModel }
}

function checkFields(raw: unknown, checks: Record<string, FieldCheck>): BodyCheck {
  if (!isObject(raw)) return { ok: false, message: 'The request body must be a JSON object.' }
  if (raw.input === undefined) return { ok: false, message: 'Field "input" is required.' }
  for (const [field, value] of Object.entries(raw)) {
    const check = checks[field]
    if (!check) return { ok: false, message: `Field "${field}" is not accepted by this proxy.` }
    const problem = check(value)
    if (problem) return { ok: false, message: `Field "${field}": ${problem}.` }
  }
  return { ok: true, body: raw }
}

/** Check the chat's request and add what the proxy decides: allowlisted model, output cap, default reasoning and storage. */
export function buildResponsesBody(raw: unknown, config: Omit<OpenAIConfig, 'apiKey'>): BodyCheck {
  const checked = checkFields(raw, FIELD_CHECKS)
  if (!checked.ok) return checked
  const resolved = resolveModel(checked.body.model, config)
  if (!resolved.ok) return resolved
  if (checked.body.service_tier === undefined) {
    return { ok: false, message: 'Field "service_tier" is required.' }
  }
  const reasoning = checked.body.reasoning ?? (config.reasoningEffort ? { effort: config.reasoningEffort } : undefined)
  return {
    ok: true,
    body: {
      ...checked.body,
      model: resolved.model,
      max_output_tokens: config.maxOutputTokens,
      // Not stored by OpenAI unless the chat asks for it (needed only for previous_response_id).
      store: checked.body.store ?? false,
      ...(reasoning ? { reasoning } : {}),
    },
  }
}

/** Check a /v1/responses/compact request and validate its model against the proxy's allowlist. */
export function buildCompactBody(raw: unknown, config: Pick<OpenAIConfig, 'model' | 'allowedModels'>): BodyCheck {
  const checked = checkFields(raw, COMPACT_FIELD_CHECKS)
  if (!checked.ok) return checked
  const resolved = resolveModel(checked.body.model, config)
  if (!resolved.ok) return resolved
  return { ok: true, body: { ...checked.body, model: resolved.model } }
}

export function forwardToOpenAI(
  body: Record<string, unknown>,
  apiKey: string,
  upstreamFetch: typeof fetch,
  signal?: AbortSignal,
  url = OPENAI_RESPONSES_URL,
) {
  return upstreamFetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
}
