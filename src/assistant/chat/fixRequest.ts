/** An error the user asked the assistant to fix from the editor's quick fix ("Fix with Assistant", T-08). */
export type FixRequest = { fileName: string; line: number; message: string }

const MAX_MESSAGE_CHARS = 300

/** The chat message sent for a fix request: short, since it shows as the user's own message. */
export function fixRequestMessage({ fileName, line, message }: FixRequest) {
  const error = message.replace(/\s+/g, ' ').trim()
  const shown = error.length > MAX_MESSAGE_CHARS ? `${error.slice(0, MAX_MESSAGE_CHARS - 1)}…` : error
  return `Fix the error in ${fileName} at line ${line}: ${shown}`
}
