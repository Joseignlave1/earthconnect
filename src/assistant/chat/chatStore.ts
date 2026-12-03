export type TextPart = { kind: 'text'; text: string }
export type ToolPart = {
  kind: 'tool'
  callId: string
  name: string
  status: 'running' | 'ok' | 'error' | 'cancelled'
  detail?: string
}
export type AssistantPart = TextPart | ToolPart

export type UserMessage = { id: string; role: 'user'; text: string }
export type AssistantMessage = {
  id: string
  role: 'assistant'
  parts: readonly AssistantPart[]
  status: 'streaming' | 'done' | 'stopped' | 'error'
  error?: string
}
export type ChatMessage = UserMessage | AssistantMessage
export type ChatState = { messages: readonly ChatMessage[]; busy: boolean }

/** One assistant reply in progress. The responder streams into it; the store owns the UI state. */
export type ChatTurn = {
  /** The conversation up to and including the new user message. */
  history: readonly ChatMessage[]
  signal: AbortSignal
  appendText: (delta: string) => void
  startTool: (callId: string, name: string) => void
  finishTool: (callId: string, ok: boolean, detail?: string) => void
}
export type ChatResponder = (turn: ChatTurn) => Promise<void>

export type ChatStore = ReturnType<typeof createChatStore>

function appendText(parts: readonly AssistantPart[], delta: string): AssistantPart[] {
  const last = parts.at(-1)
  return last?.kind === 'text'
    ? [...parts.slice(0, -1), { kind: 'text', text: last.text + delta }]
    : [...parts, { kind: 'text', text: delta }]
}

function cancelRunningTools(parts: readonly AssistantPart[]): AssistantPart[] {
  return parts.map(part =>
    part.kind === 'tool' && part.status === 'running' ? { ...part, status: 'cancelled' } : part,
  )
}

const notConnected: ChatResponder = async ({ appendText }) => {
  appendText("The assistant isn't connected to a model yet. Your message is kept here for when it is.")
}

/**
 * Chat state kept outside React, so the conversation survives the chat tab moving, hiding, or
 * closing. Compatible with useSyncExternalStore.
 */
export function createChatStore(initialResponder: ChatResponder = notConnected) {
  let state: ChatState = { messages: [], busy: false }
  let responder = initialResponder
  let controller: AbortController | undefined
  let nextId = 0
  const listeners = new Set<() => void>()

  function set(next: ChatState) {
    state = next
    for (const listener of [...listeners]) listener()
  }

  function updateReply(id: string, change: (message: AssistantMessage) => AssistantMessage) {
    const index = state.messages.findIndex(message => message.id === id)
    const message = state.messages[index]
    if (message?.role !== 'assistant') return
    const messages = [...state.messages]
    messages[index] = change(message)
    set({ ...state, messages })
  }

  function updateTool(replyId: string, callId: string, change: (part: ToolPart) => ToolPart) {
    updateReply(replyId, reply => ({
      ...reply,
      parts: reply.parts.map(part => (part.kind === 'tool' && part.callId === callId ? change(part) : part)),
    }))
  }

  function settle(replyId: string, status: AssistantMessage['status'], error?: string) {
    updateReply(replyId, reply => ({ ...reply, status, error, parts: cancelRunningTools(reply.parts) }))
  }

  async function send(text: string) {
    const content = text.trim()
    if (!content || state.busy) return false
    const user: UserMessage = { id: `m${++nextId}`, role: 'user', text: content }
    const reply: AssistantMessage = { id: `m${++nextId}`, role: 'assistant', parts: [], status: 'streaming' }
    const history = [...state.messages, user]
    const turnController = new AbortController()
    controller = turnController
    const { signal } = turnController
    set({ messages: [...history, reply], busy: true })

    const live = () => !signal.aborted && controller === turnController
    const turn: ChatTurn = {
      history,
      signal,
      appendText: delta => {
        if (!live() || !delta) return
        updateReply(reply.id, message => ({ ...message, parts: appendText(message.parts, delta) }))
      },
      startTool: (callId, name) => {
        if (!live()) return
        updateReply(reply.id, message => ({
          ...message,
          parts: [...message.parts, { kind: 'tool', callId, name, status: 'running' }],
        }))
      },
      finishTool: (callId, ok, detail) => {
        if (!live()) return
        updateTool(reply.id, callId, part => ({ ...part, status: ok ? 'ok' : 'error', detail }))
      },
    }

    try {
      await responder(turn)
      if (live()) settle(reply.id, 'done')
    } catch (error) {
      if (live()) settle(reply.id, 'error', error instanceof Error ? error.message : String(error))
    } finally {
      if (controller === turnController) {
        controller = undefined
        set({ ...state, busy: false })
      }
    }
    return true
  }

  function stop() {
    const active = controller
    if (!active) return
    const reply = state.messages.at(-1)
    controller = undefined
    active.abort()
    if (reply?.role === 'assistant' && reply.status === 'streaming') settle(reply.id, 'stopped')
    set({ ...state, busy: false })
  }

  function clear() {
    controller?.abort()
    controller = undefined
    set({ messages: [], busy: false })
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    send,
    stop,
    clear,
    /** Replace how replies are produced (the model tool loop, T-06). */
    setResponder(next: ChatResponder) {
      responder = next
    },
  }
}

/** The workspace's single conversation, shared by every mount of the chat tab. */
export const assistantChat = createChatStore()
