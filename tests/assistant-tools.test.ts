import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { ASSISTANT_TOOLS, TOOL_ERROR_CODES, TOOL_LIMITS } from '../src/assistant/tools/contract.ts'
import type { JsonSchema, ToolInputMap, ToolName } from '../src/assistant/tools/contract.ts'
import { applyEdits, sourceVersion } from '../src/assistant/tools/patch.ts'
import { limitResult, roundCoordinate, roundMeasurement, roundScore } from '../src/assistant/tools/format.ts'
import { validateToolInput } from '../src/assistant/tools/validate.ts'
import { buildWgslReference } from '../src/assistant/tools/wgslReference.ts'
import { EARTH_CELL_FIELDS } from '../src/earth-score/custom-shader.ts'
import {
  PLANET_NO_DATA,
  PLANET_SHADER_FIELD_GROUPS,
  PLANET_SHADER_TYPES,
} from '../src/earth-score/planetShaderSchema.ts'

const validInputs = {
  get_wgsl_reference: {},
  read_shader_files: { fileIds: ['score'] },
  edit_shader: {
    fileId: 'assistant-jezero',
    baseVersion: '87b6bbf7',
    edits: [{ oldText: 'return 0.0;', newText: 'return 1.0;' }],
  },
  create_shader: { name: 'jezero.wgsl', source: 'fn score(cell: EarthCell) -> f32 { return 0.0; }' },
  delete_shader: { fileId: 'assistant-jezero' },
  run_shader: { fileId: 'assistant-jezero' },
  get_score_summary: { fileId: 'assistant-jezero' },
  rank_regions: { fileId: 'assistant-jezero', limit: 3 },
  inspect_cell: {
    latitude: -26.28,
    longitude: 15.55,
    fields: ['slope_mean_deg', 'terrain_valid_fraction'],
    fileId: 'assistant-jezero',
  },
  sample_planetary_point: { body: 'mars', latitude: 18.4447, longitude: 77.4508, fields: ['terrain.slope_1km_deg'] },
  focus_body: { body: 'mars', fileId: 'assistant-jezero' },
  set_projection: { projection: 'plane', fileId: 'assistant-jezero' },
  place_reference_point: { body: 'mars', latitude: 18.4447, longitude: 77.4508, fileId: 'assistant-jezero' },
  compare_region: {
    name: 'Atacama',
    bounds: { south: -27, west: -71, north: -22, east: -67 },
    fileId: 'assistant-jezero',
    fields: ['slope_mean_deg'],
  },
  cancel_run: { fileId: 'assistant-jezero' },
} satisfies ToolInputMap

function invalid(name: string, input: unknown, path: string, field?: string) {
  const result = validateToolInput(name, input)
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('Expected invalid arguments')
  assert.equal(result.error.code, 'INVALID_ARGUMENTS')
  assert.equal(result.error.details?.path, path)
  assert.match(result.error.message, /retry|choose/)
  if (field !== undefined) assert.equal(result.error.details?.field, field)
}

test('catalogue has exactly the ordered, unique snake_case tools and staged capabilities', () => {
  const names = ASSISTANT_TOOLS.map(tool => tool.name)
  assert.deepEqual(names, Object.keys(validInputs))
  assert.equal(names.length, 15)
  assert.equal(new Set(names).size, 15)
  for (const name of names) assert.match(name, /^[a-z]+(?:_[a-z]+)*$/)
  for (const name of [
    'edit_shader',
    'create_shader',
    'delete_shader',
    'rank_regions',
    'inspect_cell',
    'compare_region',
  ]) {
    assert.ok(names.includes(name as ToolName))
  }
  for (const [availability, name] of [
    ['needs-top-sites', 'rank_regions'],
    ['needs-read-cells', 'inspect_cell'],
    ['needs-region-stats', 'compare_region'],
  ]) {
    assert.deepEqual(
      ASSISTANT_TOOLS.filter(tool => tool.availability === availability).map(tool => tool.name),
      [name],
    )
  }
  assert.equal(TOOL_ERROR_CODES.length, 14)
  assert.equal(new Set(TOOL_ERROR_CODES).size, 14)
  assert.equal(TOOL_LIMITS.runTimeoutMs, 120_000)
})

test('all schemas are closed, serialize to JSON, and descriptions fit the model budget', () => {
  function check(schema: JsonSchema) {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false)
      for (const key of schema.required ?? []) assert.ok(Object.hasOwn(schema.properties, key))
      for (const child of Object.values(schema.properties)) check(child)
    } else if (schema.type === 'array') check(schema.items)
  }
  for (const tool of ASSISTANT_TOOLS) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.ok(tool.title.length)
    assert.ok(tool.description.length >= 20 && tool.description.length <= 400, tool.name)
    check(tool.inputSchema)
  }
  assert.deepEqual(JSON.parse(JSON.stringify(ASSISTANT_TOOLS)), ASSISTANT_TOOLS)
})

