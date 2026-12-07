import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react'
import {
  geographicFields,
  parseGeographicRegion,
  sameGeographicRegion,
  type GeographicDraft,
  type GeographicRegion,
} from './geographicRegion.ts'

const emptyDraft: GeographicDraft = { south: '', north: '', west: '', east: '' }

type RegionControlProps = {
  region: GeographicRegion | null
  shownRegion: GeographicRegion | null
  busy: boolean
  visible: boolean
  onChange: (region: GeographicRegion | null) => void
}

export function GeographicRegionControl(props: RegionControlProps) {
  return props.visible ? <VisibleRegionControl {...props} /> : null
}

function VisibleRegionControl({ region, shownRegion, busy, onChange }: RegionControlProps) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const matches = sameGeographicRegion(region, shownRegion)
  const scope = shownRegion ? 'Restricted' : 'Global'
  const bounds = shownRegion
    ? geographicFields.map(({ name, label }) => `${label} ${shownRegion[name]}°`).join(', ')
    : undefined

  useEffect(() => {
    const root = container.current
    if (!open || !root) return
    const dismiss = (event: PointerEvent) => {
      if (!event.composedPath().includes(root)) setOpen(false)
    }
    root.ownerDocument.addEventListener('pointerdown', dismiss, true)
    return () => root.ownerDocument.removeEventListener('pointerdown', dismiss, true)
  }, [open])

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <div
      className="sky-region"
      ref={container}
      onKeyDown={event => {
        if (open && event.key === 'Escape') {
          event.stopPropagation()
          close()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-form`}
        title={bounds}
        onClick={() => setOpen(!open)}
      >
        Search region · {scope}
      </button>
      {open && (
        <RegionForm
          region={region}
          id={id}
          onChange={value => {
            onChange(value)
            close()
          }}
        />
      )}
      {!matches && (
        <span className="sky-region-status" role="status">
          {busy ? 'Updating search region…' : 'Showing previous region'}
        </span>
      )}
    </div>
  )
}

function RegionForm({ region, id, onChange }: Pick<RegionControlProps, 'region' | 'onChange'> & { id: string }) {
  const [draft, setDraft] = useState<GeographicDraft>(() =>
    region
      ? {
          south: String(region.south),
          north: String(region.north),
          west: String(region.west),
          east: String(region.east),
        }
      : emptyDraft,
  )
  const [validation, setValidation] = useState<{ error: string; field: keyof GeographicDraft }>()
  const firstInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    firstInput.current?.focus()
  }, [])

  function apply(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = parseGeographicRegion(draft)
    if (parsed.error) {
      setValidation(parsed)
      const input = event.currentTarget.elements.namedItem(parsed.field)
      if (input instanceof HTMLInputElement) input.focus()
      return
    }
    onChange(parsed.region)
  }

  return (
    <form id={`${id}-form`} className="sky-region-form sky-glass" onSubmit={apply}>
      <fieldset aria-describedby={`${id}-hint`}>
        <legend>Bounds in degrees</legend>
        <div className="sky-region-fields">
          {geographicFields.map(({ name, label }, index) => (
            <label key={name}>
              {label}
              <input
                ref={index === 0 ? firstInput : undefined}
                name={name}
                type="text"
                inputMode="decimal"
                value={draft[name]}
                aria-invalid={validation?.field === name || undefined}
                aria-describedby={validation?.field === name ? `${id}-error` : undefined}
                onChange={event => {
                  setDraft({ ...draft, [name]: event.target.value })
                  setValidation(undefined)
                }}
              />
            </label>
          ))}
        </div>
      </fieldset>
      <p id={`${id}-hint`}>West greater than East crosses the antimeridian.</p>
      {validation && (
        <p id={`${id}-error`} className="sky-region-error" role="alert">
          {validation.error}
        </p>
      )}
      <div className="sky-region-actions">
        <button type="submit">Apply</button>
        <button type="button" onClick={() => onChange(null)} disabled={!region}>
          Clear
        </button>
      </div>
    </form>
  )
}
