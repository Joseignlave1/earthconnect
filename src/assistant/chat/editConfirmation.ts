import type { AssistantToolHost } from '../tools/contract.ts'
import { applyEdits, sourceVersion } from '../tools/patch.ts'
import { validateToolInput } from '../tools/validate.ts'
import type { EditConfirmation } from './chatStore.ts'

/**
 * The approval to ask for before a tool call, or undefined when it needs none. Only edits to the user's own files
 * are asked: an edit replaces the file's undo history, so the user could not take it back with Ctrl+Z. Files the
 * assistant created in this conversation (`ownFiles`) are edited freely, and so is an edit that would fail anyway:
 * dispatchTool reports that error to the model without the user having to read it.
 */
export function editConfirmation(
  name: string,
  input: unknown,
  host: AssistantToolHost,
  ownFiles: ReadonlySet<string>,
): EditConfirmation | undefined {
  if (name !== 'edit_shader') return undefined
  const checked = validateToolInput('edit_shader', input)
  if (!checked.ok || ownFiles.has(checked.value.fileId)) return undefined
  const { fileId, baseVersion, edits } = checked.value
  const file = host.readFile(fileId)
  if (!file || sourceVersion(file.source) !== baseVersion || !applyEdits(file.source, edits).ok) return undefined
  return { fileName: file.name, edits }
}
