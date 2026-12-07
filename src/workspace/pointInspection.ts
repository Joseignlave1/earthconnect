import { SCORE_SHADER_FIELDS } from '../earth-score/index.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../earth-score/planetShaderSchema.ts'
import type { SampleMeasurement } from '../earthIndexApi.ts'
import { STATUS_AVAILABLE, STATUS_OUTSIDE_COVERAGE } from './ecp1Reader.ts'
import type { CellReading, Commands, Reference } from './earthWorkspaceSession.ts'

type Coordinates = { latitude: number; longitude: number }
export type InspectionPoint = Reference | ({ body: 'earth' } & Coordinates)
export type InspectionReaders = Pick<Commands, 'readCellAt' | 'readPoint'>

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
  | { kind: 'earth'; center: Coordinates | null; groups: MeasurementGroup[] }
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

function planetaryGroups(body: Reference['body'], measurements: readonly SampleMeasurement[]): MeasurementGroup[] {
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
    return cell ? { kind: 'earth', center: cell.center, groups: earthGroups(cell) } : { kind: 'no-cell' }
  }
  const sample = await readPoint(point, signal)
  signal.throwIfAborted()
  return { kind: 'planetary', partial: sample.partial, groups: planetaryGroups(point.body, sample.measurements) }
}
