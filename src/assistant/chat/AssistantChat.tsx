import { ArrowUp, Check, FilePen, Hand, LoaderCircle, Sparkles, Square, Trash2, Wrench, X } from 'lucide-react'
import { type KeyboardEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  type Approval,
  type AssistantMessage,
  assistantChat,
  type ChatStore,
  type EditConfirmation,
  type ToolPart,
} from './chatStore.ts'
import { Markdown } from './Markdown.tsx'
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
  const { fileName, edits } = confirmation
  return (
    <div className="assistant-confirm" role="group" aria-label={`Approve the edit to ${fileName}`}>
      <p className="assistant-confirm-title">
        <FilePen size={13} aria-hidden="true" />
        <span>
          Edit <code>{fileName}</code>? {edits.length === 1 ? '1 change' : `${edits.length} changes`}
        </span>
      </p>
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
      <p className="assistant-confirm-note">Applying it restarts this file's undo history.</p>
      <div className="assistant-confirm-actions">
        <button type="button" className="assistant-button" data-primary="" onClick={() => onAnswer(callId, 'apply')}>
          Apply
        </button>
        <button
          type="button"
          className="assistant-button"
          title={`Apply, and let the assistant keep fixing ${fileName} without asking again in this reply`}
          onClick={() => onAnswer(callId, 'allow')}
        >
          Apply and allow fixes
        </button>
        <button type="button" className="assistant-button" onClick={() => onAnswer(callId, 'skip')}>
          Skip
        </button>
      </div>
    </div>
  )
}

function ToolRow({ part, onAnswer }: { part: ToolPart; onAnswer: Answer }) {
  const Icon = STATUS_ICONS[part.status]
  return (
    <>
      <div className="assistant-tool" data-status={part.status}>
        <Wrench className="assistant-tool-kind" size={12} aria-hidden="true" />
        <code>{part.name}</code>
        {part.detail ? <span className="assistant-tool-detail">{part.detail}</span> : null}
        <Icon className="assistant-tool-status" size={13} aria-label={STATUS_LABELS[part.status]} />
      </div>
      {part.status === 'awaiting' && part.confirmation ? (
        <EditCard callId={part.callId} confirmation={part.confirmation} onAnswer={onAnswer} />
      ) : null}
    </>
  )
}

function Reply({ message, onAnswer }: { message: AssistantMessage; onAnswer: Answer }) {
  const waiting = message.status === 'streaming' && message.parts.length === 0
  return (
    <div className="assistant-message" data-role="assistant" data-status={message.status}>
      {message.parts.map((part, index) =>
        part.kind === 'text' ? (
          <Markdown key={index} className="assistant-text assistant-markdown" text={part.text} />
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

export function AssistantChat({ store = assistantChat }: { store?: ChatStore }) {
  const { messages, busy } = useSyncExternalStore(store.subscribe, store.getSnapshot)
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
        {busy ? (
          <button
            type="button"
            className="assistant-send"
            onClick={() => store.stop()}
            title="Stop"
            aria-label="Stop the reply"
          >
            <Square size={13} aria-hidden="true" />
          </button>
        ) : (
          <button type="submit" className="assistant-send" disabled={!draft.trim()} title="Send" aria-label="Send">
            <ArrowUp size={15} aria-hidden="true" />
          </button>
        )}
      </form>
    </div>
  )
}
