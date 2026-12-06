import type { AssistantToolHost, ToolResult } from '../tools/contract.ts'
import { dispatchTool } from '../tools/dispatch.ts'
import type { ChatMessage, ChatResponder, ChatTurn, ContextUsage } from './chatStore.ts'
import { editConfirmation } from './editConfirmation.ts'
import { createFixAttempts, type FixAttempts } from './fixAttempts.ts'
import {
  type AssistantModel,
  DEFAULT_CONTEXT_LIMIT_TOKENS,
  type HistoryMessage,
  type ModelConversation,
  type ModelRequest,
  type ModelToolCall,
  type ModelUsage,
} from './modelClient.ts'
import { availableTools, buildInstructions } from './systemPrompt.ts'

export const DEFAULT_MAX_ROUNDS = 16

export type ToolLoopOptions = {
  conversation: ModelConversation
  /** The workspace's tool host, read again on every round: it may appear or change while a turn runs. */
  getHost: () => AssistantToolHost | null
  maxRounds?: number
  /** Builds the instructions and tools for a request; defaults to the Earth Connect prompt. */
  buildRequest?: (host: AssistantToolHost | null) => ModelRequest
  onUsage?: (usage: ModelUsage) => void
}

const defaultRequest = (host: AssistantToolHost | null): ModelRequest => ({
  instructions: buildInstructions(host),
  tools: availableTools(host),
})

function errorResult(code: 'INVALID_ARGUMENTS' | 'ENGINE_NOT_READY' | 'CANCELLED', message: string) {
  return { ok: false, error: { code, message } } satisfies ToolResult<never>
}

/** `note` is extra guidance for the model, sent next to the result. `detail` is what the tool row shows. */
type CallOutcome = { result: ToolResult<unknown>; skipped?: true; note?: string; detail?: string }

/**
 * What the tool loop remembers. `ownFiles`: files the assistant created in this conversation, edited without asking.
 * `allowed`: files the user let it fix without asking for the rest of the current reply. `attempts`: failed runs per
 * file in the current reply.
 */
type LoopState = { ownFiles: Set<string>; allowed: Set<string>; attempts: FixAttempts; isReset: () => boolean }

const stopped = () => ({ result: errorResult('CANCELLED', 'The user stopped the reply before this tool ran.') })

function declined(fileName: string, action?: 'edit' | 'delete'): CallOutcome {
  const message =
    action === 'delete'
      ? `The user chose Skip: they did not want to delete ${fileName}, so it was kept. Do not retry deleting it.`
      : `The user chose Skip: they did not want this edit to ${fileName}, so it was not applied. Do not retry it; ask them what they would like instead, or offer to put the change in a new file with create_shader.`
  return { result: errorResult('CANCELLED', message), skipped: true }
}

type ParsedArguments = { ok: true; value: unknown } | { ok: false; raw: string }

function parseCallArguments(raw: string): ParsedArguments {
  if (!raw) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false, raw }
  }
}

async function runToolCall(
  call: ModelToolCall,
  parsed: ParsedArguments,
  host: AssistantToolHost | null,
  turn: ChatTurn,
  state: LoopState,
): Promise<CallOutcome> {
  const { signal } = turn
  if (signal.aborted) return stopped()
  if (!host) {
    return { result: errorResult('ENGINE_NOT_READY', 'The workspace is not ready yet. Tell the user to wait for it.') }
  }
  if (!parsed.ok) {
    return { result: errorResult('INVALID_ARGUMENTS', 'The arguments were not valid JSON. Send a JSON object.') }
  }
  const input = parsed.value
  const trusted = call.name === 'delete_shader' ? state.ownFiles : new Set([...state.ownFiles, ...state.allowed])
  const confirmation = editConfirmation(call.name, input, host, trusted)
  if (confirmation) {
    const approval = await turn.confirm(call.callId, confirmation)
    if (approval === 'skip') return signal.aborted ? stopped() : declined(confirmation.fileName, confirmation.action)
    if (approval === 'allow') state.allowed.add((input as { fileId: string }).fileId)
  }
  const blocked = state.attempts.before(call.name, input)
  if (blocked) return blocked
  const result = await dispatchTool(host, call.name, input, signal)
  if (call.name === 'create_shader' && result.ok && !state.isReset()) {
    state.ownFiles.add((result.data as { fileId: string }).fileId)
  } else if (call.name === 'delete_shader' && result.ok && !state.isReset()) {
    const { fileId } = result.data as { fileId: string }
    state.ownFiles.delete(fileId)
    state.allowed.delete(fileId)
  }
  return { result, ...state.attempts.after(call.name, result) }
}

/**
 * Run the tool calls of one response, one at a time. Every call gets a result, even after Stop, because the model
 * rejects a history with an unanswered tool call. If the conversation was reset (Clear), stop immediately so stale
 * outputs are not pushed into the fresh history.
 */