for (const [name, input] of Object.entries(validInputs)) {
  test(`validation accepts the documented ${name} request without mutating it`, () => {
    const snapshot = structuredClone(input)
    assert.ok(validateToolInput(name, input).ok)
    assert.deepEqual(input, snapshot)
  })
}

test('validation applies defaults to new objects and preserves explicit values', () => {
  const input = { fileId: 'score' }
  assert.deepEqual(validateToolInput('rank_regions', input), { ok: true, value: { fileId: 'score', limit: 10 } })
  assert.deepEqual(input, { fileId: 'score' })
  assert.deepEqual(validateToolInput('create_shader', { name: 'new.wgsl' }), {
    ok: true,
    value: { name: 'new.wgsl', kind: 'shader' },
  })
  assert.deepEqual(validateToolInput('create_shader', { name: 'new.wgsl', kind: 'helper', source: '' }), {
    ok: true,
    value: { name: 'new.wgsl', kind: 'helper', source: '' },
  })
  assert.ok(validateToolInput('read_shader_files', {}).ok)
})

test('validation rejects unknown tools, non-JSON objects, extra keys, wrong types, and missing values', () => {
  invalid('missing_tool', {}, 'name')
  for (const value of [null, [], 'text', 0, new Date(), undefined]) invalid('get_wgsl_reference', value, '')
  invalid('get_wgsl_reference', { extra: true }, 'extra')
  invalid('get_wgsl_reference', JSON.parse('{"__proto__":{}}'), '__proto__')
  invalid('run_shader', Object.create({ fileId: 'score' }), '')
  invalid('run_shader', {}, 'fileId')
  invalid('run_shader', { fileId: 1 }, 'fileId')
  invalid('run_shader', { fileId: undefined }, 'fileId')
  invalid('rank_regions', { fileId: 'score', limit: '10' }, 'limit')
  invalid('focus_body', { body: 'venus' }, 'body')
  invalid('sample_planetary_point', { body: 'earth', latitude: 0, longitude: 0 }, 'body')
})

test('validation enforces finite geographic coordinates, integer ranks, and inclusive boundaries', () => {
  for (const latitude of [91, -91, NaN, Infinity, -Infinity]) {
    invalid('inspect_cell', { latitude, longitude: 0 }, 'latitude')
  }
  for (const longitude of [181, -181, NaN, Infinity]) invalid('inspect_cell', { latitude: 0, longitude }, 'longitude')
  for (const limit of [0, 51, 1.5, Infinity]) invalid('rank_regions', { fileId: 'score', limit }, 'limit')
  for (const latitude of [-90, 90]) {
    for (const longitude of [-180, 180]) assert.ok(validateToolInput('inspect_cell', { latitude, longitude }).ok)
  }
  for (const limit of [1, 50]) assert.ok(validateToolInput('rank_regions', { fileId: 'score', limit }).ok)
})

test('validation checks read, filename, version, and nested edit limits', () => {
  invalid('read_shader_files', { fileIds: [] }, 'fileIds')
  invalid('read_shader_files', { fileIds: Array(6).fill('score') }, 'fileIds')
  invalid('read_shader_files', { fileIds: [3] }, 'fileIds[0]')
  for (const name of ['new', 'new.txt', 'a/b.wgsl', 'a b.wgsl', 'a.wgsl\n', `${'a'.repeat(60)}.wgsl`]) {
    const result = validateToolInput('create_shader', { name })
    assert.equal(result.ok, false, name)
  }
  assert.ok(validateToolInput('create_shader', { name: `${'a'.repeat(59)}.wgsl` }).ok)
  invalid('edit_shader', { ...validInputs.edit_shader, baseVersion: 'stale' }, 'baseVersion')
  invalid('edit_shader', { ...validInputs.edit_shader, edits: [] }, 'edits')
  invalid('edit_shader', { ...validInputs.edit_shader, edits: Array(21).fill({ oldText: 'a', newText: '' }) }, 'edits')
  invalid('edit_shader', { ...validInputs.edit_shader, edits: [{ oldText: '', newText: '' }] }, 'edits[0].oldText')
  invalid('edit_shader', { ...validInputs.edit_shader, edits: [{ oldText: 'a' }] }, 'edits[0].newText')
  invalid(
    'edit_shader',
    { ...validInputs.edit_shader, edits: [{ oldText: 'a', newText: '', extra: 1 }] },
    'edits[0].extra',
  )
  invalid(
    'edit_shader',
    { ...validInputs.edit_shader, edits: [{ oldText: 'a'.repeat(4001), newText: '' }] },
    'edits[0].oldText',
  )
  invalid(
    'edit_shader',
    { ...validInputs.edit_shader, edits: [{ oldText: 'a', newText: 'a'.repeat(8001) }] },
    'edits[0].newText',
  )
  assert.ok(
    validateToolInput('edit_shader', {
      ...validInputs.edit_shader,
      edits: [{ oldText: 'a'.repeat(4000), newText: 'a'.repeat(8000) }],
    }).ok,
  )
})

