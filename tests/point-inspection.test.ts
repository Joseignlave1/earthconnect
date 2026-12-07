import { strict as assert } from 'node:assert'
import test from 'node:test'
import { SCORE_SHADER_FIELDS, type EarthCellValues } from '../src/earth-score/index.ts'
import {
  bufferByteSource,
  ECP1_MAGIC,
  ECP1_VERSION,
  Ecp1PackReader,
  STATUS_AVAILABLE,
  STATUS_NO_DATA,
  STATUS_OUTSIDE_COVERAGE,
  type Ecp1LayerMeta,
} from '../src/workspace/ecp1Reader.ts'
import { readPointInspection, type CellReading, type InspectionReaders } from '../src/workspace/pointInspection.ts'
import {
  formatInspectionMeasurement,
  formatInspectionNumber,
  inspectionCategories,
} from '../src/workspace/pointInspectionPresentation.ts'

const earth = { body: 'earth', latitude: -12.345, longitude: 24.567 } as const
const moon = { body: 'moon', latitude: -90, longitude: 0 } as const
const mars = { ...moon, body: 'mars' } as const
const cell: CellReading = {
  center: { latitude: -12.35, longitude: 24.55 },
  values: {
    ...(Object.fromEntries(SCORE_SHADER_FIELDS.map(({ name }) => [name, null])) as EarthCellValues),
    elevation_median_m: -48,
    surface_day_c: -23.5,
    terrain_valid_fraction: 0,
  },
}
const unusedRead = async () => {
  assert.fail('Unexpected inspection reader')
}

test('Earth inspection keeps all descriptor fields, native units and the cell center', async () => {
  const controller = new AbortController()
  const result = await readPointInspection(
    earth,
    {
      readCellAt: async (latitude, longitude, signal) => {
        assert.equal(latitude, earth.latitude)
        assert.equal(longitude, earth.longitude)
        assert.equal(signal, controller.signal)
        return cell
      },
      readPoint: unusedRead,
    },
    controller.signal,
  )
  assert.equal(result.kind, 'earth')
  assert.deepEqual(result.center, cell.center)
  assert.deepEqual(
    result.groups.map(group => group.measurements.length),
    [19, 6],
  )
  const rows = result.groups.flatMap(group => group.measurements)
  for (const { name, unit } of SCORE_SHADER_FIELDS) {
    const row = rows.find(row => row.id === name)
    assert.ok(row, name)
    assert.equal(row.unit, unit)
    assert.equal(row.value, cell.values[name])
  }
})

test('an unmapped Earth point differs from a mapped cell with missing measurements', async () => {
  const signal = new AbortController().signal
  const readers = { readCellAt: async () => null, readPoint: unusedRead }
  assert.deepEqual(await readPointInspection(earth, readers, signal), { kind: 'no-cell' })
  const result = await readPointInspection(
    earth,
    {
      ...readers,
      readCellAt: async () => ({
        center: cell.center,
        values: Object.fromEntries(SCORE_SHADER_FIELDS.map(({ name }) => [name, null])) as EarthCellValues,
      }),
    },
    signal,
  )
  assert.equal(result.kind, 'earth')
  assert.ok(result.groups.every(group => group.measurements.every(row => row.value === null)))
})

test('an Earth pixel outside the measurement footprint has no cell center', async () => {
  const result = await readPointInspection(
    { body: 'earth', latitude: -89.977, longitude: 180 },
    { readCellAt: async () => ({ ...cell, center: null }), readPoint: unusedRead },
    new AbortController().signal,
  )
  assert.deepEqual(result, { kind: 'no-cell' })
})

test('every Earth measurement appears once in the ordered inspection categories', async () => {
  const result = await readPointInspection(
    earth,
    { readCellAt: async () => cell, readPoint: unusedRead },
    new AbortController().signal,
  )
  assert.equal(result.kind, 'earth')
  const categories = inspectionCategories(result)
  assert.deepEqual(
    categories.map(({ label, measurements }) => [label, measurements.length]),
    [
      ['Terrain', 6],
      ['Climate', 3],
      ['Surface temperature', 6],
      ['Surface & geology', 4],
      ['Data quality', 6],
    ],
  )
  assert.deepEqual(
    categories.flatMap(({ measurements }) => measurements.map(({ id }) => id)).sort(),
    SCORE_SHADER_FIELDS.map(({ name }) => name).sort(),
  )
})

