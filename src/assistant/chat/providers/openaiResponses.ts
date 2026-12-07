import {
  type AssistantModel,
  DEFAULT_CONTEXT_LIMIT_TOKENS,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_SERVICE_TIER,
  type HistoryMessage,
  type ModelConversation,
  ModelError,
  type ModelEvent,
  type ModelRequest,
  type ModelToolCall,
  type ModelUsage,
} from '../modelClient.ts'
import { readServerSentEvents } from '../sse.ts'

/**
 * OpenAI Responses API through the assistant proxy (assistant-proxy/). The conversation lives here, in the browser,
 * and is sent whole on each request: the proxy defaults to `store: false`, so OpenAI keeps nothing. Output items,
 * encrypted reasoning included, are sent back exactly as received.
 */

type Item = Record<string, unknown>
type RawUsage = {
  input_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
  output_tokens?: number
  output_tokens_details?: { reasoning_tokens?: number }
}
type StreamEvent = {
  type?: string
  delta?: string
  item?: Item
  code?: string
  message?: string
  response?: { usage?: RawUsage; error?: { message?: string }; incomplete_details?: { reason?: string } }
}
type StreamState = { output: Item[]; completed: boolean; usage?: ModelUsage }

/**
 * Only compact once the conversation crosses a token or serialized-size threshold: rewriting earlier items on every
 * turn invalidates OpenAI's prompt prefix cache.
 */
export const DEFAULT_COMPACT_INPUT_TOKENS = DEFAULT_CONTEXT_LIMIT_TOKENS
const DEFAULT_COMPACT_HISTORY_CHARS = 256 * 1024
const COMPACT_OUTPUT_CHARS = 600
const OMITTED_OUTPUT = JSON.stringify({
  omitted: 'Earlier tool result removed to save context. Call the tool again if you need it.',
})

export type OpenAIResponsesOptions = {
  url: string
  compactUrl?: string
  fetch?: typeof fetch
  compactInputTokens?: number
  compactHistoryChars?: number
}

function requestBody(request: ModelRequest, input: readonly Item[]) {
  return {
    model: request.model ?? DEFAULT_MODEL,
    input,
    instructions: request.instructions,
    tools: request.tools.map(({ name, description, parameters }) => ({
      type: 'function',
      name,
      description,
      parameters,
      // The tool contract's own validator handles optional fields; strict mode would reject them.
      strict: false,
    })),
    stream: true,
    include: ['reasoning.encrypted_content'],
    // The tool loop executes calls sequentially, so batching read/view calls avoids extra roundtrips safely.
    parallel_tool_calls: true,
    reasoning: { effort: request.reasoningEffort ?? DEFAULT_REASONING_EFFORT },
    service_tier: request.serviceTier ?? DEFAULT_SERVICE_TIER,
  }
}

async function failureFrom(response: Response) {
  let code = `http_${response.status}`
  let message = `The assistant service answered with status ${response.status}.`
  try {
    const { error } = (await response.json()) as { error?: { code?: unknown; message?: unknown } }
    if (typeof error?.code === 'string') code = error.code
    if (typeof error?.message === 'string' && error.message) message = error.message
  } catch {
    /* Not JSON: keep the status message. */
  }
  return new ModelError(code, message)
}

