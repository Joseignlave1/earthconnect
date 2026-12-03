export type TextPart = { kind: 'text'; text: string }
/** What the user approves before the assistant changes one of their files. */
export type EditConfirmation = {
  fileName: string
  edits: readonly { oldText: string; newText: string }[]
}
/**
 * The user's answer to an edit: apply it, apply it and stop asking about that file for the rest of the reply, or
 * skip it.
 */
export type Approval = 'apply' | 'allow' | 'skip'
export type ToolPart = {
  kind: 'tool'
  callId: string
  name: string
  /** `awaiting`: the tool waits for the user to approve `confirmation`. */
  status: 'running' | 'awaiting' | 'ok' | 'error' | 'cancelled'
  detail?: string
  confirmation?: EditConfirmation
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
  /** `cancelled`: the call did not run because the user skipped it; shown as neither success nor failure. */
  finishTool: (callId: string, outcome: boolean | 'cancelled', detail?: string) => void
  /** Ask the user to approve a tool call. Resolves 'skip' if they skip it, or when the turn is stopped or cleared. */
  confirm: (callId: string, confirmation: EditConfirmation) => Promise<Approval>
}
export type ChatResponder = (turn: ChatTurn) => Promise<void>

export type ChatStore = ReturnType<typeof createChatStore>

function appendText(parts: readonly AssistantPart[], delta: string): AssistantPart[] {
  const last = parts.at(-1)
  return last?.kind === 'text'
    ? [...parts.slice(0, -1), { kind: 'text', text: last.text + delta }]
    : [...parts, { kind: 'text', text: delta }]
}

/** The tool part in a new status, without the confirmation it may have been waiting on. */
function withStatus(part: ToolPart, status: ToolPart['status']): ToolPart {
  const next = { ...part, status }
  delete next.confirmation
  return next
}

function finishedStatus(outcome: boolean | 'cancelled'): ToolPart['status'] {
  return outcome === 'cancelled' ? 'cancelled' : outcome ? 'ok' : 'error'
}

function cancelRunningTools(parts: readonly AssistantPart[]): AssistantPart[] {
  return parts.map(part =>
    part.kind === 'tool' && (part.status === 'running' || part.status === 'awaiting')
      ? withStatus(part, 'cancelled')
      : part,
  )
}

function updateToolPart(parts: readonly AssistantPart[], callId: string, change: (part: ToolPart) => ToolPart) {
  return parts.map(part => (part.kind === 'tool' && part.callId === callId ? change(part) : part))
}

/** Tool calls waiting for the user's answer. Aborting the turn answers them with 'skip'. */
function createPendingAnswers() {
  const pending = new Map<string, (approval: Approval) => void>()
  return {
    wait(callId: string, signal: AbortSignal) {
      return new Promise<Approval>(resolve => {
        const settle = (approval: Approval) => {
          if (pending.get(callId) !== settle) return
          pending.delete(callId)
          signal.removeEventListener('abort', onAbort)
          resolve(approval)
        }
        const onAbort = () => settle('skip')
        pending.set(callId, settle)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    },
    answer(callId: string, approval: Approval) {
      pending.get(callId)?.(approval)
    },
  }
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
  let resetResponder: (() => void) | undefined
  let controller: AbortController | undefined
  const answers = createPendingAnswers()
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
    updateReply(replyId, reply => ({ ...reply, parts: updateToolPart(reply.parts, callId, change) }))
  }

  function settle(replyId: string, status: AssistantMessage['status'], error?: string) {
    updateReply(replyId, reply => ({ ...reply, status, error, parts: cancelRunningTools(reply.parts) }))
  }

  async function askUser(replyId: string, callId: string, confirmation: EditConfirmation, signal: AbortSignal) {
    updateTool(replyId, callId, part => ({ ...part, status: 'awaiting', confirmation }))
    const approval = await answers.wait(callId, signal)
    if (!signal.aborted) updateTool(replyId, callId, part => withStatus(part, 'running'))
    return approval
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
      finishTool: (callId, outcome, detail) => {
        if (!live()) return
        updateTool(reply.id, callId, part => ({ ...withStatus(part, finishedStatus(outcome)), detail }))
      },
      confirm: (callId, confirmation) =>
        live() ? askUser(reply.id, callId, confirmation, signal) : Promise.resolve<Approval>('skip'),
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
    resetResponder?.()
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
    /** The user's answer to a tool call in the `awaiting` state. */
    answer: answers.answer,
    /**
     * Replace how replies are produced (the model tool loop, T-06). `reset` forgets the responder's own history and
     * runs when the conversation is cleared.
     */
    setResponder(next: ChatResponder, reset?: () => void) {
      responder = next
      resetResponder = reset
    },
  }
}

/** The workspace's single conversation, shared by every mount of the chat tab. */
export const assistantChat = createChatStore()