async function runToolCalls(
  calls: readonly ModelToolCall[],
  options: ToolLoopOptions,
  turn: ChatTurn,
  state: LoopState,
) {
  const parsedCalls = calls.map(call => ({ call, parsed: parseCallArguments(call.arguments) }))
  for (const { call, parsed } of parsedCalls) {
    if (state.isReset()) return
    turn.setToolInput?.(call.callId, parsed.ok ? parsed.value : parsed.raw)
  }
  for (const { call, parsed } of parsedCalls) {
    if (state.isReset()) return
    const { result, skipped, note, detail } = await runToolCall(call, parsed, options.getHost(), turn, state)
    if (state.isReset()) return
    if (skipped) turn.finishTool(call.callId, 'cancelled', 'Skipped', result)
    else if (detail) turn.finishTool(call.callId, false, detail, result)
    else turn.finishTool(call.callId, result.ok, result.ok ? undefined : result.error.code, result)
    options.conversation.addToolResult(call.callId, JSON.stringify(note ? { ...result, note } : result))
  }
}

function contextLimit(conversation: ModelConversation) {
  return conversation.contextLimitTokens ?? DEFAULT_CONTEXT_LIMIT_TOKENS
}

async function streamRound(
  options: ToolLoopOptions,
  turn: ChatTurn,
  onCompacted: () => number,
  getCompactedCount: () => number,
) {
  const base = (options.buildRequest ?? defaultRequest)(options.getHost())
  const request: ModelRequest = {
    ...base,
    model: base.model ?? turn.model,
    reasoningEffort: base.reasoningEffort ?? turn.reasoningEffort,
    serviceTier: base.serviceTier ?? turn.serviceTier,
  }
  for await (const event of options.conversation.stream(request, turn.signal)) {
    if (event.type === 'text') turn.appendText(event.delta)
    else if (event.type === 'tool_call') turn.startTool(event.callId, event.name)
    else {
      const compactedCount = event.compacted ? onCompacted() : getCompactedCount()
      if (event.usage) {
        options.onUsage?.(event.usage)
        turn.setContextUsage?.({
          usedTokens: event.usage.inputTokens,
          limitTokens: contextLimit(options.conversation),
          cachedTokens: event.usage.cachedInputTokens,
          compactedCount,
        })
      }
      return event.toolCalls
    }
  }
  return []
}

function priorHistoryMessages(history: readonly ChatMessage[]): HistoryMessage[] {
  const result: HistoryMessage[] = []
  for (const entry of history.slice(0, -1)) {
    if (entry.role === 'user') {
      result.push({ role: 'user', text: entry.text })
      continue
    }
    const text = entry.parts
      .filter(part => part.kind === 'text')
      .map(part => part.text)
      .join('\n\n')
      .trim()
    if (text) result.push({ role: 'assistant', text })
  }
  return result
}

/** The model tool loop (T-06): ask, run the tools the model asks for, send back their results, repeat. */
export function createToolLoop(options: ToolLoopOptions) {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS
  const ownFiles = new Set<string>()
  let generation = 0
  let compactedCount = 0

  const respond: ChatResponder = async turn => {
    const message = turn.history.at(-1)
    if (message?.role !== 'user') return
    const runGeneration = generation
    const isReset = () => generation !== runGeneration
    options.conversation.syncHistory?.(priorHistoryMessages(turn.history))
    options.conversation.addUserMessage(message.text)
    // Permission to fix a file and the count of failed runs both last for one reply.
    const state: LoopState = { ownFiles, allowed: new Set(), attempts: createFixAttempts(options.getHost), isReset }
    for (let round = 0; round < maxRounds; round++) {
      const calls = await streamRound(
        options,
        turn,
        () => (isReset() ? compactedCount : ++compactedCount),
        () => compactedCount,
      )
      if (!calls.length || isReset()) return
      await runToolCalls(calls, options, turn, state)
      if (turn.signal.aborted || isReset()) return
    }
    throw new Error(`The assistant stopped after ${maxRounds} tool rounds without a final answer. Ask it to continue.`)
  }

  async function compact(signal: AbortSignal, model?: AssistantModel): Promise<ContextUsage | undefined> {
    if (!options.conversation.compact) return undefined
    const runGeneration = generation
    const base = (options.buildRequest ?? defaultRequest)(options.getHost())
    const request: ModelRequest = model ? { ...base, model: base.model ?? model } : base
    const result = await options.conversation.compact(request, signal)
    if (!result.compacted || generation !== runGeneration) return undefined
    compactedCount++
    const staticTokens = Math.round((request.instructions.length + JSON.stringify(request.tools).length) / 4)
    return {
      usedTokens: staticTokens + (result.outputTokens ?? 0),
      limitTokens: contextLimit(options.conversation),
      cachedTokens: 0,
      compactedCount,
    }
  }

  return {
    respond,
    compact,
    snapshot() {
      return {
        modelState: options.conversation.snapshot?.(),
        ownFiles: [...ownFiles],
        compactedCount,
      }
    },
    restore(saved: { modelState?: unknown; ownFiles?: readonly string[]; compactedCount?: number }) {
      generation++
      ownFiles.clear()
      for (const id of saved.ownFiles ?? []) {
        if (typeof id === 'string') ownFiles.add(id)
      }
      compactedCount =
        typeof saved.compactedCount === 'number' &&
        Number.isSafeInteger(saved.compactedCount) &&
        saved.compactedCount >= 0
          ? saved.compactedCount
          : 0
      options.conversation.restore?.(saved.modelState)
    },
    reset() {
      generation++
      compactedCount = 0
      options.conversation.reset()
      ownFiles.clear()
    },
  }
}