async function postJson(send: typeof fetch, url: string, body: unknown, signal: AbortSignal): Promise<Response> {
  let response: Response
  try {
    response = await send(url, {
      method: 'POST',
      // The site runs under COEP credentialless; the proxy never needs cookies.
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw new ModelError('unreachable', `Couldn't reach the assistant service at ${url}. ${String(error)}`)
  }
  if (!response.ok) throw await failureFrom(response)
  return response
}

async function postStream(send: typeof fetch, url: string, body: unknown, signal: AbortSignal) {
  const response = await postJson(send, url, body, signal)
  if (!response.body) throw new ModelError('empty', 'The assistant service sent an empty reply.')
  return response.body
}

function toUsage(usage: RawUsage | undefined): ModelUsage | undefined {
  if (!usage) return undefined
  return {
    inputTokens: usage.input_tokens ?? 0,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
  }
}

function failureEvent(event: StreamEvent): ModelError | undefined {
  if (event.type === 'error') return new ModelError(event.code ?? 'error', event.message ?? 'The model failed.')
  if (event.type === 'response.failed') {
    return new ModelError('failed', event.response?.error?.message ?? 'The model failed to answer.')
  }
  if (event.type === 'response.incomplete') {
    const reason = event.response?.incomplete_details?.reason ?? 'unknown'
    return new ModelError(
      'incomplete',
      reason === 'max_output_tokens'
        ? 'The reply reached the output limit before it finished.'
        : `The reply stopped early (${reason}).`,
    )
  }
  return undefined
}

/** Apply one streamed event to the response being built; returns what the chat should show, if anything. */
function applyEvent(event: StreamEvent, state: StreamState): ModelEvent | undefined {
  const failure = failureEvent(event)
  if (failure) throw failure
  switch (event.type) {
    case 'response.output_text.delta':
      return event.delta ? { type: 'text', delta: event.delta } : undefined
    case 'response.output_item.added':
      return event.item?.type === 'function_call'
        ? { type: 'tool_call', callId: String(event.item.call_id), name: String(event.item.name) }
        : undefined
    case 'response.output_item.done':
      if (event.item) state.output.push(event.item)
      return undefined
    case 'response.completed':
      state.completed = true
      state.usage = toUsage(event.response?.usage)
      return undefined
    default:
      return undefined
  }
}

function toolCallsIn(output: readonly Item[]): ModelToolCall[] {
  return output
    .filter(item => item.type === 'function_call')
    .map(item => ({ callId: String(item.call_id), name: String(item.name), arguments: String(item.arguments ?? '') }))
}

function omitLongToolOutputs(items: readonly Item[]): { items: Item[]; changed: boolean } {
  let changed = false
  const next = items.map(item => {
    if (
      item.type === 'function_call_output' &&
      typeof item.output === 'string' &&
      item.output.length > COMPACT_OUTPUT_CHARS
    ) {
      changed = true
      return { ...item, output: OMITTED_OUTPUT }
    }
    return item
  })
  return { items: next, changed }
}

async function compactViaEndpoint(
  send: typeof fetch,
  compactUrl: string,
  input: readonly Item[],
  request: { instructions: string; model?: AssistantModel },
  signal: AbortSignal,
): Promise<{ output: Item[]; outputTokens?: number }> {
  const body = {
    input,
    instructions: request.instructions,
    ...(request.model ? { model: request.model } : {}),
  }
  const response = await postJson(send, compactUrl, body, signal)
  const data = (await response.json()) as { output?: unknown; usage?: RawUsage }
  if (!Array.isArray(data.output) || data.output.length === 0) {
    throw new ModelError('empty', 'The compaction endpoint returned no items.')
  }
  return { output: data.output as Item[], outputTokens: data.usage?.output_tokens }
}

function isMissingEndpoint(error: unknown): boolean {
  return error instanceof ModelError && (error.code === 'not_found' || error.code === 'http_404')
}

async function compactHistory(
  send: typeof fetch,
  compactUrl: string,
  items: readonly Item[],
  request: { instructions: string; model?: AssistantModel },
  signal: AbortSignal,
): Promise<{ items: Item[]; compacted: boolean }> {
  // Keep a newly appended user message verbatim after the compaction item so the model answers it directly.
  const tail = items.at(-1)
  const keepTail = tail !== undefined && tail.role === 'user' && tail.type === undefined && items.length > 1
  const toCompact = keepTail ? items.slice(0, -1) : items
  try {
    const { output } = await compactViaEndpoint(send, compactUrl, toCompact, request, signal)
    return { items: keepTail ? [...output, tail] : output, compacted: true }
  } catch (error) {
    if (!isMissingEndpoint(error)) throw error
  }
  // Older proxies that do not expose /v1/responses/compact return 404: prune oversized tool outputs instead.
  const pruned = omitLongToolOutputs(items)
  return { items: pruned.items, compacted: pruned.changed }
}

function sanitizeRestoredItems(raw: readonly unknown[]): Item[] {
  const valid = raw.filter(
    (entry): entry is Item => typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  )
  const answered = new Set(
    valid
      .filter(item => item.type === 'function_call_output' && typeof item.call_id === 'string')
      .map(item => item.call_id as string),
  )
  // Drop any trailing incomplete tool round so the Responses API never sees an unanswered function_call.
  const orphanIndex = valid.findIndex(
    item => item.type === 'function_call' && (typeof item.call_id !== 'string' || !answered.has(item.call_id)),
  )
  if (orphanIndex < 0) return valid
  let cut = orphanIndex
  while (cut > 0 && valid[cut - 1].type === 'reasoning') cut--
  return valid.slice(0, cut)
}

function extractUserItemText(item: Item): string | undefined {
  if (item.role !== 'user') return undefined
  if (typeof item.content === 'string') return item.content
  if (!Array.isArray(item.content)) return undefined
  const parts = item.content
    .filter(
      (part): part is { text: string } =>
        typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string',
    )
    .map(part => part.text)
  return parts.length ? parts.join('') : undefined
}

function toHistoryItem(message: HistoryMessage): Item {
  return message.role === 'user'
    ? { role: 'user', content: message.text }
    : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.text }] }
}

