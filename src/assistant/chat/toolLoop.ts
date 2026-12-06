import type { AssistantToolHost, ToolResult } from '../tools/contract.ts'
import { dispatchTool } from '../tools/dispatch.ts'
import type { ChatResponder, ChatTurn } from './chatStore.ts'
import { editConfirmation } from './editConfirmation.ts'
import { createFixAttempts, type FixAttempts } from './fixAttempts.ts'
import type { ModelConversation, ModelRequest, ModelToolCall, ModelUsage } from './modelClient.ts'
import { availableTools, buildInstructions } from './systemPrompt.ts'

export const DEFAULT_MAX_ROUNDS = 8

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
type LoopState = { ownFiles: Set<string>; allowed: Set<string>; attempts: FixAttempts }

const stopped = () => ({ result: errorResult('CANCELLED', 'The user stopped the reply before this tool ran.') })

function declined(fileName: string): CallOutcome {
  const message = `The user chose Skip: they did not want this edit to ${fileName}, so it was not applied. Do not retry it; ask them what they would like instead, or offer to put the change in a new file with create_shader.`
  return { result: errorResult('CANCELLED', message), skipped: true }
}

async function runToolCall(
  call: ModelToolCall,
  host: AssistantToolHost | null,
  turn: ChatTurn,
  state: LoopState,
): Promise<CallOutcome> {
  const { signal } = turn
  if (signal.aborted) return stopped()
  if (!host) {
    return { result: errorResult('ENGINE_NOT_READY', 'The workspace is not ready yet. Tell the user to wait for it.') }
  }
  let input: unknown
  try {
    input = call.arguments ? JSON.parse(call.arguments) : {}
  } catch {
    return { result: errorResult('INVALID_ARGUMENTS', 'The arguments were not valid JSON. Send a JSON object.') }
  }
  const trusted = new Set([...state.ownFiles, ...state.allowed])
  const confirmation = editConfirmation(call.name, input, host, trusted)
  if (confirmation) {
    const approval = await turn.confirm(call.callId, confirmation)
    if (approval === 'skip') return signal.aborted ? stopped() : declined(confirmation.fileName)
    if (approval === 'allow') state.allowed.add((input as { fileId: string }).fileId)
  }
  const blocked = state.attempts.before(call.name, input)
  if (blocked) return blocked
  const result = await dispatchTool(host, call.name, input, signal)
  if (call.name === 'create_shader' && result.ok) state.ownFiles.add((result.data as { fileId: string }).fileId)
  return { result, ...state.attempts.after(call.name, result) }
}

/**
 * Run the tool calls of one response, one at a time. Every call gets a result, even after Stop, because the model
 * rejects a history with an unanswered tool call.
 */
async function runToolCalls(
  calls: readonly ModelToolCall[],
  options: ToolLoopOptions,
  turn: ChatTurn,
  state: LoopState,
) {
  for (const call of calls) {
    const { result, skipped, note, detail } = await runToolCall(call, options.getHost(), turn, state)
    if (skipped) turn.finishTool(call.callId, 'cancelled', 'Skipped')
    else if (detail) turn.finishTool(call.callId, false, detail)
    else turn.finishTool(call.callId, result.ok, result.ok ? undefined : result.error.code)
    options.conversation.addToolResult(call.callId, JSON.stringify(note ? { ...result, note } : result))
  }
}

async function streamRound(options: ToolLoopOptions, turn: ChatTurn) {
  const request = (options.buildRequest ?? defaultRequest)(options.getHost())
  for await (const event of options.conversation.stream(request, turn.signal)) {
    if (event.type === 'text') turn.appendText(event.delta)
    else if (event.type === 'tool_call') turn.startTool(event.callId, event.name)
    else {
      if (event.usage) options.onUsage?.(event.usage)
      return event.toolCalls
    }
  }
  return []
}

/** The model tool loop (T-06): ask, run the tools the model asks for, send back their results, repeat. */
export function createToolLoop(options: ToolLoopOptions) {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS
  const ownFiles = new Set<string>()

  const respond: ChatResponder = async turn => {
    const message = turn.history.at(-1)
    if (message?.role !== 'user') return
    options.conversation.addUserMessage(message.text)
    // Permission to fix a file and the count of failed runs both last for one reply.
    const state: LoopState = { ownFiles, allowed: new Set(), attempts: createFixAttempts(options.getHost) }
    for (let round = 0; round < maxRounds; round++) {
      const calls = await streamRound(options, turn)
      if (!calls.length) return
      await runToolCalls(calls, options, turn, state)
      if (turn.signal.aborted) return
    }
    throw new Error(`The assistant stopped after ${maxRounds} tool rounds without a final answer. Ask it to continue.`)
  }

  return {
    respond,
    reset() {
      options.conversation.reset()
      ownFiles.clear()
    },
  }
}
