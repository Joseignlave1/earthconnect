import { SCORE_SHADER_FIELDS } from '../earth-score/custom-shader.ts'
import type { EarthCellValues } from '../earth-score/read-cells.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../earth-score/planetShaderSchema.ts'
import type { SampleMeasurement } from '../earthIndexApi.ts'
import { STATUS_AVAILABLE, STATUS_OUTSIDE_COVERAGE } from './ecp1Reader.ts'
import type { CachedPlanetarySample, PlanetaryCoordinates } from './planetaryPointCache.ts'

export type Coordinates = Pick<PlanetaryCoordinates, 'latitude' | 'longitude'>
export type CellReading = { center: Coordinates | null; values: EarthCellValues }
export type InspectionPoint = PlanetaryCoordinates | ({ body: 'earth' } & Coordinates)
export type InspectionReaders = {
  readCellAt: (latitude: number, longitude: number, signal: AbortSignal) => Promise<CellReading | null>
  readPoint: (
    point: PlanetaryCoordinates,
    signal: AbortSignal,
  ) => Promise<Pick<CachedPlanetarySample, 'partial' | 'measurements'>>
}

type Measurement = {
  id: string
  label: string
  description?: string
  unit: string
  value: number | null
  outsideCoverage?: boolean
  sourceId?: string
  qualityFlags?: readonly string[]
}

type MeasurementGroup = { label: string; measurements: Measurement[] }

export type PointInspection =
  | { kind: 'earth'; center: Coordinates; groups: MeasurementGroup[] }
  | { kind: 'planetary'; partial: boolean; groups: MeasurementGroup[] }
  | { kind: 'no-cell' }

function earthGroups({ values }: CellReading): MeasurementGroup[] {
  const measurements: MeasurementGroup = { label: 'Measurements', measurements: [] }
  const coverage: MeasurementGroup = { label: 'Coverage', measurements: [] }
  for (const { name, description, unit, kind } of SCORE_SHADER_FIELDS) {
    const group = kind === 'coverage' ? coverage : measurements
    group.measurements.push({ id: name, label: description, unit, value: values[name] })
  }
  return [measurements, coverage]
}

function sentenceCase(id: string) {
  const words = id.replaceAll('_', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function planetaryMeasurement({ variableId, unit, decoded, status, sourceId, qualityFlags }: SampleMeasurement) {
  return {
    id: variableId,
    label: sentenceCase(variableId.replace(/^(moon|mars)\./, '')),
    unit,
    value: status === STATUS_AVAILABLE && typeof decoded === 'number' && Number.isFinite(decoded) ? decoded : null,
    outsideCoverage: status === STATUS_OUTSIDE_COVERAGE,
    sourceId,
    qualityFlags,
  }
}

function planetaryGroups(
  body: PlanetaryCoordinates['body'],
  measurements: readonly SampleMeasurement[],
): MeasurementGroup[] {
  const schema = PLANET_SHADER_FIELD_GROUPS[body]
  const known = new Map(
    schema.flatMap(({ group, fields }) => fields.map(field => [`${body}.${field.id}`, { group, field }])),
  )
  const groups = new Map<string, MeasurementGroup>(
    schema.map(({ group }) => [group, { label: sentenceCase(group), measurements: [] }]),
  )
  const other: MeasurementGroup = { label: 'Other measurements', measurements: [] }

  for (const sample of measurements) {
    const descriptor = known.get(sample.variableId)
    const group: MeasurementGroup = (descriptor && groups.get(descriptor.group)) ?? other
    group.measurements.push({ ...planetaryMeasurement(sample), description: descriptor?.field.description })
  }
  return [...groups.values(), other].filter(group => group.measurements.length > 0)
}

export async function readPointInspection(
  point: InspectionPoint,
  { readCellAt, readPoint }: InspectionReaders,
  signal: AbortSignal,
): Promise<PointInspection> {
  signal.throwIfAborted()
  if (point.body === 'earth') {
    const cell = await readCellAt(point.latitude, point.longitude, signal)
    signal.throwIfAborted()
    if (!cell?.center) return { kind: 'no-cell' }
    return { kind: 'earth', center: cell.center, groups: earthGroups(cell) }
  }
  const sample = await readPoint(point, signal)
  signal.throwIfAborted()
  return { kind: 'planetary', partial: sample.partial, groups: planetaryGroups(point.body, sample.measurements) }
}