test('validation checks Earth field kinds and body-specific planetary groups', () => {
  for (const field of ['not_a_field', 'latitude_deg', 'grid_x']) {
    invalid('inspect_cell', { latitude: 0, longitude: 0, fields: [field] }, 'fields[0]', field)
    invalid('compare_region', { ...validInputs.compare_region, fields: [field] }, 'fields[0]', field)
  }
  invalid(
    'sample_planetary_point',
    { ...validInputs.sample_planetary_point, fields: ['terrain.no_such_field'] },
    'fields[0]',
    'terrain.no_such_field',
  )
  invalid(
    'sample_planetary_point',
    { ...validInputs.sample_planetary_point, fields: ['radar.cpr'] },
    'fields[0]',
    'radar.cpr',
  )
  for (const body of ['moon', 'mars'] as const) {
    const fields = PLANET_SHADER_FIELD_GROUPS[body].flatMap(({ group, fields }) =>
      fields.map(field => `${group}.${field.name}`),
    )
    assert.ok(validateToolInput('sample_planetary_point', { body, latitude: 0, longitude: 0, fields }).ok)
  }
  assert.ok(validateToolInput('inspect_cell', { latitude: 0, longitude: 0, fields: [] }).ok)
})

test('validation checks ordered bounds, antimeridian, per-axis span, and nested extra keys', () => {
  const request = validInputs.compare_region
  invalid('compare_region', { ...request, bounds: { south: -22, north: -22, west: -71, east: -67 } }, 'bounds.north')
  invalid('compare_region', { ...request, bounds: { south: 0, north: -1, west: 0, east: 1 } }, 'bounds.north')
  invalid('compare_region', { ...request, bounds: { south: 0, north: 1, west: 170, east: -170 } }, 'bounds.east')
  invalid('compare_region', { ...request, bounds: { south: 0, north: 1, west: 0, east: 0 } }, 'bounds.east')
  invalid('compare_region', { ...request, bounds: { south: 0, north: 30.001, west: 0, east: 1 } }, 'bounds.north')
  invalid('compare_region', { ...request, bounds: { south: 0, north: 1, west: 0, east: 30.001 } }, 'bounds.east')
  invalid('compare_region', { ...request, bounds: { ...request.bounds, other: 1 } }, 'bounds.other')
  assert.ok(
    validateToolInput('compare_region', { ...request, bounds: { south: -90, north: -60, west: -180, east: -150 } }).ok,
  )
})

test('source versions are standard 32-bit FNV-1a, stable, sensitive to content and exact newlines', () => {
  assert.equal(sourceVersion(''), '811c9dc5')
  assert.equal(sourceVersion('hello'), '4f9f2cab')
  assert.equal(sourceVersion('hello'), sourceVersion('hello'))
  assert.notEqual(sourceVersion('hello'), sourceVersion('Hello'))
  assert.notEqual(sourceVersion('a\nb'), sourceVersion('a\r\nb'))
  assert.notEqual(sourceVersion('é'), sourceVersion('e\u0301'))
  assert.match(sourceVersion('🌍'), /^[0-9a-f]{8}$/)
})

test('patches apply sequentially, preserve exact text, and treat replacement syntax literally', () => {
  assert.deepEqual(applyEdits('a\nb\nc', [{ oldText: 'b', newText: 'B' }]), {
    ok: true,
    source: 'a\nB\nc',
    changedLines: { start: 2, end: 2 },
  })
  assert.deepEqual(
    applyEdits('first\nsecond', [
      { oldText: 'second', newText: 'draft' },
      { oldText: 'draft', newText: 'final\nextra' },
    ]),
    { ok: true, source: 'first\nfinal\nextra', changedLines: { start: 2, end: 3 } },
  )
  const literal = applyEdits('prefix TOKEN suffix', [{ oldText: 'TOKEN', newText: "$& $` $'" }])
  assert.ok(literal.ok)
  if (literal.ok) assert.equal(literal.source, "prefix $& $` $' suffix")
  assert.deepEqual(applyEdits('a\r\nb\rc', [{ oldText: 'b', newText: 'B' }]), {
    ok: true,
    source: 'a\r\nB\rc',
    changedLines: { start: 2, end: 2 },
  })
})