test('inspection displays known fractions and angles with their appropriate symbols', () => {
  for (const [id, unit, expectedUnit] of [
    ['terrain_valid_fraction', '0–1', '%'],
    ['moon.solar_illumination', 'fraction', '%'],
    ['mars.albedo', '1', '%'],
    ['mars.tes_olivine', 'areal_fraction', '%'],
    ['mars.surface_dust_index', '1', '1'],
    ['moon.optical_maturity', '1', '1'],
    ['moon.radar_cpr', 'ratio', 'ratio'],
    ['mars.extra_layer', '1', '1'],
    ['moon.slope_1km', 'degree', '°'],
  ]) {
    assert.deepEqual(formatInspectionMeasurement({ id, unit, value: 0.256789 }), {
      number: expectedUnit === '%' ? '25.68' : '0.26',
      unit: expectedUnit,
    })
  }
  assert.deepEqual(formatInspectionMeasurement({ id: 'mars.albedo', unit: '1', value: 0 }), { number: '0', unit: '%' })
  assert.deepEqual(formatInspectionMeasurement({ id: 'mars.albedo', unit: '1', value: 1.1 }), {
    number: '1.1',
    unit: '1',
  })
})

test('display precision avoids unnecessary decimals and preserves tiny nonzero magnitudes', () => {
  assert.equal(formatInspectionNumber(1456), '1,456')
  assert.equal(formatInspectionNumber(-12.349), '-12.35')
  assert.equal(formatInspectionNumber(-0), '0')
  assert.equal(formatInspectionNumber(0.004567), '0.005')
  assert.equal(formatInspectionNumber(-0.00012345), '-1.23E-4')
})

test('Lunar and Martian inspections keep source rows, coverage status, units and quality flags', async () => {
  for (const point of [moon, mars]) {
    const result = await readPointInspection(
      point,
      {
        readCellAt: unusedRead,
        readPoint: async selected => {
          assert.deepEqual(selected, point)
          return {
            partial: true,
            cached: false,
            measurements: [
              {
                variableId: `${point.body}.elevation`,
                unit: 'm',
                status: STATUS_AVAILABLE,
                decoded: -14,
                qualityFlags: [],
              },
              {
                variableId: `${point.body}.relief_5km`,
                unit: 'm',
                status: STATUS_OUTSIDE_COVERAGE,
                decoded: null,
                qualityFlags: [],
              },
              {
                variableId: `${point.body}.tpi_5km`,
                unit: 'm',
                status: STATUS_NO_DATA,
                decoded: null,
                qualityFlags: [],
              },
              {
                variableId: `${point.body}.extra_layer`,
                unit: 'native_unit',
                status: STATUS_AVAILABLE,
                decoded: 0,
                sourceId: 'extra_source',
                qualityFlags: ['semantic_review_required'],
              },
            ],
          }
        },
      },
      new AbortController().signal,
    )
    assert.equal(result.kind, 'planetary')
    assert.equal(result.partial, true)
    assert.deepEqual(
      result.groups.map(group => group.label),
      ['Terrain', 'Other measurements'],
    )
    assert.deepEqual(
      result.groups[0].measurements.map(row => [row.value, row.outsideCoverage]),
      [
        [-14, false],
        [null, true],
        [null, false],
      ],
    )
    const extra = result.groups[1].measurements[0]
    assert.equal(extra.value, 0)
    assert.equal(extra.unit, 'native_unit')
    assert.equal(extra.sourceId, 'extra_source')
    assert.deepEqual(extra.qualityFlags, ['semantic_review_required'])
  }
})

