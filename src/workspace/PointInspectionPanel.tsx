import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  readPointInspection,
  type InspectionPoint,
  type InspectionReaders,
  type PointInspection,
} from './pointInspection.ts'
import {
  formatInspectionMeasurement,
  formatInspectionNumber,
  inspectionCategories,
} from './pointInspectionPresentation.ts'

const bodyName = { earth: 'Earth', moon: 'Moon', mars: 'Mars' }

type PanelProps = {
  id: string
  open: boolean
  point: InspectionPoint
  visualElevation: number | null
  score: number | null
  shaderActive: boolean
  readers: InspectionReaders
  formatPoint: (point: Pick<InspectionPoint, 'latitude' | 'longitude'>) => string
  onClose: () => void
}

type ReadingState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; result: PointInspection }

type Measurement = Exclude<PointInspection, { kind: 'no-cell' }>['groups'][number]['measurements'][number]

function MeasurementMetadata({ sourceId, qualityFlags }: Pick<Measurement, 'sourceId' | 'qualityFlags'>) {
  const flags = qualityFlags?.length ? qualityFlags : undefined
  if (!sourceId && !flags) return null
  return (
    <dd className="sky-inspection-metadata">
      <details>
        <summary>{sourceId && flags ? 'Source & quality flags' : sourceId ? 'Source' : 'Quality flags'}</summary>
        {sourceId && <p>Source: {sourceId}</p>}
        {flags && <p>Quality flags: {flags.join(', ')}</p>}
      </details>
    </dd>
  )
}

function MeasurementValue({ id, unit, value, outsideCoverage }: Measurement) {
  if (value === null) {
    return <dd className="sky-inspection-unavailable">{outsideCoverage ? 'Outside coverage' : 'No data'}</dd>
  }
  const formatted = formatInspectionMeasurement({ id, unit, value })
  return (
    <dd>
      {formatted.number}
      {formatted.unit && (
        <span className="sky-inspection-unit">
          {formatted.unit === '°' || formatted.unit === '%' ? '' : ' '}
          {formatted.unit}
        </span>
      )}
    </dd>
  )
}

function CoordinateReading({ label, value }: { label: string; value: string }) {
  return (
    <p className="sky-inspection-coordinates">
      <span>{label}</span>
      <strong>{value}</strong>
    </p>
  )
}

function InspectionResults({
  result,
  formatPoint,
}: {
  result: PointInspection
  formatPoint: PanelProps['formatPoint']
}) {
  if (result.kind === 'no-cell') return <p role="status">No Earth cell covers this point.</p>
  return (
    <>
      {result.kind === 'earth' && <CoordinateReading label="Cell center" value={formatPoint(result.center)} />}
      {result.kind === 'planetary' && result.partial && (
        <p className="sky-preview-warning" role="status">
          This sample has partial coverage.
        </p>
      )}
      {result.groups.length === 0 && <p role="status">No measurements were returned for this point.</p>}
      {inspectionCategories(result).map((group, index) => (
        <details className="sky-inspection-group" key={group.label} open={index === 0}>
          <summary>{group.label}</summary>
          <dl>
            {group.measurements.map((measurement, index) => (
              <div key={`${measurement.id}/${measurement.sourceId ?? ''}/${index}`}>
                <dt title={[measurement.id, measurement.description].filter(Boolean).join(' · ')}>
                  {measurement.label}
                </dt>
                <MeasurementValue {...measurement} />
                <MeasurementMetadata sourceId={measurement.sourceId} qualityFlags={measurement.qualityFlags} />
              </div>
            ))}
          </dl>
        </details>
      ))}
    </>
  )
}

function InspectionReading({
  point: { body, latitude, longitude },
  readers: { readCellAt, readPoint },
  formatPoint,
}: Pick<PanelProps, 'point' | 'readers' | 'formatPoint'>) {
  const [reading, setReading] = useState<ReadingState>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void readPointInspection({ body, latitude, longitude }, { readCellAt, readPoint }, controller.signal).then(
      result => {
        if (!controller.signal.aborted) setReading({ kind: 'ready', result })
      },
      error => {
        if (controller.signal.aborted) return
        const message = error instanceof Error && error.message ? error.message : 'Could not load measurements.'
        setReading({ kind: 'error', message })
      },
    )
    return () => controller.abort()
  }, [body, latitude, longitude, readCellAt, readPoint, attempt])

  if (reading.kind === 'loading') return <p role="status">Loading measurements…</p>
  if (reading.kind === 'error') {
    return (
      <div className="sky-inspection-error">
        <p role="alert">{reading.message}</p>
        <button
          type="button"
          onClick={event => {
            event.currentTarget.closest('section')?.focus()
            setReading({ kind: 'loading' })
            setAttempt(previous => previous + 1)
          }}
        >
          Retry
        </button>
      </div>
    )
  }
  return <InspectionResults result={reading.result} formatPoint={formatPoint} />
}

export function PointInspectionPanel({
  id,
  open,
  point,
  visualElevation,
  score,
  shaderActive,
  readers,
  formatPoint,
  onClose,
}: PanelProps) {
  const panelRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const panel = panelRef.current
    if (!open || !panel) return
    const preview = panel.closest('.sky-map') ?? panel
    function dismiss(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || !event.composedPath().includes(preview)) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    panel.ownerDocument.addEventListener('keydown', dismiss)
    return () => panel.ownerDocument.removeEventListener('keydown', dismiss)
  }, [open, onClose])

  return (
    <section
      ref={panelRef}
      className="sky-point-inspection sky-glass"
      id={id}
      aria-labelledby={`${id}-title`}
      hidden={!open}
      tabIndex={0}
    >
      {open && (
        <>
          <header>
            <h2 id={`${id}-title`}>{bodyName[point.body]} point inspection</h2>
            <button type="button" onClick={onClose}>
              Close
            </button>
          </header>
          <CoordinateReading label="Selected point" value={formatPoint(point)} />
          {point.body === 'earth' && (
            <div className="sky-inspection-overview">
              <p>
                <span>Visual terrain elevation</span>
                <strong>
                  {visualElevation === null ? 'Unavailable' : `${formatInspectionNumber(visualElevation)} m`}
                </strong>
              </p>
              {score !== null && (
                <p className="sky-inspection-score">
                  <span>{shaderActive ? 'Shader score' : 'Similarity'}</span>
                  <strong>{formatInspectionNumber(score * 100)}%</strong>
                </p>
              )}
            </div>
          )}
          <InspectionReading
            key={`${point.body}/${point.latitude}/${point.longitude}`}
            point={point}
            readers={readers}
            formatPoint={formatPoint}
          />
        </>
      )}
    </section>
  )
}

export function InspectPointButton({
  panelId,
  open,
  buttonRef,
  onToggle,
}: {
  panelId: string
  open: boolean
  buttonRef: RefObject<HTMLButtonElement | null>
  onToggle: () => void
}) {
  const focusOnOpen = useRef(false)
  useEffect(() => {
    if (open && focusOnOpen.current) {
      focusOnOpen.current = false
      buttonRef.current?.ownerDocument.getElementById(panelId)?.focus()
    }
  }, [open, panelId, buttonRef])
  return (
    <button
      type="button"
      ref={buttonRef}
      aria-expanded={open}
      aria-controls={panelId}
      onClick={() => {
        focusOnOpen.current = !open
        onToggle()
      }}
    >
      Inspect point
    </button>
  )
}
