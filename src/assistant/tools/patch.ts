import type { ChangedLines, ToolError } from './contract.ts'

export type TextEdit = { oldText: string; newText: string }

/** Standard FNV-1a over the exact UTF-8 text, without newline normalization. */
export function sourceVersion(source: string): string {
  let hash = 0x811c9dc5
  for (const byte of new TextEncoder().encode(source)) hash = Math.imul(hash ^ byte, 0x01000193)
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function lineAt(source: string, offset: number) {
  return 1 + (source.slice(0, offset).match(/\r\n|\r|\n/g)?.length ?? 0)
}

/** A minimal enclosing range in the final text; deletions anchor to the next surviving line. */
function changedLines(before: string, after: string): ChangedLines {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  if (start === before.length && start === after.length) return { start: 1, end: 1 }
  let oldEnd = before.length
  let newEnd = after.length
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  return { start: lineAt(after, start), end: lineAt(after, Math.max(start, newEnd - 1)) }
}

export function applyEdits(
  source: string,
  edits: readonly TextEdit[],
): { ok: true; source: string; changedLines: ChangedLines } | { ok: false; error: ToolError } {
  if (!edits.length) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENTS',
        message: 'edits must contain at least one patch.',
        details: { path: 'edits' },
      },
    }
  }
  let result = source
  for (const [editIndex, { oldText, newText }] of edits.entries()) {
    if (!oldText.length) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENTS',
          message: `Edit ${editIndex + 1}: oldText must not be empty. Read the file and copy the exact text.`,
          details: { path: `edits[${editIndex}].oldText`, editIndex },
        },
      }
    }
    const index = result.indexOf(oldText)
    if (index < 0) {
      return {
        ok: false,
        error: {
          code: 'PATCH_NOT_FOUND',
          message: `Edit ${editIndex + 1}: oldText was not found. Read the file again and copy the exact text.`,
          details: { editIndex },
        },
      }
    }
    let occurrences = 1
    for (let next = result.indexOf(oldText, index + 1); next >= 0; next = result.indexOf(oldText, next + 1)) {
      occurrences++
    }
    if (occurrences > 1) {
      return {
        ok: false,
        error: {
          code: 'PATCH_AMBIGUOUS',
          message: `Edit ${editIndex + 1}: oldText matches ${occurrences} times. Read the file and include more surrounding text.`,
          details: { editIndex, occurrences },
        },
      }
    }
    result = result.slice(0, index) + newText + result.slice(index + oldText.length)
  }
  return { ok: true, source: result, changedLines: changedLines(source, result) }
}
