/**
 * A small Markdown subset for the assistant's replies: paragraphs, headings, lists (nested), block quotes, rules,
 * fenced code, inline code, bold and italic. Links keep only their text. The result is plain data that the chat
 * renders as React elements, so nothing the model writes is ever parsed as HTML. Text still streaming in is fine:
 * an unclosed code fence runs to the end, and an unclosed `**` stays literal until its closing marker arrives.
 */

export type Inline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: Inline[] }
  | { type: 'em'; children: Inline[] }
  | { type: 'break' }

export type ListItem = { children: Inline[]; sublist?: ListBlock }
export type ListBlock = { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
export type Block =
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'heading'; level: number; children: Inline[] }
  | { type: 'code'; language: string; text: string }
  | { type: 'quote'; children: Block[] }
  | { type: 'rule' }
  | ListBlock

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const QUOTE = /^\s{0,3}>\s?/
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const LINK = /^\[([^\]]*)\]\(([^()\s]*(?:\([^()\s]*\))?[^()\s]*)(?:\s+"[^"]*")?\)/
const ESCAPABLE = /[\\`*_[\]()#+\-.!>~|{}]/
const WORD = /[\p{L}\p{N}_]/u

// ---------- Inline ----------

function isWord(char: string | undefined) {
  return char !== undefined && WORD.test(char)
}

/** Where an emphasis run that opens at `start` closes, or -1. Underscores must sit at word boundaries (snake_case). */
function closingMarker(text: string, marker: string, start: number) {
  const opensAt = start - marker.length
  if (!text[start] || /\s/.test(text[start])) return -1
  if (marker[0] === '_' && isWord(text[opensAt - 1])) return -1
  for (let end = text.indexOf(marker, start + 1); end !== -1; end = text.indexOf(marker, end + 1)) {
    // `*a **b** c*`: a single marker never closes inside a run of two or more.
    if (marker.length === 1 && (text[end - 1] === marker || text[end + 1] === marker)) {
      while (text[end + 1] === marker) end++
      continue
    }
    if (/\s/.test(text[end - 1])) continue
    // `***both***`: a double marker closes on the last two characters of a longer run.
    while (marker.length === 2 && text[end + 2] === marker[0]) end++
    if (marker[0] === '_' && isWord(text[end + marker.length])) continue
    return end
  }
  return -1
}

function codeSpan(text: string, start: number) {
  let ticks = 1
  while (text[start + ticks] === '`') ticks++
  const fence = '`'.repeat(ticks)
  const end = text.indexOf(fence, start + ticks)
  if (end === -1) return undefined
  let code = text.slice(start + ticks, end)
  if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ')) code = code.slice(1, -1)
  return { inline: { type: 'code', text: code } as Inline, next: end + ticks }
}

function emphasis(text: string, start: number) {
  const marker =
    text.startsWith('**', start) || text.startsWith('__', start) ? text.slice(start, start + 2) : text[start]
  const end = closingMarker(text, marker, start + marker.length)
  if (end === -1) return undefined
  const children = parseInline(text.slice(start + marker.length, end))
  const inline: Inline = marker.length === 2 ? { type: 'strong', children } : { type: 'em', children }
  return { inline, next: end + marker.length }
}

/** One construct starting at `index`, or undefined when the character is plain text there. */
function inlineAt(text: string, index: number): { inline: Inline | Inline[]; next: number } | undefined {
  const char = text[index]
  if (char === '\\' && ESCAPABLE.test(text[index + 1] ?? '')) {
    return { inline: { type: 'text', text: text[index + 1] }, next: index + 2 }
  }
  if (char === '\n') return { inline: { type: 'break' }, next: index + 1 }
  if (char === '`') return codeSpan(text, index)
  if (char === '*' || char === '_') return emphasis(text, index)
  if (char === '[') {
    const link = LINK.exec(text.slice(index))
    if (link) return { inline: parseInline(link[1]), next: index + link[0].length }
  }
  return undefined
}

export function parseInline(text: string): Inline[] {
  const result: Inline[] = []
  let plain = ''
  const pushText = (value: string) => {
    const last = result.at(-1)
    if (last?.type === 'text') last.text += value
    else result.push({ type: 'text', text: value })
  }
  let index = 0
  while (index < text.length) {
    const found = inlineAt(text, index)
    if (!found) {
      plain += text[index]
      index++
      continue
    }
    if (plain) pushText(plain)
    plain = ''
    for (const inline of Array.isArray(found.inline) ? found.inline : [found.inline]) {
      if (inline.type === 'text') pushText(inline.text)
      else result.push(inline)
    }
    index = found.next
  }
  if (plain) pushText(plain)
  return result
}

// ---------- Blocks ----------

function indentOf(line: string) {
  return line.length - line.trimStart().length
}

function startsBlock(line: string) {
  return FENCE.test(line) || HEADING.test(line) || LIST_ITEM.test(line) || QUOTE.test(line) || RULE.test(line)
}

function parseFence(lines: readonly string[], start: number) {
  const [, fence, language] = FENCE.exec(lines[start]) ?? ['', '```', '']
  const closing = new RegExp(`^\\s{0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`)
  const body: string[] = []
  let index = start + 1
  while (index < lines.length && !closing.test(lines[index])) body.push(lines[index++])
  return { block: { type: 'code', language, text: body.join('\n') } as Block, next: index + 1 }
}

/** A blank line ends a list unless more items at this level or deeper follow it. */
function listContinuesAfterBlank(lines: readonly string[], index: number, baseIndent: number) {
  const after = lines.slice(index + 1).find(next => next.trim())
  const nextItem = after === undefined ? null : LIST_ITEM.exec(after)
  return nextItem !== null && nextItem[1].length >= baseIndent
}

type ListState = { list: ListBlock; texts: string[]; baseIndent: number }

/** Apply one line to the list being built; returns the next line index, or -1 when the line ends the list. */
function listLine(lines: readonly string[], index: number, state: ListState): number {
  const { list, texts, baseIndent } = state
  const line = lines[index]
  if (!line.trim()) return listContinuesAfterBlank(lines, index, baseIndent) ? index + 1 : -1
  const item = LIST_ITEM.exec(line)
  if (item && item[1].length >= baseIndent + 2 && list.items.length) {
    const nested = parseList(lines, index)
    list.items[list.items.length - 1].sublist = nested.block
    return nested.next
  }
  if (item && item[1].length >= baseIndent) {
    if (/\d/.test(item[2]) !== list.ordered) return -1
    list.items.push({ children: [] })
    texts.push(item[3])
    return index + 1
  }
  if (indentOf(line) > baseIndent && list.items.length && !startsBlock(line.trimStart())) {
    texts[texts.length - 1] += `\n${line.trim()}`
    return index + 1
  }
  return -1
}

function parseList(lines: readonly string[], start: number): { block: ListBlock; next: number } {
  const first = LIST_ITEM.exec(lines[start])
  const ordered = /\d/.test(first?.[2] ?? '')
  const state: ListState = {
    list: { type: 'list', ordered, start: ordered ? Number.parseInt(first?.[2] ?? '1', 10) : 1, items: [] },
    texts: [],
    baseIndent: first?.[1].length ?? 0,
  }
  let index = start
  while (index < lines.length) {
    const next = listLine(lines, index, state)
    if (next === -1) break
    index = next
  }
  state.list.items.forEach((entry, position) => {
    entry.children = parseInline(state.texts[position])
  })
  return { block: state.list, next: index }
}

function parseParagraph(lines: readonly string[], start: number) {
  const body = [lines[start].trim()]
  let index = start + 1
  while (index < lines.length && lines[index].trim() && !startsBlock(lines[index])) body.push(lines[index++].trim())
  return { block: { type: 'paragraph', children: parseInline(body.join('\n')) } as Block, next: index }
}

function parseQuote(lines: readonly string[], start: number) {
  const body: string[] = []
  let index = start
  while (index < lines.length && QUOTE.test(lines[index])) body.push(lines[index++].replace(QUOTE, ''))
  return { block: { type: 'quote', children: parseBlocks(body) } as Block, next: index }
}

function parseBlocks(lines: readonly string[]): Block[] {
  const blocks: Block[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const heading = HEADING.exec(line)
    let parsed: { block: Block; next: number }
    if (!line.trim()) {
      index++
      continue
    } else if (FENCE.test(line)) parsed = parseFence(lines, index)
    else if (heading) {
      parsed = {
        block: { type: 'heading', level: heading[1].length, children: parseInline(heading[2]) },
        next: index + 1,
      }
    } else if (RULE.test(line)) parsed = { block: { type: 'rule' }, next: index + 1 }
    else if (LIST_ITEM.test(line)) parsed = parseList(lines, index)
    else if (QUOTE.test(line)) parsed = parseQuote(lines, index)
    else parsed = parseParagraph(lines, index)
    blocks.push(parsed.block)
    index = parsed.next
  }
  return blocks
}

export function parseMarkdown(text: string): Block[] {
  return parseBlocks(text.replace(/\r\n?/g, '\n').split('\n'))
}
