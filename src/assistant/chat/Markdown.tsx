import { FileCode, MapPin } from 'lucide-react'
import { createElement, Fragment, type ReactNode, useMemo } from 'react'
import {
  type Block,
  type FileTarget,
  type Inline,
  type ListBlock,
  type LocationTarget,
  type TableBlock,
  parseMarkdown,
} from './markdown.ts'

type MarkdownHandlers = {
  onNavigateLocation?: (target: LocationTarget) => void
  onOpenFile?: (target: FileTarget) => void
}

const BODY_LABELS = { earth: 'Earth', moon: 'Moon', mars: 'Mars' } as const

function renderInline(inlines: readonly Inline[], handlers: MarkdownHandlers): ReactNode[] {
  return inlines.map((inline, index) => {
    switch (inline.type) {
      case 'text':
        return <Fragment key={index}>{inline.text}</Fragment>
      case 'code':
        return <code key={index}>{inline.text}</code>
      case 'strong':
        return <strong key={index}>{renderInline(inline.children, handlers)}</strong>
      case 'em':
        return <em key={index}>{renderInline(inline.children, handlers)}</em>
      case 'location': {
        const { body, latitude, longitude } = inline.location
        const title = `Fly to ${BODY_LABELS[body]} (${latitude.toFixed(3)}°, ${longitude.toFixed(3)}°)`
        return (
          <button
            key={index}
            type="button"
            className="assistant-location-link"
            title={title}
            onClick={() => handlers.onNavigateLocation?.(inline.location)}
          >
            <MapPin size={11} aria-hidden="true" />
            <span>{renderInline(inline.children, handlers)}</span>
          </button>
        )
      }
      case 'file':
        return (
          <button
            key={index}
            type="button"
            className="assistant-file-link"
            title={`Open ${inline.file.ref}`}
            onClick={() => handlers.onOpenFile?.(inline.file)}
          >
            <FileCode size={11} aria-hidden="true" />
            <span>{renderInline(inline.children, handlers)}</span>
          </button>
        )
      case 'break':
        return <br key={index} />
    }
  })
}

function renderList(list: ListBlock, key: number, handlers: MarkdownHandlers) {
  const items = list.items.map((item, index) => (
    <li key={index}>
      {renderInline(item.children, handlers)}
      {item.sublist ? renderList(item.sublist, 0, handlers) : null}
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

function renderTable(table: TableBlock, key: number, handlers: MarkdownHandlers) {
  return (
    <div key={key} className="assistant-table-wrap">
      <table>
        <thead>
          <tr>
            {table.head.map((cell, col) => (
              <th key={col} style={table.align[col] ? { textAlign: table.align[col] } : undefined}>
                {renderInline(cell, handlers)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, col) => (
                <td key={col} style={table.align[col] ? { textAlign: table.align[col] } : undefined}>
                  {renderInline(cell, handlers)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function renderBlocks(blocks: readonly Block[], handlers: MarkdownHandlers): ReactNode[] {
  return blocks.map((block, index) => {
    switch (block.type) {
      case 'paragraph':
        return <p key={index}>{renderInline(block.children, handlers)}</p>
      case 'heading':
        // Headings stay small inside a chat bubble; h1 and h2 both map to h3.
        return createElement(
          `h${Math.min(6, Math.max(3, block.level + 1))}`,
          { key: index },
          renderInline(block.children, handlers),
        )
      case 'code':
        return (
          <pre key={index} data-language={block.language || undefined}>
            <code>{block.text}</code>
          </pre>
        )
      case 'quote':
        return <blockquote key={index}>{renderBlocks(block.children, handlers)}</blockquote>
      case 'rule':
        return <hr key={index} />
      case 'table':
        return renderTable(block, index, handlers)
      case 'list':
        return renderList(block, index, handlers)
    }
  })
}

/** The assistant's reply text as formatted elements. Never uses innerHTML: model output cannot inject markup. */
export function Markdown({
  text,
  className,
  onNavigateLocation,
  onOpenFile,
}: {
  text: string
  className?: string
  onNavigateLocation?: (target: LocationTarget) => void
  onOpenFile?: (target: FileTarget) => void
}) {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  return <div className={className}>{renderBlocks(blocks, { onNavigateLocation, onOpenFile })}</div>
}