test('late results from a cancelled selection cannot replace newer results or affect another preview', async () => {
  const oldResponse = Promise.withResolvers<CellReading>()
  const oldSelection = new AbortController()
  const readers: InspectionReaders = {
    readPoint: unusedRead,
    readCellAt: async latitude => (latitude === earth.latitude ? oldResponse.promise : cell),
  }
  const previous = readPointInspection(earth, readers, oldSelection.signal)
  const otherPreview = readPointInspection(earth, readers, new AbortController().signal)
  oldSelection.abort()
  const current = await readPointInspection({ ...earth, latitude: 4 }, readers, new AbortController().signal)
  oldResponse.resolve(cell)
  await assert.rejects(previous, { name: 'AbortError' })
  assert.deepEqual(await otherPreview, current)
})

// One global, 2×2 tile so two distinct pixels share a single AV1 decode.
function lunarTemperaturePack() {
  const layer: Ecp1LayerMeta = {
    variable_id: 'moon.surface_min',
    source_id: 'test',
    label: 'Minimum surface temperature',
    unit: 'K',
    notes: '',
    quality_flags: [],
    source_url: '',
    projection: { kind: 'geographic' },
    extent: [-180, -90, 180, 90],
    width: 2,
    height: 2,
    cols: 1,
    rows: 1,
    pixel_spacing: 180,
    pixel_spacing_unit: 'deg',
    valid_range: null,
  }
  const meta = new TextEncoder().encode(JSON.stringify({ layers: [layer] }))
  const headerBytes = 40
  const metaOffset = headerBytes + 28 // one tile index entry, no AVIF template
  const payloadOffset = metaOffset + meta.length
  const bytes = new Uint8Array(payloadOffset + 1)
  const header = new DataView(bytes.buffer)
  header.setUint32(0, ECP1_MAGIC, true)
  header.setUint32(4, ECP1_VERSION, true)
  header.setUint16(8, 1, true)
  header.setUint16(10, 2, true)
  header.setUint16(12, 1, true)
  header.setUint32(16, 1, true)
  header.setUint32(20, metaOffset, true)
  header.setUint32(24, meta.length, true)
  header.setUint32(28, metaOffset, true)
  const entry = new DataView(bytes.buffer, headerBytes, 28)
  entry.setUint32(8, payloadOffset, true)
  entry.setUint32(12, 1, true)
  entry.setFloat32(20, 100, true)
  entry.setFloat32(24, 200, true)
  bytes.set(meta, metaOffset)
  return bufferByteSource(bytes.buffer)
}

test('cancelling the first point leaves a second point on the same ECP1 tile reading', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let decodes = 0
  const reader = await Ecp1PackReader.open(lunarTemperaturePack(), {
    av1Decoder: async (_obu, _size, signal) => {
      decodes++
      started.resolve()
      await release.promise
      signal?.throwIfAborted()
      return { yPlane: Uint8Array.of(0, 0, 1, 0, 0, 0, 1, 0), bytesPerRow: 4, maxVal: 1 }
    },
  })
  const first = new AbortController()
  const cancelled = assert.rejects(reader.samplePoint(45, -90, first.signal), { name: 'AbortError' })
  await started.promise
  const second = reader.samplePoint(45, 90, new AbortController().signal)
  first.abort()
  await cancelled
  release.resolve()
  const result = await second
  assert.equal(result.measurements.find(row => row.variableId === 'moon.surface_min')?.decoded, 200)
  assert.equal(decodes, 1)
})

test('a failed request can be retried for the same selected point', async () => {
  let attempts = 0
  const readers: InspectionReaders = {
    readCellAt: unusedRead,
    readPoint: async () => {
      if (++attempts === 1) throw new Error('Planetary data is offline.')
      return { measurements: [], partial: false, cached: false }
    },
  }
  await assert.rejects(readPointInspection(mars, readers, new AbortController().signal), /offline/)
  assert.deepEqual(await readPointInspection(mars, readers, new AbortController().signal), {
    kind: 'planetary',
    partial: false,
    groups: [],
  })
})
