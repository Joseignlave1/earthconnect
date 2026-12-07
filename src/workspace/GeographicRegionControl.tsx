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

export function GeographicRegionControl({ region, shownRegion, busy, visible, onChange }: RegionControlProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(emptyDraft)
  const [validation, setValidation] = useState<{ error: string; field: keyof GeographicDraft }>()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const firstInput = useRef<HTMLInputElement>(null)
  const matches = sameGeographicRegion(region, shownRegion)
  const scope = shownRegion ? 'Restricted' : 'Global'
  const bounds = shownRegion
    ? geographicFields.map(({ name, label }) => `${label} ${shownRegion[name]}°`).join(', ')
    : undefined

  useEffect(() => {
    if (open && visible) firstInput.current?.focus()
  }, [open, visible])

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }

  function apply(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = parseGeographicRegion(draft)
    if (parsed.error) {
      setValidation(parsed)
      const input = event.currentTarget.elements.namedItem(parsed.field)
      if (input instanceof HTMLInputElement) input.focus()
      return
    }
    setValidation(undefined)
    onChange(parsed.region)
    close()
  }

  function clear() {
    setDraft(emptyDraft)
    setValidation(undefined)
    onChange(null)
    close()
  }

  return (
    <div className="sky-region" hidden={!visible}>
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
      <form
        id={`${id}-form`}
        className="sky-region-form sky-glass"
        hidden={!open}
        onSubmit={apply}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            close()
          }
        }}
      >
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
          <button type="button" onClick={clear} disabled={!region}>
            Clear
          </button>
        </div>
      </form>
      {!matches && (
        <span className="sky-region-status" role="status">
          {busy ? 'Updating search region…' : 'Showing previous region'}
        </span>
      )}
    </div>
  )
}
