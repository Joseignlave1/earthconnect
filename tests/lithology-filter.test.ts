import { strict as assert } from 'node:assert'
import test from 'node:test'
import { buildLithologyGuard, LITHOLOGY_CATEGORIES } from '../src/workspace/lithologyCategories.ts'

test('the selector maps all 15 usable GLiM classes to the corresponding shader values', () => {
  assert.deepEqual(
    LITHOLOGY_CATEGORIES.map(({ code, shortCode }) => [code, shortCode]),
    [
      [1, 'su'],
      [2, 'vb'],
      [3, 'ss'],
      [4, 'pb'],
      [5, 'sm'],
      [6, 'sc'],
      [7, 'va'],
      [8, 'mt'],
      [9, 'pa'],
      [10, 'vi'],
      [11, 'wb'],
      [12, 'py'],
      [13, 'pi'],
      [14, 'ev'],
      [16, 'ig'],
    ],
  )
  const source = 'fn score(cell: EarthCell) -> f32 { return 1.; }'
  for (const { code } of LITHOLOGY_CATEGORIES) {
    assert.equal(
      buildLithologyGuard(source, code)?.text,
      `\n  if (!has_data(cell.dominant_lithology_code) || cell.dominant_lithology_code != ${code}.0) { return NO_SCORE; }\n`,
    )
  }
  for (const missing of [15, -9999]) assert.equal(buildLithologyGuard(source, missing), null)
})

test('inserts immediately after the score body opens, using the actual parameter', () => {
  const before = `// fn score(fake: EarthCell) -> f32 {
    /* 🪨 nested /* comment */ fn score(other: EarthCell) -> f32 { */
    fn helper() -> f32 { return 0.; }
    fn score(
      pixel /* parameter */ : EarthCell,
    ) -> f32 /* body */ {`
  const after = 'return helper(); }'
  const guard = buildLithologyGuard(before + after, 16)
  assert.ok(guard)
  assert.equal(guard.insertOffset, before.length)
  assert.equal(
    guard.text,
    '\n  if (!has_data(pixel.dominant_lithology_code) || pixel.dominant_lithology_code != 16.0) { return NO_SCORE; }\n',
  )
})

test('rejects helper files and incompatible or incomplete score signatures', () => {
  for (const source of [
    'fn helper(cell: EarthCell) -> f32 { return 1.; }',
    'fn score(cell: MoonPoint) -> f32 {}',
    'fn score(cell: EarthCell) -> bool {}',
    'fn score(cell: EarthCell, scale: f32) -> f32 {}',
    'fn score(cell: EarthCell) -> f32',
    '/* fn score(cell: EarthCell) -> f32 { */',
  ])
    assert.equal(buildLithologyGuard(source, 1), null, source)
})
