import {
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

/** Earlier turns keep their tool calls, but long results are replaced to keep the history small. */
const COMPACT_OUTPUT_CHARS = 600
const OMITTED_OUTPUT = JSON.stringify({
  omitted: 'Earlier tool result removed to save context. Call the tool again if you need it.',
})

export type OpenAIResponsesOptions = { url: string; fetch?: typeof fetch }

function requestBody(request: ModelRequest, input: readonly Item[]) {
  return {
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
    // One tool at a time: runs on the same preview would otherwise answer BUSY.
    parallel_tool_calls: false,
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

async function post(send: typeof fetch, url: string, body: unknown, signal: AbortSignal) {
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

export function createOpenAIResponsesConversation({
  url,
  fetch: send = (input, init) => fetch(input, init),
}: OpenAIResponsesOptions): ModelConversation {
  let items: Item[] = []

  return {
    addUserMessage(text) {
      items = items.map(item =>
        item.type === 'function_call_output' &&
        typeof item.output === 'string' &&
        item.output.length > COMPACT_OUTPUT_CHARS
          ? { ...item, output: OMITTED_OUTPUT }
          : item,
      )
      items.push({ role: 'user', content: text })
    },

    addToolResult(callId, output) {
      items.push({ type: 'function_call_output', call_id: callId, output })
    },

    reset() {
      items = []
    },

    async *stream(request, signal) {
      const body = await post(send, url, requestBody(request, items), signal)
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
      yield { type: 'done', toolCalls: toolCallsIn(state.output), usage: state.usage }
    },
  }
}
