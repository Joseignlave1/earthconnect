import type { AssistantToolHost, RunOutcome, ToolResult } from '../tools/contract.ts'

/** Failed runs of one file the assistant may try to fix in one reply before it has to hand the error to the user. */
export const MAX_FIX_ATTEMPTS = 3

/** Guidance for the model sent next to a tool result, and the text the chat's tool row shows. */
export type AttemptOutcome = { note?: string; detail?: string }

export type FixAttempts = {
  /** A result to send instead of running the tool, when the file has used up its attempts; otherwise undefined. */
  before: (name: string, input: unknown) => { result: ToolResult<never>; detail: string } | undefined
  /** Count a failed run, or forget the failures once the file runs. */
  after: (name: string, result: ToolResult<unknown>) => AttemptOutcome
}

function runFileId(name: string, input: unknown) {
  if (name !== 'run_shader' || typeof input !== 'object' || input === null) return undefined
  const { fileId } = input as { fileId?: unknown }
  return typeof fileId === 'string' ? fileId : undefined
}

/** "compile error · line 12", or "· helpers.wgsl:4" when the error is in another file of the program. */
export function failureDetail(outcome: RunOutcome) {
  const kind = outcome.status === 'compile_error' ? 'compile error' : 'runtime error'
  const first = outcome.diagnostics.find(item => item.severity === 'error' && item.line > 0)
  if (!first) return kind
  return first.fileId === outcome.fileId ? `${kind} · line ${first.line}` : `${kind} · ${first.fileName}:${first.line}`
}

function failureNote(count: number) {
  if (count < MAX_FIX_ATTEMPTS) {
    return `This run failed (attempt ${count} of ${MAX_FIX_ATTEMPTS} in this reply). Read the diagnostics, fix the code they point to with edit_shader, and run the file again.`
  }
  return `This run failed ${MAX_FIX_ATTEMPTS} times in this reply, the limit: do not edit or run this file again now. Explain the error to the user: the file and line from the diagnostics, the code on that line, what you think is wrong, and what they could try.`
}

/**
 * The retry limit for fixing a shader (T-08). The model is told about it in the instructions; this makes it hold
 * even when the model does not follow them. Create one per reply.
 */
export function createFixAttempts(getHost: () => AssistantToolHost | null): FixAttempts {
  const failures = new Map<string, number>()
  return {
    before(name, input) {
      const fileId = runFileId(name, input)
      if (fileId === undefined || (failures.get(fileId) ?? 0) < MAX_FIX_ATTEMPTS) return undefined
      const fileName = getHost()?.readFile(fileId)?.name ?? fileId
      const message = `Not run: ${fileName} already failed ${MAX_FIX_ATTEMPTS} times in this reply, the limit. Stop trying and explain the remaining error to the user with the file, line and code from the last diagnostics.`
      return { result: { ok: false, error: { code: 'CANCELLED', message } }, detail: 'Retry limit reached' }
    },
    after(name, result) {
      if (name !== 'run_shader' || !result.ok) return {}
      const outcome = result.data as RunOutcome
      if (outcome.status === 'ok') {
        failures.delete(outcome.fileId)
        return {}
      }
      const count = (failures.get(outcome.fileId) ?? 0) + 1
      failures.set(outcome.fileId, count)
      return { note: failureNote(count), detail: failureDetail(outcome) }
    },
  }
}
