import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FilePen,
  Hand,
  LoaderCircle,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getAssistantToolHost } from '../toolHostStore.ts'
import { ToolFailure } from '../tools/dispatch.ts'
import {
  type Approval,
  type AssistantMessage,
  assistantChat,
  type ChatStore,
  type ContextUsage,
  type EditConfirmation,
  type ToolPart,
} from './chatStore.ts'
import type { FileTarget, LocationTarget } from './markdown.ts'
import { Markdown } from './Markdown.tsx'
import { ModelPicker } from './ModelPicker.tsx'
import './AssistantChat.css'

const EXAMPLE_PROMPTS = [
  'Find Earth analogues for Jezero crater on Mars.',
  'Score flat, dry terrain like the Apollo 11 landing site, and show me the top regions.',
  'Why does my shader not compile?',
]

type Answer = (callId: string, approval: Approval) => void

const STATUS_ICONS = { running: LoaderCircle, awaiting: Hand, ok: Check, error: X, cancelled: Square }
const STATUS_LABELS = {
  running: 'running',
  awaiting: 'waiting for your approval',
  ok: 'done',
  error: 'failed',
  cancelled: 'not run',
}

function EditCard({
  callId,
  confirmation,
  onAnswer,
}: {
  callId: string
  confirmation: EditConfirmation
  onAnswer: Answer
}) {
  const { action, fileName, edits } = confirmation
  const isDelete = action === 'delete'
  const Icon = isDelete ? Trash2 : FilePen
  return (
    <div
      className="assistant-confirm"
      role="group"
      aria-label={isDelete ? `Approve deleting ${fileName}` : `Approve the edit to ${fileName}`}
    >
      <p className="assistant-confirm-title">
        <Icon size={13} aria-hidden="true" />
        <span>
          {isDelete ? (
            <>
              Delete <code>{fileName}</code>?
            </>
          ) : (
            <>
              Edit <code>{fileName}</code>? {edits.length === 1 ? '1 change' : `${edits.length} changes`}
            </>
          )}
        </span>
      </p>
      {!isDelete ? (
        <div className="assistant-edits">
          {edits.map((edit, index) => (
            <div key={index} className="assistant-edit">
              <pre className="assistant-edit-old" aria-label="Current text">
                {edit.oldText}
              </pre>
              <pre className="assistant-edit-new" aria-label="New text">
                {edit.newText || '(removed)'}
              </pre>
            </div>
          ))}
        </div>
      ) : null}
      <p className="assistant-confirm-note">
        {isDelete
          ? 'This permanently removes the file and cannot be undone.'
          : "Applying it restarts this file's undo history."}
      </p>
      <div className="assistant-confirm-actions">
        <button type="button" className="assistant-button" data-primary="" onClick={() => onAnswer(callId, 'apply')}>
          {isDelete ? 'Delete' : 'Apply'}
        </button>
        {!isDelete ? (
          <button
            type="button"
            className="assistant-button"
            title={`Apply, and let the assistant keep fixing ${fileName} without asking again in this reply`}
            onClick={() => onAnswer(callId, 'allow')}
          >
            Apply and allow fixes
          </button>
        ) : null}
        <button type="button" className="assistant-button" onClick={() => onAnswer(callId, 'skip')}>
          Skip
        </button>
      </div>
    </div>
  )
}

function formatInspectValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function summarizeValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const oneLine = value.replace(/\s+/g, ' ').trim()
    if (!oneLine) return undefined
    return oneLine.length > 36 ? `${oneLine.slice(0, 35)}…` : oneLine
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.length}]`
  return typeof value === 'object' && value !== null ? '{…}' : undefined
}

function summarizeInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input === 'string') return input.trim() || undefined
  if (typeof input !== 'object' || Array.isArray(input)) return String(input)
  const parts: string[] = []
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const shown = summarizeValue(value)
    if (shown !== undefined) parts.push(`${key}: ${shown}`)
    if (parts.length >= 3) break
  }
  return parts.length ? parts.join(' · ') : undefined
}

function ToolRow({ part, onAnswer }: { part: ToolPart; onAnswer: Answer }) {
  const [expanded, setExpanded] = useState(false)
  const Icon = STATUS_ICONS[part.status]
  const Chevron = expanded ? ChevronDown : ChevronRight
  const inspectable = part.input !== undefined || part.output !== undefined
  const summary = summarizeInput(part.input)

  const headerContent = (
    <>
      <Wrench className="assistant-tool-kind" size={12} aria-hidden="true" />
      <code>{part.name}</code>
      {summary ? <span className="assistant-tool-summary">{summary}</span> : null}
      {part.detail ? <span className="assistant-tool-detail">{part.detail}</span> : null}
      <span className="assistant-tool-end">
        <Icon className="assistant-tool-status" size={13} aria-label={STATUS_LABELS[part.status]} />
        {inspectable ? <Chevron className="assistant-tool-chevron" size={13} aria-hidden="true" /> : null}
      </span>
    </>
  )

  return (
    <div className="assistant-tool-item" data-expanded={expanded ? '' : undefined}>
      {inspectable ? (
        <button
          type="button"
          className="assistant-tool assistant-tool-toggle"
          data-status={part.status}
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          {headerContent}
        </button>
      ) : (
        <div className="assistant-tool" data-status={part.status}>
          {headerContent}
        </div>
      )}
      {expanded && inspectable ? (
        <div className="assistant-tool-inspector" data-status={part.status}>
          {part.input !== undefined ? (
            <div className="assistant-tool-section">
              <span className="assistant-tool-label">Arguments</span>
              <pre>{formatInspectValue(part.input)}</pre>
            </div>
          ) : null}
          {part.output !== undefined ? (
            <div className="assistant-tool-section">
              <span className="assistant-tool-label">Output</span>
              <pre>{formatInspectValue(part.output)}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
      {part.status === 'awaiting' && part.confirmation ? (
        <EditCard callId={part.callId} confirmation={part.confirmation} onAnswer={onAnswer} />
      ) : null}
    </div>
  )
}

function navigatePreviewLocation(target: LocationTarget) {
  try {
    getAssistantToolHost()?.focusLocation?.(target.body, target.latitude, target.longitude)
  } catch (error) {
    if (error instanceof ToolFailure && error.code === 'ENGINE_NOT_READY') return
    throw error
  }
}

function openShaderFile(target: FileTarget) {
  const host = getAssistantToolHost()
  if (!host) return
  const wanted = target.ref.toLowerCase()
  const file = host.listFiles().find(entry => entry.id === target.ref || entry.name.toLowerCase() === wanted)
  if (file) host.openFile(file.id)
}

function Reply({ message, onAnswer }: { message: AssistantMessage; onAnswer: Answer }) {
  const waiting = message.status === 'streaming' && message.parts.length === 0
  return (
    <div className="assistant-message" data-role="assistant" data-status={message.status}>
      {message.parts.map((part, index) =>
        part.kind === 'text' ? (
          <Markdown
            key={index}
            className="assistant-text assistant-markdown"
            text={part.text}
            onNavigateLocation={navigatePreviewLocation}
            onOpenFile={openShaderFile}
          />
        ) : (
          <ToolRow key={part.callId} part={part} onAnswer={onAnswer} />
        ),
      )}
      {waiting ? <LoaderCircle className="assistant-waiting" size={14} aria-label="Waiting for a reply" /> : null}
      {message.status === 'stopped' ? <p className="assistant-note">Stopped.</p> : null}
      {message.status === 'error' ? (
        <p className="assistant-note" role="alert">
          {message.error ?? 'Something went wrong.'}
        </p>
      ) : null}
    </div>
  )
}

function EmptyState({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div className="assistant-empty">
      <Sparkles size={20} aria-hidden="true" />
      <p className="assistant-empty-title">Ask in plain language</p>
      <p className="assistant-empty-body">
        The assistant writes and runs WGSL scoring functions over the whole Earth, then explains the results.
      </p>
      <ul className="assistant-examples">
        {EXAMPLE_PROMPTS.map(prompt => (
          <li key={prompt}>
            <button type="button" onClick={() => onPick(prompt)}>
              {prompt}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

const CONTEXT_RING_RADIUS = 6.5
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS

function formatTokens(tokens: number): string {
  if (tokens >= 1000) {
    const k = tokens / 1000
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`
  }
  return String(tokens)
}

