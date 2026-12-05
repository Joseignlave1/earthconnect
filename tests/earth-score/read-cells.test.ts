import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SCORE_SHADER_FIELDS } from '../../src/earth-score/custom-shader.ts'
import { createLayout } from '../../src/earth-score/layout.ts'
import { parseManifest } from '../../src/earth-score/manifest.ts'
import { decodeCellCodes, MAX_CELL_READS, planCellReads } from '../../src/earth-score/read-cells.ts'
import { createLookup, LOOKUP_CODES_PER_COLUMN } from '../../src/earth-score/scoring.ts'

const manifest = parseManifest(
  JSON.parse(readFileSync(new URL('../../compute-data/world/manifest.json', import.meta.url), 'utf8')),
)
const layout = createLayout(manifest)
const columns = manifest.columns.map((name, index) => ({ name, encoding: manifest.encodings[index] }))

test('cell reads group addresses by chunk, keep input order, and skip addresses outside the dataset', () => {
  const early = layout.chunks[0]
  const late = layout.chunks.at(-1)!
  const addresses = [late.firstAddress + 5, -1, early.firstAddress + 2, late.firstAddress, layout.rows, 1.5]
  const plan = planCellReads(layout, addresses)
  assert.deepEqual(plan.groups, [
    { chunk: early.index, first: 0, count: 1 },
    { chunk: late.index, first: 1, count: 2 },
  ])
  assert.deepEqual([...plan.rows], [2, 5, 0])
  assert.deepEqual(plan.slots, [1, null, 0, 2, null, null])
  assert.deepEqual(planCellReads(layout, [-1]), { rows: new Uint32Array(), groups: [], slots: [null] })
  assert.throws(() => planCellReads(layout, new Array<number>(MAX_CELL_READS + 1).fill(0)), RangeError)
})

test('cell codes decode exactly like the GPU float lookup, with null for missing codes', () => {
  const lookup = new Float32Array(createLookup(manifest).buffer)
  const codes = new Uint32Array(columns.length * 2)
  for (const column of columns.keys()) {
    codes[column] = 1 + ((column * 7919) % 60_000)
    codes[columns.length + column] = column % 3 === 0 ? 0 : 65_535 - column
  }
  const [first, invalid, second] = decodeCellCodes(codes, columns, [0, null, 1])
  assert.equal(invalid, null)
  assert.deepEqual(
    Object.keys(first!),
    SCORE_SHADER_FIELDS.map(field => field.name),
  )
  assert.ok(Object.isFrozen(first))
  for (const [slot, cell] of [first!, second!].entries()) {
    for (const [column, { name }] of columns.entries()) {
      const code = codes[slot * columns.length + column]
      const expected = code === 0 ? null : lookup[column * LOOKUP_CODES_PER_COLUMN + code]
      assert.equal(cell[name as keyof typeof cell], expected, `${name} code ${code}`)
    }
  }
})

test('shader fields absent from the dataset decode as missing, like NO_DATA in WGSL', () => {
  const [cell] = decodeCellCodes(
    new Uint32Array([42]),
    [{ name: 'slope_mean_deg', encoding: { origin: 1, denominator: 10 } }],
    [0],
  )
  assert.equal(cell!.slope_mean_deg, Math.fround(4.1))
  assert.equal(cell!.elevation_median_m, null)
})
