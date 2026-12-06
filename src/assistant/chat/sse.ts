export type ServerSentEvent = { event: string; data: string }

function parseBlock(block: string): ServerSentEvent | undefined {
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return data.length ? { event, data: data.join('\n') } : undefined
}

/** Parse a text/event-stream body. Events may be split across chunks at any byte. */
export async function* readServerSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader()
  // Streaming mode keeps a multi-byte character split across chunks intact.
  const decoder = new TextDecoder()
  let buffer = ''
  // A chunk ending in '\r' may be the first half of '\r\n'; hold it until the next chunk.
  let carriage = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      let text = carriage + decoder.decode(value, { stream: true })
      carriage = text.endsWith('\r') ? '\r' : ''
      if (carriage) text = text.slice(0, -1)
      buffer += text.replace(/\r\n?/g, '\n')
      let end = buffer.indexOf('\n\n')
      while (end !== -1) {
        const event = parseBlock(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
        if (event) yield event
        end = buffer.indexOf('\n\n')
      }
    }
    const last = parseBlock(buffer + (carriage ? '\n' : ''))
    if (last) yield last
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