test('patch failures are atomic with useful indexes, including overlapping occurrences', () => {
  const source = 'a\nb\nc'
  const result = applyEdits(source, [
    { oldText: 'a', newText: 'A' },
    { oldText: 'b', newText: 'B' },
    { oldText: 'missing', newText: 'C' },
  ])
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.error.code, 'PATCH_NOT_FOUND')
    assert.equal(result.error.details?.editIndex, 2)
    assert.match(result.error.message, /Read the file again/)
    assert.ok(!('source' in result))
  }
  assert.equal(source, 'a\nb\nc')
  for (const [text, oldText, occurrences] of [
    ['foo foo foo', 'foo', 3],
    ['aaa', 'aa', 2],
  ] as const) {
    const ambiguous = applyEdits(text, [{ oldText, newText: 'bar' }])
    assert.equal(ambiguous.ok, false)
    if (!ambiguous.ok) {
      assert.equal(ambiguous.error.code, 'PATCH_AMBIGUOUS')
      assert.deepEqual(ambiguous.error.details, { editIndex: 0, occurrences })
    }
  }
  assert.equal(applyEdits('A', [{ oldText: 'a', newText: 'b' }]).ok, false)
  assert.equal(applyEdits('a\r\nb', [{ oldText: 'a\nb', newText: 'c' }]).ok, false)
  assert.equal(applyEdits('a', [{ oldText: '', newText: 'b' }]).ok, false)
  assert.equal(applyEdits('a', []).ok, false)
})

test('changedLines covers final text across shifted edits, insertions, deletions, and no-ops', () => {
  const shifted = applyEdits('first\nsecond\nthird\nfourth', [
    { oldText: 'fourth', newText: 'FOURTH' },
    { oldText: 'first', newText: 'FIRST\nextra' },
  ])
  assert.ok(shifted.ok)
  if (shifted.ok) assert.deepEqual(shifted.changedLines, { start: 1, end: 5 })
  for (const [before, edits, range] of [
    ['a\nb\nc', [{ oldText: 'b\n', newText: '' }], { start: 2, end: 2 }],
    ['a\nb', [{ oldText: 'b', newText: '' }], { start: 2, end: 2 }],
    ['abc', [{ oldText: 'abc', newText: '' }], { start: 1, end: 1 }],
    ['a\nb', [{ oldText: 'b', newText: 'new\nb' }], { start: 2, end: 2 }],
    ['a\nb', [{ oldText: 'b', newText: 'b' }], { start: 1, end: 1 }],
    [
      'a\nb',
      [
        { oldText: 'b', newText: 'B' },
        { oldText: 'B', newText: 'b' },
      ],
      { start: 1, end: 1 },
    ],
  ] as const) {
    const result = applyEdits(before, edits)
    assert.ok(result.ok)
    if (result.ok) assert.deepEqual(result.changedLines, range)
  }
})

test('rounding keeps compact physical values, zeros, and missing data distinct', () => {
  assert.equal(roundCoordinate(18.4447), 18.445)
  assert.equal(roundCoordinate(-26.2804), -26.28)
  assert.equal(roundScore(0.98765), 0.988)
  assert.equal(roundScore(0), 0)
  assert.equal(roundScore(1), 1)
  assert.equal(Object.is(roundCoordinate(-0.0001), -0), false)
  assert.equal(roundMeasurement(12345.67), 12350)
  assert.equal(roundMeasurement(0.00123456), 0.001235)
  assert.equal(roundMeasurement(-123.456), -123.5)
  assert.equal(roundMeasurement(0), 0)
  assert.equal(roundMeasurement(Number.MAX_VALUE), null)
  for (const value of [NaN, Infinity, -Infinity, PLANET_NO_DATA, Math.fround(PLANET_NO_DATA)]) {
    assert.equal(roundMeasurement(value), null)
  }
  assert.equal(roundCoordinate(Infinity), null)
  assert.equal(roundScore(NaN), null)
})

