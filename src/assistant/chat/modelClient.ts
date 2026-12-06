import type { JsonSchemaObject } from '../tools/contract.ts'

/**
 * What the tool loop needs from a model provider. A provider module (see providers/) implements it and is the only
 * code that knows the provider's request format, streaming events and history items.
 */

export type AssistantModel = 'gpt-6.2-sol' | 'gpt-6.1-terra' | 'gpt-6-luna'
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type ServiceTier = 'default' | 'fast'

export const DEFAULT_MODEL: AssistantModel = 'gpt-6.2-sol'
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'high'
export const DEFAULT_SERVICE_TIER: ServiceTier = 'default'

export type ModelTool = { name: string; description: string; parameters: JsonSchemaObject }
export type ModelRequest = {
  instructions: string
  tools: readonly ModelTool[]
  model?: AssistantModel
  reasoningEffort?: ReasoningEffort
  serviceTier?: ServiceTier
}
export type ModelToolCall = { callId: string; name: string; arguments: string }
export type ModelUsage = {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningTokens: number
}

export type ModelEvent =
  | { type: 'text'; delta: string }
  /** The model started asking for a tool; its arguments arrive with `done`. */
  | { type: 'tool_call'; callId: string; name: string }
  /** The response finished. Its tool calls, if any, must each get a result before the next `stream`. */
  | { type: 'done'; toolCalls: ModelToolCall[]; usage?: ModelUsage; compacted?: true }

/** A failure the user should see as is: the message is already readable. */
export class ModelError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ModelError'
    this.code = code
  }
}

export type HistoryMessage = { role: 'user'; text: string } | { role: 'assistant'; text: string }

/** Default token threshold for history compaction and the UI context gauge. */
export const DEFAULT_CONTEXT_LIMIT_TOKENS = 64_000

export type CompactionResult = { compacted: boolean; outputTokens?: number }

/** One conversation with one provider. It owns the history sent to the model. */
export interface ModelConversation {
  /** Token threshold at which this conversation compacts its history, used for the UI gauge. */
  readonly contextLimitTokens?: number
  /** Ensure prior visible turns exist in model history if provider state was lost or desynced. */
  syncHistory?(messages: readonly HistoryMessage[]): void
  addUserMessage(text: string): void
  /**
   * Stream one model response and add it to the history once it completes. Throws ModelError on failure and the
   * signal's reason when aborted; an unfinished response leaves the history unchanged.
   */
  stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent, void, undefined>
  /** The result for a tool call from the last `done`, as the text the model reads. */
  addToolResult(callId: string, output: string): void
  /** Manually compact the conversation history now (e.g., via /v1/responses/compact). */
  compact?(request: ModelRequest, signal: AbortSignal): Promise<CompactionResult>
  /** Serializable provider state for persistence across reloads. */
  snapshot?(): unknown
  /** Restore previously serialized provider state. */
  restore?(state: unknown): void
  reset(): void
}
