import { strict as assert } from 'node:assert'
import test from 'node:test'
import { EARTH_CELL_FIELDS, SCORE_SHADER_PRELUDE } from '../src/earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../src/earth-score/planetShaderSchema.ts'
import {
  formatCompletionField,
  formatHoverField,
  matchingFields,
  missingHoverMetadata,
  parseShaderFieldDocumentation,
  shaderFieldsAt,
  WGSL_BUILTIN_DOCUMENTATION,
} from '../src/workspace/shaderDocumentation.ts'

const fields = parseShaderFieldDocumentation(SCORE_SHADER_PRELUDE)

test('the parsed prelude includes every schema field, unit and description', () => {
  const expected = new Set<string>()
  function check(owner: string, name: string, unit: string, description?: string) {
    const key = `${owner}.${name}`
    expected.add(key)
    const parsed = fields.find(field => field.structName === owner && field.name === name)
    assert.ok(parsed, key)
    assert.equal(parsed.unit, unit, key)
    assert.ok(parsed.description, key)
    if (description) assert.equal(parsed.description, description.replace(/\.$/, ''), key)
    return parsed
  }
  for (const field of EARTH_CELL_FIELDS) check('EarthCell', field.name, field.unit, field.description)
  for (const body of ['moon', 'mars'] as const) {
    const root = body === 'moon' ? 'MoonPoint' : 'MarsPoint'
    for (const name of ['latitude_deg', 'longitude_deg']) check(root, name, 'degrees')
    check(root, 'sampled', 'not applicable')
    assert.match(check(root, 'partial', 'not applicable').description ?? '', /incomplete window/)
    for (const { group, fields: members } of PLANET_SHADER_FIELD_GROUPS[body]) {
      const type = check(root, group, 'not applicable').type
      for (const field of members) check(type, field.name, field.unit, field.description)
    }
  }
  assert.equal(fields.length, expected.size)
})

test('reuses parsed documentation and refreshes it when the prelude changes', () => {
  const first = parseShaderFieldDocumentation(SCORE_SHADER_PRELUDE)
  assert.equal(parseShaderFieldDocumentation(SCORE_SHADER_PRELUDE), first)
  assert.deepEqual(parseShaderFieldDocumentation(''), [])
})

function at(marked: string) {
  const offset = marked.indexOf('|')
  assert.notEqual(offset, -1)
  return shaderFieldsAt(SCORE_SHADER_PRELUDE, marked.replace('|', ''), offset)
}

function owners(source: string) {
  return [...new Set(at(source)?.map(field => field.structName))]
}

test('parameters, nested bindings, and declarations after the cursor respect lexical scope', () => {
  const source = 'fn one(p: MoonPoint) { p.temperature.range_k; } fn two(p: MarsPoint) { p.temperature.|range_k; }'
  assert.deepEqual(owners(source), ['MarsTemperature'])
  assert.deepEqual(owners(source.replace('|', '').replace('p.temperature', 'p.|temperature')), ['MoonPoint'])
  const shadow = 'fn f(p: MarsPoint) { { let p = moon_point(1., 2.); p.temperature.; } p.temperature.; }'
  assert.deepEqual(owners(shadow.replace('.;', '.|;')), ['MoonTemperature'])
  assert.deepEqual(owners(shadow.replace('} p.temperature.', '} p.temperature.|')), ['MarsTemperature'])
  assert.deepEqual(owners('fn f(p: MoonPoint) { p.|; let p = mars_point(0., 0.); }'), ['MoonPoint'])
})

