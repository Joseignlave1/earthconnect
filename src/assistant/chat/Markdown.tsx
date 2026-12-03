import { createElement, Fragment, type ReactNode, useMemo } from 'react'
import { type Block, type Inline, type ListBlock, parseMarkdown } from './markdown.ts'

function renderInline(inlines: readonly Inline[]): ReactNode[] {
  return inlines.map((inline, index) => {
    switch (inline.type) {
      case 'text':
        return <Fragment key={index}>{inline.text}</Fragment>
      case 'code':
        return <code key={index}>{inline.text}</code>
      case 'strong':
        return <strong key={index}>{renderInline(inline.children)}</strong>
      case 'em':
        return <em key={index}>{renderInline(inline.children)}</em>
      case 'break':
        return <br key={index} />
    }
  })
}

function renderList(list: ListBlock, key: number) {
  const items = list.items.map((item, index) => (
    <li key={index}>
      {renderInline(item.children)}
      {item.sublist ? renderList(item.sublist, 0) : null}
    </li>
  ))
  return list.ordered ? (
    <ol key={key} start={list.start === 1 ? undefined : list.start}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  )
}

function renderBlocks(blocks: readonly Block[]): ReactNode[] {
  return blocks.map((block, index) => {
    switch (block.type) {
      case 'paragraph':
        return <p key={index}>{renderInline(block.children)}</p>
      case 'heading':
        // Headings stay small inside a chat bubble; h1 and h2 both map to h3.
        return createElement(
          `h${Math.min(6, Math.max(3, block.level + 1))}`,
          { key: index },
          renderInline(block.children),
        )
      case 'code':
        return (
          <pre key={index} data-language={block.language || undefined}>
            <code>{block.text}</code>
          </pre>
        )
      case 'quote':
        return <blockquote key={index}>{renderBlocks(block.children)}</blockquote>
      case 'rule':
        return <hr key={index} />
      case 'list':
        return renderList(block, index)
    }
  })
}

/** The assistant's reply text as formatted elements. Never uses innerHTML: model output cannot inject markup. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return <div className={className}>{renderBlocks(blocks)}</div>
}