function ContextTooltip({
  context,
  percent,
  busy,
  compacting,
  error,
  onCompact,
}: {
  context: ContextUsage
  percent: number
  busy: boolean
  compacting: boolean
  error?: string
  onCompact: () => void
}) {
  const cached = context.cachedTokens ?? 0
  const cachePercent = context.usedTokens > 0 ? Math.round((cached / context.usedTokens) * 100) : 0
  const compacted = context.compactedCount ?? 0
  return (
    <div className="assistant-context-tooltip" role="region" aria-label="Context usage details">
      <div className="assistant-context-tooltip-row">
        <span>Context</span>
        <strong>
          {formatTokens(context.usedTokens)} / {formatTokens(context.limitTokens)} ({percent}%)
        </strong>
      </div>
      {cached > 0 ? (
        <div className="assistant-context-tooltip-row">
          <span>Cached</span>
          <span>
            {formatTokens(cached)} ({cachePercent}%)
          </span>
        </div>
      ) : null}
      {compacted > 0 ? (
        <div className="assistant-context-tooltip-row">
          <span>Compacted</span>
          <span>{compacted}×</span>
        </div>
      ) : null}
      <p className="assistant-context-tooltip-note">Auto-compacts at {formatTokens(context.limitTokens)} tokens</p>
      {error ? <p className="assistant-context-tooltip-error">{error}</p> : null}
      <button
        type="button"
        className="assistant-button assistant-compact-button"
        disabled={busy}
        onClick={() => onCompact()}
      >
        {compacting ? (
          <>
            <LoaderCircle className="assistant-compact-spin" size={12} aria-hidden="true" />
            <span>Compacting…</span>
          </>
        ) : (
          'Compact now'
        )}
      </button>
    </div>
  )
}

function ContextMeter({
  context,
  busy,
  compacting,
  error,
  onCompact,
}: {
  context: ContextUsage
  busy: boolean
  compacting: boolean
  error?: string
  onCompact: () => void
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const ratio = context.limitTokens > 0 ? Math.min(1, Math.max(0, context.usedTokens / context.limitTokens)) : 0
  const percent = Math.round(ratio * 100)
  const tone = ratio >= 0.85 ? 'high' : ratio >= 0.65 ? 'warn' : 'normal'
  const offset = CONTEXT_RING_CIRCUMFERENCE * (1 - ratio)
  const label = `Context usage: ${formatTokens(context.usedTokens)} of ${formatTokens(context.limitTokens)} tokens (${percent}%)`

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <div
      ref={root}
      className="assistant-context"
      data-tone={tone}
      data-open={open ? '' : undefined}
      data-compacting={compacting ? '' : undefined}
    >
      <button
        type="button"
        className="assistant-context-trigger"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <svg className="assistant-context-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle className="assistant-context-track" cx="9" cy="9" r={CONTEXT_RING_RADIUS} />
          <circle
            className="assistant-context-arc"
            cx="9"
            cy="9"
            r={CONTEXT_RING_RADIUS}
            strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
            strokeDashoffset={compacting ? CONTEXT_RING_CIRCUMFERENCE * 0.72 : offset}
            strokeLinecap={compacting || ratio > 0 ? 'round' : 'butt'}
            transform="rotate(-90 9 9)"
          />
        </svg>
        <span className="assistant-context-pct" aria-hidden="true">
          {compacting ? '…' : `${percent}%`}
        </span>
      </button>
      <ContextTooltip
        context={context}
        percent={percent}
        busy={busy}
        compacting={compacting}
        error={error}
        onCompact={onCompact}
      />
    </div>
  )
}

