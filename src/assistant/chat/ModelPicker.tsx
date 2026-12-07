import { Check, ChevronDown, Sparkles, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  type AssistantModel,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
  type ReasoningEffort,
  type ServiceTier,
} from './modelClient.ts'

type ModelOption = {
  value: AssistantModel
  label: string
  shortLabel: string
}

type ReasoningOption = {
  value: ReasoningEffort
  label: string
  shortLabel: string
}

const MODEL_OPTIONS: readonly ModelOption[] = [
  { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', shortLabel: '6.2 Sol' },
  { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', shortLabel: '6.1 Terra' },
  { value: 'gpt-6-luna', label: 'GPT-6 Luna', shortLabel: '6 Luna' },
]

const REASONING_OPTIONS: readonly ReasoningOption[] = [
  { value: 'low', label: 'Low', shortLabel: 'Low' },
  { value: 'medium', label: 'Medium', shortLabel: 'Medium' },
  { value: 'high', label: 'High', shortLabel: 'High' },
  { value: 'xhigh', label: 'Extra High', shortLabel: 'XHigh' },
  { value: 'max', label: 'Max', shortLabel: 'Max' },
]

type ModelPickerProps = {
  model: AssistantModel
  reasoningEffort: ReasoningEffort
  serviceTier: ServiceTier
  busy: boolean
  onModel: (model: AssistantModel) => void
  onReasoningEffort: (effort: ReasoningEffort) => void
  onServiceTier: (tier: ServiceTier) => void
}

function ModelList({ selected, onSelect }: { selected: AssistantModel; onSelect: (model: AssistantModel) => void }) {
  return (
    <div className="assistant-model-column" role="radiogroup" aria-label="Model">
      <div className="assistant-model-header">
        <span>Model</span>
      </div>
      <div className="assistant-model-list">
        {MODEL_OPTIONS.map(option => {
          const active = option.value === selected
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              className="assistant-model-option"
              data-active={active ? '' : undefined}
              onClick={() => onSelect(option.value)}
            >
              <span className="assistant-model-option-label">{option.label}</span>
              {active ? (
                <Check className="assistant-model-check" size={13} aria-hidden="true" />
              ) : option.value === DEFAULT_MODEL ? (
                <span className="assistant-model-tag">Default</span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function ReasoningList({
  modelShortLabel,
  selected,
  onSelect,
}: {
  modelShortLabel: string
  selected: ReasoningEffort
  onSelect: (effort: ReasoningEffort) => void
}) {
  return (
    <div className="assistant-model-column" role="radiogroup" aria-label="Reasoning effort">
      <div className="assistant-model-header">
        <span>Reasoning</span>
        <span className="assistant-model-header-meta">{modelShortLabel}</span>
      </div>
      <div className="assistant-model-list">
        {REASONING_OPTIONS.map(option => {
          const active = option.value === selected
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={active}
              className="assistant-model-option"
              data-active={active ? '' : undefined}
              onClick={() => onSelect(option.value)}
            >
              <span className="assistant-model-option-label">{option.label}</span>
              {active ? (
                <Check className="assistant-model-check" size={13} aria-hidden="true" />
              ) : option.value === DEFAULT_REASONING_EFFORT ? (
                <span className="assistant-model-tag">Default</span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function SpeedToggle({ selected, onSelect }: { selected: ServiceTier; onSelect: (tier: ServiceTier) => void }) {
  return (
    <div className="assistant-speed-toggle" role="radiogroup" aria-label="Response speed">
      <button
        type="button"
        role="radio"
        aria-checked={selected === 'default'}
        className="assistant-speed-option"
        data-active={selected === 'default' ? '' : undefined}
        onClick={() => onSelect('default')}
      >
        Standard
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={selected === 'fast'}
        className="assistant-speed-option"
        data-active={selected === 'fast' ? '' : undefined}
        data-fast=""
        onClick={() => onSelect('fast')}
      >
        <Zap size={11} aria-hidden="true" />
        <span>Fast</span>
      </button>
    </div>
  )
}

export function ModelPicker({
  model,
  reasoningEffort,
  serviceTier,
  busy,
  onModel,
  onReasoningEffort,
  onServiceTier,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const isOpen = open && !busy

  const activeModel = MODEL_OPTIONS.find(option => option.value === model) ?? MODEL_OPTIONS[0]
  const activeReasoning = REASONING_OPTIONS.find(option => option.value === reasoningEffort) ?? REASONING_OPTIONS[2]
  const triggerLabel = `Model settings: ${activeModel.label}, ${activeReasoning.label} reasoning, ${
    serviceTier === 'fast' ? 'Fast' : 'Standard'
  } speed`

  useEffect(() => {
    if (!isOpen) return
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
  }, [isOpen])

  return (
    <div ref={root} className="assistant-model-picker" data-open={isOpen ? '' : undefined}>
      <button
        type="button"
        className="assistant-model-trigger"
        disabled={busy}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={triggerLabel}
        onClick={() => setOpen(value => !value)}
      >
        <Sparkles className="assistant-model-icon" size={12} aria-hidden="true" />
        <span className="assistant-model-trigger-name">{activeModel.shortLabel}</span>
        <span className="assistant-model-trigger-effort">{activeReasoning.shortLabel}</span>
        {serviceTier === 'fast' ? <Zap className="assistant-model-trigger-fast" size={11} aria-hidden="true" /> : null}
        <ChevronDown className="assistant-model-chevron" size={12} aria-hidden="true" />
      </button>

      {isOpen ? (
        <div className="assistant-model-popover" role="dialog" aria-label="Model and reasoning settings">
          <div className="assistant-model-columns">
            <ModelList selected={model} onSelect={onModel} />
            <ReasoningList
              modelShortLabel={activeModel.shortLabel}
              selected={reasoningEffort}
              onSelect={onReasoningEffort}
            />
          </div>
          <div className="assistant-model-footer">
            <SpeedToggle selected={serviceTier} onSelect={onServiceTier} />
          </div>
        </div>
      ) : null}
    </div>
  )
}