test('completion resolves whitespace, identifier digits, local aliases, direct calls, and grouping', () => {
  const head = 'fn score(cell: EarthCell) -> f32 { let lunar = moon_point(1., 2.);'
  for (const [expression, expected] of [
    ['cell .|', 'EarthCell'],
    ['let local = cell; local .|', 'EarthCell'],
    ['lunar.terrain.tpi_5|', 'PointTerrain'],
    ['let t = lunar.terrain; t.|', 'PointTerrain'],
    ['moon_point(1., 2.).|', 'MoonPoint'],
    ['moon_point(1.0, 2.0).terrain.|', 'PointTerrain'],
    ['(lunar).terrain.|', 'PointTerrain'],
    ['return ((lunar).terrain).|', 'PointTerrain'],
    ['let martian = mars_point(3., 4.); martian.minerals.|', 'MarsMinerals'],
  ])
    assert.deepEqual(owners(head + expression + '; }'), [expected], expression)
})

test('a helper return type is visible before its declaration, independent of comments', () => {
  assert.deepEqual(
    owners('/* fn get_site() -> MarsPoint {} */ fn f() { get_site().| } fn get_site() -> MoonPoint {}'),
    ['MoonPoint'],
  )
})

test('helper files share return types without leaking their local parameters into the requested file', () => {
  const shader = 'fn score(p: EarthCell) -> f32 { let m = get_site(); return m.temperature.range_k; }'
  const module = 'fn get_site() -> MoonPoint {} fn f(p: MarsPoint) {}\n' + shader
  const result = shaderFieldsAt(SCORE_SHADER_PRELUDE, shader, shader.indexOf('range_k'), module)
  assert.deepEqual([...new Set(result?.map(field => field.structName))], ['MoonTemperature'])
})

test('a for initializer shadows the enclosing scope only through its loop body', () => {
  const source = 'fn f(p: MoonPoint) { for(var p = mars_point(0., 0.); true;) { p.temperature.; } p.temperature.; }'
  assert.deepEqual(owners(source.replace('.;', '.|;')), ['MarsTemperature'])
  assert.deepEqual(owners(source.replace('} p.temperature.', '} p.temperature.|')), ['MoonTemperature'])
})

test('known receivers only offer their own members, while an unknown receiver can show alternatives', () => {
  const known = at('fn f(cell: EarthCell) { cell.|range_k; }') ?? []
  assert.deepEqual(matchingFields(known, 'range_k'), [])
  const unknown = at('fn f() { unknown.|range_k; }') ?? []
  const result = formatCompletionField(matchingFields(unknown, 'range_k'))
  assert.match(result?.documentation ?? '', /Description \(Moon\): Diviner maximum minus minimum/)
  assert.match(result?.documentation ?? '', /Description \(Mars\): KRC maximum minus minimum/)
  assert.equal(at('fn f() { let value = |range_k; }'), undefined)
})

test('completion and hover expose field type, unit, and description', () => {
  const lunar = at('fn f(lunar: MoonPoint) { lunar.temperature.|range_k; }') ?? []
  const matches = matchingFields(lunar, 'range_k')
  assert.deepEqual(formatCompletionField(matches), {
    detail: 'f32 · Unit: K difference',
    documentation: 'Description: Diviner maximum minus minimum',
  })
  assert.deepEqual(formatHoverField(matches), [
    '`range_k: f32`',
    'Unit: K difference',
    'Description: Diviner maximum minus minimum',
  ])
})

test('analyzer hover only receives missing metadata and never a second signature', () => {
  const signature = '`range_k: f32`'
  const unit = 'Unit: K difference'
  const description = 'Description: Diviner maximum minus minimum'
  const local = [signature, unit, description]
  assert.deepEqual(missingHoverMetadata([signature], local), [unit, description])
  assert.deepEqual(missingHoverMetadata([signature, unit], local), [description])
  assert.deepEqual(missingHoverMetadata([signature, description], local), [unit])
  assert.deepEqual(missingHoverMetadata([local.join('\n\n')], local), [])
  assert.deepEqual(missingHoverMetadata(['Diviner maximum minus minimum (K difference).'], local), [])
})

test('NO_DATA documents how to check for missing measurements', () => {
  assert.match(WGSL_BUILTIN_DOCUMENTATION.NO_DATA, /missing measurement/)
  assert.match(WGSL_BUILTIN_DOCUMENTATION.NO_DATA, /has_data/)
})
