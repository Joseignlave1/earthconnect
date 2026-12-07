import { useEffect, useState } from 'react'
import type { PlanetaryShaderSample } from '../earth-score/planetShaderSchema.ts'
import { comparisonReference, comparisonRows, comparisonScale, type ComparisonEngine } from './comparisonCharts.ts'
import type { CellReading, Coordinates as Point } from './pointInspection.ts'
import { pointKey } from './planetaryPointCache.ts'

type Row = ReturnType<typeof comparisonRows>[number]

const bodyName = { moon: 'Moon', mars: 'Mars' }
const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 })
const coordinates = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 9, useGrouping: false })

function referenceName({ body, latitude, longitude }: PlanetaryShaderSample) {
  return `${bodyName[body]} · ${coordinates.format(latitude)}°, ${coordinates.format(longitude)}°`
}

function Bar({ zero, end }: { zero: number; end: number }) {
  return (
    <span className="sky-comparison-track" aria-hidden="true">
      <i style={{ left: `${Math.min(zero, end)}%`, width: `${Math.abs(zero - end)}%` }} />
      <b style={{ left: `${zero}%` }} />
    </span>
  )
}

function ComparisonChart({ row, body }: { row: Row; body: PlanetaryShaderSample['body'] }) {
  const scale = row.earth === null || row.planet === null ? null : comparisonScale(row.earth, row.planet)
  const values = [
    { name: 'Earth', value: row.earth, end: scale?.earth, color: 'earth' },
    { name: bodyName[body], value: row.planet, end: scale?.planet, color: body },
  ]
  return (
    <li className="sky-comparison-chart">
      <strong>{row.label}</strong>
      {values.map(({ name, value, end, color }) => (
        <div className="sky-comparison-bar" data-body={color} key={name}>
          <span>{name}</span>
          {scale && end !== undefined && <Bar zero={scale.zero} end={end} />}
          <span className="sky-comparison-value">
            {value === null ? 'Unavailable' : `${number.format(value)}\u00a0${row.unit}`}
          </span>
        </div>
      ))}
      {scale && (
        <div className="sky-comparison-bar" aria-hidden="true">
          <div className="sky-comparison-axis">
            <span>{number.format(scale.min)}</span>
            {scale.max !== scale.min && <span>{number.format(scale.max)}</span>}
          </div>
        </div>
      )}
    </li>
  )
}

function ComparisonReading({
  point: { latitude, longitude },
  reference,
  readCellAt,
  formatPoint,
}: {
  point: Point
  reference: PlanetaryShaderSample
  readCellAt: ComparisonEngine['readCellAt']
  formatPoint: (point: Point) => string
}) {
  const [reading, setReading] = useState<CellReading | null>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void readCellAt(latitude, longitude, signal).then(
      result => {
        if (!signal.aborted) setReading(result)
      },
      () => {
        if (!signal.aborted) setFailed(true)
      },
    )
    return () => controller.abort()
  }, [latitude, longitude, readCellAt])

  if (failed) return <p role="status">Earth measurements could not be read. Reopen Compare to retry.</p>
  if (reading === undefined) return <p role="status">Reading Earth measurements…</p>
  if (!reading?.center) return <p role="status">The selected location is outside the Earth measurement grid.</p>

  const rows = comparisonRows(reading.values, reference).filter(row => row.earth !== null || row.planet !== null)
  return (
    <>
      <p>Earth cell · {formatPoint(reading.center)}</p>
      {rows.length ? (
        <ul className="sky-comparison-charts" aria-label="Terrain measurements, scaled per variable">
          {rows.map(row => (
            <ComparisonChart key={row.label} row={row} body={reference.body} />
          ))}
        </ul>
      ) : (
        <p role="status">Comparable terrain measurements are unavailable at these locations.</p>
      )}
    </>
  )
}

export function EarthComparisonPanel({
  id,
  open,
  engine,
  formatPoint,
}: {
  id: string
  open: boolean
  engine: ComparisonEngine
  formatPoint: (point: Point) => string
}) {
  const [referenceKey, setReferenceKey] = useState('')
  const { inspection, planetarySamples, readCellAt } = engine
  const selection = comparisonReference(engine, referenceKey)
  return (
    <section id={id} className="sky-comparison" aria-label="Earth and planetary comparison" hidden={!open}>
      {open &&
        ('message' in selection ? (
          <p role="status">{selection.message}</p>
        ) : (
          <>
            {planetarySamples && planetarySamples.length > 1 ? (
              <label className="sky-comparison-reference">
                Reference
                <select value={pointKey(selection.reference)} onChange={event => setReferenceKey(event.target.value)}>
                  {planetarySamples.map(sample => (
                    <option key={pointKey(sample)} value={pointKey(sample)}>
                      {referenceName(sample)}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p>Reference · {referenceName(selection.reference)}</p>
            )}
            {selection.reference.partial && (
              <p className="sky-preview-warning">Planetary terrain coverage is partial.</p>
            )}
            <p className="sky-preview-warning">
              Earth aggregates terrain to 4 km cells. Moon and Mars use 1 km DEM samples. Slope methods also differ.
            </p>
            {inspection ? (
              <ComparisonReading
                key={`${inspection.latitude}/${inspection.longitude}`}
                point={inspection}
                reference={selection.reference}
                readCellAt={readCellAt}
                formatPoint={formatPoint}
              />
            ) : (
              <p role="status">Select an Earth location on this preview to compare it.</p>
            )}
          </>
        ))}
    </section>
  )
}
