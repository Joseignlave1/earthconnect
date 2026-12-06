/** Shared fixtures for the assistant chat tests: scripted model streams, a fake proxy and a fake workspace. */
import type { createChatStore } from '../src/assistant/chat/chatStore.ts'
import type { AssistantToolHost } from '../src/assistant/tools/contract.ts'

export const encoder = new TextEncoder()

export function streamOf(chunks: readonly string[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

/** One Responses API stream, in the shape OpenAI sends it. */
export function sse(events: readonly Record<string, unknown>[]) {
  return events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

export const usage = {
  input_tokens: 120,
  input_tokens_details: { cached_tokens: 100 },
  output_tokens: 30,
  output_tokens_details: { reasoning_tokens: 10 },
}

export function textReply(text: string, id = 'msg_1') {
  const message = { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text }] }
  return sse([
    { type: 'response.created', response: { id: 'resp' } },
    { type: 'response.output_item.added', item: { ...message, content: [] } },
    ...[...text].map(delta => ({ type: 'response.output_text.delta', item_id: id, delta })),
    { type: 'response.output_item.done', item: message },
    { type: 'response.completed', response: { usage } },
  ])
}

export function toolReply(name: string, args: unknown, callId = 'call_1') {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' }
  const call = { type: 'function_call', id: 'fc_1', call_id: callId, name, arguments: JSON.stringify(args) }
  return sse([
    { type: 'response.output_item.done', item: reasoning },
    { type: 'response.output_item.added', item: { ...call, arguments: '' } },
    { type: 'response.function_call_arguments.delta', delta: call.arguments },
    { type: 'response.output_item.done', item: call },
    { type: 'response.completed', response: { usage } },
  ])
}

export type Sent = { url: string; init: RequestInit; body: Record<string, unknown> }

/** A proxy that answers each request with the next scripted body. */
export function fakeProxy(replies: (string | Response)[]) {
  const sent: Sent[] = []
  const send: typeof fetch = async (input, init = {}) => {
    sent.push({ url: String(input), init, body: JSON.parse(String(init.body)) })
    const reply = replies.shift()
    if (reply === undefined) throw new Error('No scripted reply left')
    return typeof reply === 'string'
      ? new Response(streamOf([reply]), { headers: { 'content-type': 'text/event-stream' } })
      : reply
  }
  return { sent, send }
}

export type FakeFile = { id: string; name: string; kind: 'shader' | 'helper'; closed: boolean; source: string }

export function fakeHost(written: string[] = [], extra: Record<string, unknown> = {}) {
  const files: FakeFile[] = [
    { id: 'score', name: 'score.wgsl', kind: 'shader', closed: false, source: 'fn score() {}' },
  ]
  const host = {
    listFiles: () => files.map(file => ({ ...file })),
    readFile: (id: string) => files.find(file => file.id === id),
    writeFile(id: string, source: string) {
      written.push(id)
      const file = files.find(entry => entry.id === id)
      if (file) file.source = source
    },
    createFile(name: string, kind: 'shader' | 'helper', source: string) {
      const id = `created-${files.length}`
      files.push({ id, name, kind, closed: false, source })
      return { id }
    },
    deleteFile(id: string) {
      if (id === 'score') return false
      const index = files.findIndex(entry => entry.id === id)
      if (index < 0) return false
      files.splice(index, 1)
      return true
    },
    ...extra,
  } as unknown as AssistantToolHost
  return host
}

/** Resolve once the store's state matches. */
export function waitFor(
  store: ReturnType<typeof createChatStore>,
  matches: (state: ReturnType<typeof store.getSnapshot>) => boolean,
) {
  return new Promise<void>(resolve => {
    let unsubscribe = () => {}
    const check = () => {
      if (!matches(store.getSnapshot())) return
      unsubscribe()
      resolve()
    }
    unsubscribe = store.subscribe(check)
    check()
  })
}

export function awaitingTool(state: ReturnType<ReturnType<typeof createChatStore>['getSnapshot']>) {
  const reply = state.messages.at(-1)
  return reply?.role === 'assistant'
    ? reply.parts.find(part => part.kind === 'tool' && part.status === 'awaiting')
    : undefined
}