function ComposerActions({
  context,
  busy,
  compacting,
  compactError,
  canSend,
  onCompact,
  onStop,
}: {
  context?: ContextUsage
  busy: boolean
  compacting: boolean
  compactError?: string
  canSend: boolean
  onCompact: () => void
  onStop: () => void
}) {
  return (
    <div className="assistant-composer-actions">
      {context ? (
        <ContextMeter
          context={context}
          busy={busy}
          compacting={compacting}
          error={compactError}
          onCompact={onCompact}
        />
      ) : null}
      {busy ? (
        <button type="button" className="assistant-send" onClick={onStop} title="Stop" aria-label="Stop the reply">
          <Square size={13} aria-hidden="true" />
        </button>
      ) : (
        <button type="submit" className="assistant-send" disabled={!canSend} title="Send" aria-label="Send">
          <ArrowUp size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

export function AssistantChat({ store = assistantChat }: { store?: ChatStore }) {
  const { messages, busy, model, reasoningEffort, serviceTier, context, compacting, compactError } =
    useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [draft, setDraft] = useState('')
  const composer = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  // Follow new content while the user is at the bottom; leave the position alone once they scroll up.
  const pinned = useRef(true)

  useLayoutEffect(() => {
    const element = log.current
    if (element && pinned.current) element.scrollTop = element.scrollHeight
  }, [messages])

  useLayoutEffect(() => {
    const element = composer.current
    // Browsers without `field-sizing: content` grow the composer here instead.
    if (!element || CSS.supports('field-sizing', 'content')) return
    element.style.height = 'auto'
    element.style.height = `${element.scrollHeight}px`
  }, [draft])

  function submit(text = draft) {
    if (busy || !text.trim()) return
    setDraft('')
    void store.send(text)
    composer.current?.focus()
  }

  function onLogScroll() {
    const element = log.current
    if (element) pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
  }

  return (
    <div className="assistant-chat">
      {messages.length > 0 ? (
        <div className="assistant-toolbar">
          <button
            type="button"
            className="assistant-icon-button"
            onClick={() => store.clear()}
            title="Clear conversation"
            aria-label="Clear conversation"
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div ref={log} className="assistant-log" role="log" aria-live="polite" onScroll={onLogScroll}>
        {messages.length === 0 ? (
          <EmptyState onPick={submit} />
        ) : (
          messages.map(message =>
            message.role === 'user' ? (
              <div key={message.id} className="assistant-message" data-role="user">
                <p className="assistant-text">{message.text}</p>
              </div>
            ) : (
              <Reply key={message.id} message={message} onAnswer={store.answer} />
            ),
          )
        )}
      </div>

      <form
        className="assistant-composer"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <textarea
          ref={composer}
          data-assistant-composer=""
          rows={1}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Describe the terrain you are looking for…"
          aria-label="Message the assistant"
        />
        <div className="assistant-composer-bar">
          <ModelPicker
            model={model}
            reasoningEffort={reasoningEffort}
            serviceTier={serviceTier}
            busy={busy}
            onModel={store.setModel}
            onReasoningEffort={store.setReasoningEffort}
            onServiceTier={store.setServiceTier}
          />
          <ComposerActions
            context={context}
            busy={busy}
            compacting={Boolean(compacting)}
            compactError={compactError}
            canSend={Boolean(draft.trim())}
            onCompact={() => void store.compact()}
            onStop={() => store.stop()}
          />
        </div>
      </form>
    </div>
  )
}
