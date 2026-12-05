import { strict as assert } from 'node:assert'
import test from 'node:test'
import { SCORE_SHADER_PRELUDE } from '../src/earth-score/custom-shader.ts'
import {
  completionReceiver,
  formatCompletionField,
  formatHoverField,
  hoverReceiver,
  parseShaderFieldDocumentation,
  shaderFieldHelp,
  shaderFieldsForReceiver,
  WGSL_BUILTIN_DOCUMENTATION,
} from '../src/workspace/shaderDocumentation.ts'

const fields = parseShaderFieldDocumentation(SCORE_SHADER_PRELUDE)
const measurements = fields.filter(field =>
  [
    'EarthCell',
    'PointTerrain',
    'MoonTemperature',
    'MoonVisibility',
    'MoonComposition',
    'MoonRadar',
    'MoonRegionalTerrain',
    'MarsTemperature',
    'MarsSurface',
    'MarsMinerals',
  ].includes(field.structName),
)

test('all Earth and planetary measurement declarations include a unit and description', () => {
  assert.ok(measurements.length > 0)
  for (const field of measurements) {
    assert.ok(field.unit, `${field.structName}.${field.name} has no unit`)
    assert.ok(field.description, `${field.structName}.${field.name} has no description`)
  }
})

test('root coordinates, status fields, and planetary groups have contextual documentation', () => {
  for (const structName of ['MoonPoint', 'MarsPoint']) {
    const root = fields.filter(field => field.structName === structName)
    for (const name of ['latitude_deg', 'longitude_deg', 'sampled', 'partial']) {
      assert.ok(root.find(field => field.name === name)?.description, `${structName}.${name} has no description`)
    }
    for (const field of root.filter(field => field.type !== 'f32' && field.type !== 'bool')) {
      assert.ok(field.description, `${structName}.${field.name} has no group description`)
    }
  }
  assert.match(
    fields.find(field => field.structName === 'MoonPoint' && field.name === 'latitude_deg')?.unit ?? '',
    /degrees/,
  )
  assert.equal(fields.find(field => field.structName === 'MoonPoint' && field.name === 'sampled')?.unit, undefined)
})

test('local completion resolves Earth, Moon, Mars, and nested group fields without the analyzer', () => {
  const source = `
fn score(cell: EarthCell) -> f32 {
  let lunar = moon_point(1.0, 2.0);
  let martian = mars_point(3.0, 4.0);
  return 0.1;
}`
  assert.ok(
    shaderFieldsForReceiver(SCORE_SHADER_PRELUDE, source, 'cell').some(field => field.name === 'slope_mean_deg'),
  )
  assert.ok(shaderFieldsForReceiver(SCORE_SHADER_PRELUDE, source, 'lunar').some(field => field.name === 'temperature'))
  assert.ok(
    shaderFieldsForReceiver(SCORE_SHADER_PRELUDE, source, 'lunar.temperature').some(field => field.name === 'range_k'),
  )
  assert.ok(
    shaderFieldsForReceiver(SCORE_SHADER_PRELUDE, source, 'martian.minerals').some(field => field.name === 'fit_error'),
  )
  assert.equal(completionReceiver('let slope = lunar.terrain.slope_'), 'lunar.terrain')
  assert.equal(hoverReceiver('let slope = lunar.terrain.'), 'lunar.terrain')
})

test('hover and completion expose field type, a separately labeled unit, and description', () => {
  const source = 'fn score(cell: EarthCell) -> f32 { let lunar = moon_point(1.0, 2.0); }'
  const moonField = shaderFieldHelp(SCORE_SHADER_PRELUDE, source, 'range_k', 'lunar.temperature')
  const suggestion = formatCompletionField(moonField)
  const hover = formatHoverField(moonField)
  assert.match(suggestion?.detail ?? '', /f32.*Unit: K difference/)
  assert.match(suggestion?.documentation ?? '', /Description: Diviner maximum minus minimum/)
  assert.ok(hover?.some(line => line.includes('range_k: f32')))
  assert.ok(hover?.some(line => line.includes('Unit: K difference')))
  assert.ok(hover?.some(line => line.includes('Diviner maximum minus minimum')))
})

test('ambiguous untyped planetary fields retain both source-backed descriptions', () => {
  const help = formatCompletionField(shaderFieldHelp(SCORE_SHADER_PRELUDE, '', 'range_k', 'unknown'))
  assert.match(help?.documentation ?? '', /Moon/)
  assert.match(help?.documentation ?? '', /Mars/)
  assert.match(help?.documentation ?? '', /Diviner maximum minus minimum/)
  assert.match(help?.documentation ?? '', /KRC maximum minus minimum/)
})

test('NO_DATA is documented for editor hover and completion fallbacks', () => {
  assert.match(WGSL_BUILTIN_DOCUMENTATION.NO_DATA, /missing measurement/)
  assert.match(WGSL_BUILTIN_DOCUMENTATION.NO_DATA, /has_data/)
})