function missingPrefixEnd(prior: readonly HistoryMessage[], itemUsers: readonly string[]): number {
  if (!itemUsers.length) return 0
  for (let start = prior.length - 1; start >= 0; start--) {
    if (prior[start].role !== 'user' || prior[start].text !== itemUsers[0]) continue
    const suffixUsers = prior
      .slice(start)
      .filter(message => message.role === 'user')
      .map(message => message.text)
    if (suffixUsers.length === itemUsers.length && suffixUsers.every((text, index) => text === itemUsers[index])) {
      return start
    }
  }
  return 0
}

function recoverMissingHistory(items: Item[], prior: readonly HistoryMessage[]): Item[] {
  if (!prior.length || items.some(item => item.type === 'compaction')) return items
  const firstPriorUser = prior.find(message => message.role === 'user')?.text
  if (firstPriorUser === undefined) return items
  if (items.length === 0) return prior.map(toHistoryItem)
  const itemUsers = items.map(extractUserItemText).filter((text): text is string => text !== undefined)
  if (!itemUsers.length || itemUsers[0] === firstPriorUser) return items
  const end = missingPrefixEnd(prior, itemUsers)
  return end > 0 ? [...prior.slice(0, end).map(toHistoryItem), ...items] : items
}

export function createOpenAIResponsesConversation({
  url,
  compactUrl = `${url.replace(/\/+$/, '')}/compact`,
  fetch: send = (input, init) => fetch(input, init),
  compactInputTokens = DEFAULT_COMPACT_INPUT_TOKENS,
  compactHistoryChars = DEFAULT_COMPACT_HISTORY_CHARS,
}: OpenAIResponsesOptions): ModelConversation {
  let items: Item[] = []
  let lastInputTokens = 0

  return {
    contextLimitTokens: compactInputTokens,

    syncHistory(prior) {
      items = recoverMissingHistory(items, prior)
    },

    addUserMessage(text) {
      items.push({ role: 'user', content: text })
    },

    addToolResult(callId, output) {
      items.push({ type: 'function_call_output', call_id: callId, output })
    },

    async compact(request, signal) {
      if (!items.length) return { compacted: false }
      const { output, outputTokens } = await compactViaEndpoint(send, compactUrl, items, request, signal)
      if (signal.aborted) throw signal.reason
      items = output
      lastInputTokens = 0
      return { compacted: true, outputTokens }
    },

    snapshot() {
      return { items: structuredClone(items), lastInputTokens }
    },

    restore(saved) {
      if (!saved || typeof saved !== 'object') return
      const { items: rawItems, lastInputTokens: rawTokens } = saved as { items?: unknown; lastInputTokens?: unknown }
      if (!Array.isArray(rawItems)) return
      items = sanitizeRestoredItems(rawItems)
      lastInputTokens = typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens >= 0 ? rawTokens : 0
    },

    reset() {
      items = []
      lastInputTokens = 0
    },

    async *stream(request, signal) {
      const needsCompact =
        items.length > 1 &&
        (lastInputTokens >= compactInputTokens || JSON.stringify(items).length > compactHistoryChars)
      let compacted = false
      if (needsCompact) {
        const result = await compactHistory(send, compactUrl, items, request, signal)
        items = result.items
        compacted = result.compacted
        if (compacted) lastInputTokens = 0
      }
      const body = await postStream(send, url, requestBody(request, items), signal)
      const state: StreamState = { output: [], completed: false }
      for await (const { data } of readServerSentEvents(body)) {
        let event: StreamEvent
        try {
          event = JSON.parse(data) as StreamEvent
        } catch {
          continue
        }
        const shown = applyEvent(event, state)
        if (shown) yield shown
      }
      if (signal.aborted) throw signal.reason
      if (!state.completed) throw new ModelError('interrupted', 'The connection closed before the reply finished.')
      items.push(...state.output)
      if (state.usage) lastInputTokens = state.usage.inputTokens
      yield {
        type: 'done',
        toolCalls: toolCallsIn(state.output),
        usage: state.usage,
        ...(compacted ? { compacted: true } : {}),
      }
    },
  }
}