test('result limiting includes the success envelope and does not alter counts or inputs', () => {
  const value = { validCells: 31881940, sites: Array.from({ length: 20 }, (_, rank) => ({ rank, score: 0.9 })) }
  const snapshot = structuredClone(value)
  const result = limitResult(value, 160)
  assert.ok(result.ok)
  if (result.ok) {
    assert.ok(JSON.stringify(result).length <= 160)
    assert.equal((result.data as typeof value & { truncated: boolean }).truncated, true)
    assert.equal(result.data.validCells, 31881940)
    assert.ok(result.data.sites.length < value.sites.length)
    assert.deepEqual(result.data.sites, value.sites.slice(0, result.data.sites.length))
  }
  assert.deepEqual(value, snapshot)
  const small = { cancelled: false }
  const size = JSON.stringify({ ok: true, data: small }).length
  assert.deepEqual(limitResult(small, size), { ok: true, data: small })
  assert.deepEqual(limitResult(small), { ok: true, data: small })
})

test('result limiting marks nested owners, trims multiple lists, and fails clearly when nothing fits', () => {
  const nested = { data: { rows: Array(20).fill('long entry') }, other: ['keep'] }
  const result = limitResult(nested, 120)
  assert.ok(result.ok)
  if (result.ok) {
    assert.equal((result.data.data as { truncated?: boolean }).truncated, true)
    assert.deepEqual(result.data.other, ['keep'])
    assert.ok(JSON.stringify(result).length <= 120)
  }
  const multiple = limitResult({ left: Array(10).fill('x'.repeat(20)), right: Array(10).fill('y'.repeat(20)) }, 100)
  assert.ok(multiple.ok)
  if (multiple.ok) assert.ok(JSON.stringify(multiple).length <= 100)
  for (const [value, size] of [
    [{ text: 'x'.repeat(100) }, 50],
    [{ rows: [] }, 1],
    [{ rows: [1] }, 1],
    [[1, 2, 3], 1],
  ] as const) {
    const failure = limitResult(value, size)
    assert.equal(failure.ok, false)
    if (!failure.ok) assert.equal(failure.error.code, 'INTERNAL')
  }
})

test('result limiting rejects non-JSON values rather than silently changing their meaning', () => {
  const cyclic: { self?: unknown } = {}
  cyclic.self = cyclic
  for (const value of [cyclic, { n: Infinity }, { n: NaN }, { n: 1n }, { n: undefined }, { n: new Uint32Array(2) }]) {
    const result = limitResult(value)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.error.code, 'INTERNAL')
  }
  for (const size of [0, -1, NaN, Infinity, 1.5]) assert.equal(limitResult({}, size).ok, false)
})

test('WGSL reference derives every Earth and planetary field from the live metadata and fits the budget', () => {
  const reference = buildWgslReference()
  assert.equal(EARTH_CELL_FIELDS.length, 29)
  for (const field of EARTH_CELL_FIELDS)
    assert.ok(reference.includes(`${field.name} (${field.unit}): ${field.description}`))
  for (const body of ['moon', 'mars'] as const) {
    assert.ok(PLANET_SHADER_FIELD_GROUPS[body].some(group => group.group === 'terrain'))
    assert.ok(Object.isFrozen(PLANET_SHADER_FIELD_GROUPS[body]))
    for (const group of PLANET_SHADER_FIELD_GROUPS[body]) {
      assert.ok(group.fields.length)
      for (const field of group.fields) {
        assert.ok(reference.includes(`${group.group}.${field.name} (${field.unit})`))
        assert.ok(PLANET_SHADER_TYPES.includes(`${field.name}: f32`))
        assert.ok(Object.isFrozen(field))
      }
    }
  }
  assert.match(reference, /fn score\(cell: EarthCell\) -> f32/)
  for (const builtin of ['NO_DATA', 'NO_SCORE', 'has_data(x)', 'moon_point(lat, lon)', 'mars_point(lat, lon)']) {
    assert.ok(reference.includes(builtin))
  }
  assert.ok(reference.length < 8000)
  assert.ok(limitResult({ reference }).ok)
})

test('human documentation examples match the tested requests and fit the response budget', () => {
  const docs = readFileSync(new URL('../docs/assistant-tools.md', import.meta.url), 'utf8')
  const examples = [...docs.matchAll(/```json\r?\n([\s\S]*?)```/g)]
    .map(match => JSON.parse(match[1]))
    .filter(value => value.name && value.input && value.result)
  assert.deepEqual(
    examples.map(value => value.name),
    Object.keys(validInputs),
  )
  for (const { name, input, result } of examples) {
    assert.deepEqual(input, validInputs[name as ToolName], name)
    assert.ok(validateToolInput(name, input).ok, name)
    assert.equal(result.ok, true)
    assert.ok(JSON.stringify(result).length <= TOOL_LIMITS.maxResultChars)
  }
})
