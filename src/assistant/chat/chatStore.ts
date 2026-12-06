import {
  type AssistantModel,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_SERVICE_TIER,
  type ReasoningEffort,
  type ServiceTier,
} from './modelClient.ts'

export type TextPart = { kind: 'text'; text: string }
/** What the user approves before the assistant changes or deletes one of their files. */
export type EditConfirmation = {
  action?: 'edit' | 'delete'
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
  /** Arguments passed to the tool call, shown when the user expands the tool row. */
  input?: unknown
  /** Tool result payload returned to the model, shown when the user expands the tool row. */
  output?: unknown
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
export type ContextUsage = {
  usedTokens: number
  limitTokens: number
  cachedTokens?: number
  compactedCount?: number
}
export type ChatMessage = UserMessage | AssistantMessage
export type ChatSettings = {
  model: AssistantModel
  reasoningEffort: ReasoningEffort
  serviceTier: ServiceTier
}
export type ChatState = ChatSettings & {
  messages: readonly ChatMessage[]
  busy: boolean
  context?: ContextUsage
  compacting?: boolean
  compactError?: string
}
export type ChatCompactor = (signal: AbortSignal, model?: AssistantModel) => Promise<ContextUsage | undefined>

/** One assistant reply in progress. The responder streams into it; the store owns the UI state. */
export type ChatTurn = {
  /** The conversation up to and including the new user message. */
  history: readonly ChatMessage[]
  signal: AbortSignal
  model: AssistantModel
  reasoningEffort: ReasoningEffort
  serviceTier: ServiceTier
  appendText: (delta: string) => void
  startTool: (callId: string, name: string) => void
  /** Record the parsed (or raw) arguments for an active tool call so the user can inspect them. */
  setToolInput?: (callId: string, input: unknown) => void
  /** `cancelled`: the call did not run because the user skipped it; shown as neither success nor failure. */
  finishTool: (callId: string, outcome: boolean | 'cancelled', detail?: string, output?: unknown) => void
  /** Ask the user to approve a tool call. Resolves 'skip' if they skip it, or when the turn is stopped or cleared. */
  confirm: (callId: string, confirmation: EditConfirmation) => Promise<Approval>
  /** Report the latest context-window usage so the UI can show a progress gauge. */
  setContextUsage?: (usage: ContextUsage) => void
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

function finishToolPart(part: ToolPart, outcome: boolean | 'cancelled', detail?: string, output?: unknown): ToolPart {
  return {
    ...withStatus(part, finishedStatus(outcome)),
    detail,
    ...(output !== undefined ? { output } : {}),
  }
}

function cancelRunningTools(parts: readonly AssistantPart[]): AssistantPart[] {
  return parts.map(part =>
    part.kind === 'tool' && (part.status === 'running' || part.status === 'awaiting')
      ? withStatus(part, 'cancelled')
      : part,
  )
}

export function sanitizeMessagesForStorage(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map(message =>
    message.role === 'assistant'
      ? {
          ...message,
          status: message.status === 'streaming' ? 'stopped' : message.status,
          parts: cancelRunningTools(message.parts),
        }
      : message,
  )
}

function maxMessageId(messages: readonly ChatMessage[]): number {
  let max = 0
  for (const message of messages) {
    const match = /^m(\d+)$/.exec(message.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return max
}

function replaceReply(
  messages: readonly ChatMessage[],
  id: string,
  change: (message: AssistantMessage) => AssistantMessage,
): ChatMessage[] | undefined {
  const index = messages.findIndex(message => message.id === id)
  const message = messages[index]
  if (message?.role !== 'assistant') return undefined
  const next = [...messages]
  next[index] = change(message)
  return next
}

function updateToolPart(parts: readonly AssistantPart[], callId: string, change: (part: ToolPart) => ToolPart) {
  return parts.map(part => (part.kind === 'tool' && part.callId === callId ? change(part) : part))
}

/** Tool calls waiting for the user's answer. Aborting the turn answers them with 'skip'. */
function createPendingAnswers() {
  const pending = new Map<string, (approval: Approval) => void>()
  return {
    wait(callId: string, signal: AbortSignal) {
      if (signal.aborted) return Promise.resolve<Approval>('skip')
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

type TurnOps = {
  replyId: string
  history: readonly ChatMessage[]
  signal: AbortSignal
  model: AssistantModel
  reasoningEffort: ReasoningEffort
  serviceTier: ServiceTier
  live: () => boolean
  updateReply: (id: string, change: (message: AssistantMessage) => AssistantMessage) => void
  updateTool: (replyId: string, callId: string, change: (part: ToolPart) => ToolPart) => void
  askUser: (replyId: string, callId: string, confirmation: EditConfirmation, signal: AbortSignal) => Promise<Approval>
  setContext: (context: ContextUsage) => void
}

function buildTurn(ops: TurnOps): ChatTurn {
  return {
    history: ops.history,
    signal: ops.signal,
    model: ops.model,
    reasoningEffort: ops.reasoningEffort,
    serviceTier: ops.serviceTier,
    appendText: delta => {
      if (!ops.live() || !delta) return
      ops.updateReply(ops.replyId, message => ({ ...message, parts: appendText(message.parts, delta) }))
    },
    startTool: (callId, name) => {
      if (!ops.live()) return
      ops.updateReply(ops.replyId, message => ({
        ...message,
        parts: [...message.parts, { kind: 'tool', callId, name, status: 'running' }],
      }))
    },
    setToolInput: (callId, input) => {
      if (ops.live()) ops.updateTool(ops.replyId, callId, part => ({ ...part, input }))
    },
    finishTool: (callId, outcome, detail, output) => {
      if (ops.live()) ops.updateTool(ops.replyId, callId, part => finishToolPart(part, outcome, detail, output))
    },
    confirm: (callId, confirmation) =>
      ops.live() ? ops.askUser(ops.replyId, callId, confirmation, ops.signal) : Promise.resolve<Approval>('skip'),
    setContextUsage: context => {
      if (ops.live()) ops.setContext(context)
    },
  }
}

function withoutCompacting(state: ChatState, busy: boolean, extra?: { context?: ContextUsage; compactError?: string }) {
  const next: ChatState = { ...state, busy }
  delete next.compacting
  delete next.compactError
  if (extra?.context) next.context = extra.context
  if (extra?.compactError) next.compactError = extra.compactError
  return next
}

async function runCompaction(
  compactor: ChatCompactor,
  signal: AbortSignal,
  live: () => boolean,
  getState: () => ChatState,
  setState: (next: ChatState) => void,
) {
  setState({ ...withoutCompacting(getState(), true), compacting: true })
  try {
    const context = await compactor(signal, getState().model)
    if (live()) setState(withoutCompacting(getState(), false, { context }))
    return Boolean(context)
  } catch (error) {
    if (live()) {
      const compactError = error instanceof Error ? error.message : String(error)
      setState(withoutCompacting(getState(), false, { compactError }))
    }
    return false
  }
}

const SETTINGS_KEY = 'earth-connect-assistant-settings'
const VALID_MODELS = new Set<AssistantModel>(['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'])
const VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max'])
const VALID_TIERS = new Set<ServiceTier>(['default', 'fast'])

function defaultSettings(): ChatSettings {
  return { model: DEFAULT_MODEL, reasoningEffort: DEFAULT_REASONING_EFFORT, serviceTier: DEFAULT_SERVICE_TIER }
}

function loadSettings(): ChatSettings {
  const defaults = defaultSettings()
  if (typeof localStorage === 'undefined') return defaults
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null') as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object') return defaults
    return {
      model: VALID_MODELS.has(raw.model as AssistantModel) ? (raw.model as AssistantModel) : defaults.model,
      reasoningEffort: VALID_EFFORTS.has(raw.reasoningEffort as ReasoningEffort)
        ? (raw.reasoningEffort as ReasoningEffort)
        : defaults.reasoningEffort,
      serviceTier: VALID_TIERS.has(raw.serviceTier as ServiceTier)
        ? (raw.serviceTier as ServiceTier)
        : defaults.serviceTier,
    }
  } catch {
    return defaults
  }
}

function saveSettings(settings: ChatSettings) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    /* Storage unavailable or quota exceeded. */
  }
}

function initialChatState(persistSettings?: boolean): ChatState {
  const settings = persistSettings ? loadSettings() : defaultSettings()
  return { messages: [], busy: false, ...settings }
}

function emptyChatState(state: ChatState): ChatState {
  return {
    messages: [],
    busy: false,
    model: state.model,
    reasoningEffort: state.reasoningEffort,
    serviceTier: state.serviceTier,
  }
}

function hydratedChatState(state: ChatState, messages: readonly ChatMessage[], context?: ContextUsage): ChatState {
  return {
    ...emptyChatState(state),
    messages,
    ...(context ? { context } : {}),
  }
}

async function executeTurn(
  responder: ChatResponder,
  turn: ChatTurn,
  live: () => boolean,
  settle: (status: AssistantMessage['status'], error?: string) => void,
  finish: () => void,
) {
  try {
    await responder(turn)
    if (live()) settle('done')
  } catch (error) {
    if (live()) settle('error', error instanceof Error ? error.message : String(error))
  } finally {
    finish()
  }
}

function applySettings(state: ChatState, patch: Partial<ChatSettings>, persist?: boolean): ChatState | null {
  const next = { ...state, ...patch }
  if (
    next.model === state.model &&
    next.reasoningEffort === state.reasoningEffort &&
    next.serviceTier === state.serviceTier
  ) {
    return null
  }
  if (persist) {
    saveSettings({ model: next.model, reasoningEffort: next.reasoningEffort, serviceTier: next.serviceTier })
  }
  return next
}

function createSettingSetters(getState: () => ChatState, set: (next: ChatState) => void, persist?: boolean) {
  function update(patch: Partial<ChatSettings>) {
    const next = applySettings(getState(), patch, persist)
    if (next) set(next)
  }
  return {
    setModel: (model: AssistantModel) => update({ model }),
    setReasoningEffort: (reasoningEffort: ReasoningEffort) => update({ reasoningEffort }),
    setServiceTier: (serviceTier: ServiceTier) => update({ serviceTier }),
  }
}

function createReplyMutators(
  getState: () => ChatState,
  set: (next: ChatState) => void,
  answers: ReturnType<typeof createPendingAnswers>,
) {
  function updateReply(id: string, change: (message: AssistantMessage) => AssistantMessage) {
    const state = getState()
    const messages = replaceReply(state.messages, id, change)
    if (messages) set({ ...state, messages })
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

  return { updateReply, updateTool, settle, askUser }
}

/**
 * Chat state kept outside React, so the conversation survives the chat tab moving, hiding, or
 * closing. Compatible with useSyncExternalStore.
 */
export function createChatStore(
  initialResponder: ChatResponder = notConnected,
  options?: { persistSettings?: boolean },
) {
  let state: ChatState = initialChatState(options?.persistSettings)
  let responder = initialResponder
  let resetResponder: (() => void) | undefined
  let compactor: ChatCompactor | undefined
  let controller: AbortController | undefined
  const answers = createPendingAnswers()
  let nextId = 0
  const listeners = new Set<() => void>()

  function set(next: ChatState) {
    state = next
    for (const listener of [...listeners]) listener()
  }

  const { updateReply, updateTool, settle, askUser } = createReplyMutators(() => state, set, answers)
  const settings = createSettingSetters(() => state, set, options?.persistSettings)

  async function send(text: string) {
    const content = text.trim()
    if (!content || state.busy) return false
    const user: UserMessage = { id: `m${++nextId}`, role: 'user', text: content }
    const reply: AssistantMessage = { id: `m${++nextId}`, role: 'assistant', parts: [], status: 'streaming' }
    const history = [...state.messages, user]
    const turnController = (controller = new AbortController())
    const { signal } = turnController
    set(withoutCompacting({ ...state, messages: [...history, reply] }, true))

    const live = () => !signal.aborted && controller === turnController
    const turn = buildTurn({
      replyId: reply.id,
      history,
      signal,
      model: state.model,
      reasoningEffort: state.reasoningEffort,
      serviceTier: state.serviceTier,
      live,
      updateReply,
      updateTool,
      askUser,
      setContext: context => set({ ...state, context }),
    })
    await executeTurn(
      responder,
      turn,
      live,
      (status, error) => settle(reply.id, status, error),
      () => {
        if (controller !== turnController) return
        controller = undefined
        set({ ...state, busy: false })
      },
    )
    return true
  }

  async function compact() {
    if (!compactor || state.busy || state.messages.length === 0) return false
    const turnController = (controller = new AbortController())
    const live = () => !turnController.signal.aborted && controller === turnController
    try {
      return await runCompaction(compactor, turnController.signal, live, () => state, set)
    } finally {
      if (controller === turnController) {
        controller = undefined
        if (state.busy || state.compacting) set(withoutCompacting(state, false))
      }
    }
  }

  function stop() {
    const active = controller
    if (!active) return
    const reply = state.messages.at(-1)
    controller = undefined
    active.abort()
    if (reply?.role === 'assistant' && reply.status === 'streaming') settle(reply.id, 'stopped')
    set(withoutCompacting(state, false))
  }

  function clear() {
    controller?.abort()
    controller = undefined
    resetResponder?.()
    set(emptyChatState(state))
  }

  function hydrate(saved: { messages: readonly ChatMessage[]; context?: ContextUsage }) {
    if (state.messages.length > 0 || state.busy || !saved.messages.length) return false
    const messages = sanitizeMessagesForStorage(saved.messages)
    nextId = Math.max(nextId, maxMessageId(messages))
    set(hydratedChatState(state, messages, saved.context))
    return true
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener)),
    send,
    compact,
    stop,
    clear,
    hydrate,
    ...settings,
    answer: answers.answer,
    setResponder(next: ChatResponder, reset?: () => void, compactNow?: ChatCompactor) {
      responder = next
      resetResponder = reset
      compactor = compactNow
    },
  }
}

/** The workspace's single conversation, shared by every mount of the chat tab. */
export const assistantChat = createChatStore(notConnected, { persistSettings: true })
