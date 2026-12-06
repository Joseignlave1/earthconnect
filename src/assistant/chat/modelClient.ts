import type { JsonSchemaObject } from '../tools/contract.ts'

/**
 * What the tool loop needs from a model provider. A provider module (see providers/) implements it and is the only
 * code that knows the provider's request format, streaming events and history items.
 */

export type ModelTool = { name: string; description: string; parameters: JsonSchemaObject }
export type ModelRequest = { instructions: string; tools: readonly ModelTool[] }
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
  | { type: 'done'; toolCalls: ModelToolCall[]; usage?: ModelUsage }

/** A failure the user should see as is: the message is already readable. */
export class ModelError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ModelError'
    this.code = code
  }
}

/** One conversation with one provider. It owns the history sent to the model. */
export interface ModelConversation {
  addUserMessage(text: string): void
  /**
   * Stream one model response and add it to the history once it completes. Throws ModelError on failure and the
   * signal's reason when aborted; an unfinished response leaves the history unchanged.
   */
  stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent, void, undefined>
  /** The result for a tool call from the last `done`, as the text the model reads. */
  addToolResult(callId: string, output: string): void
  reset(): void
}
