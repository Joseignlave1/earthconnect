import { strict as assert } from 'node:assert'
import test from 'node:test'
import { usedVariableComparisons } from '../src/workspace/resultComparability.ts'

test('result warnings include mapped fields used by Earth and a sampled body', () => {
  const source = `
fn score(cell: EarthCell) -> f32 {
  let lunar = moon_point(1.0, 2.0);
  let terrain = lunar.terrain;
  return select(cell.slope_mean_deg, terrain.slope_1km_deg, cell.slope_mean_deg > 0.0);
}`
  const notices = usedVariableComparisons(source, ['moon'])
  assert.equal(notices.length, 1)
  assert.equal(notices[0].earthField, 'slope_mean_deg')
  assert.equal(notices[0].planetaryField, 'terrain.slope_1km_deg')
  assert.equal(notices[0].classification, 'derived')
  assert.match(notices[0].warning, /support differs/)
})

test('comments and unrelated receiver properties do not create field matches', () => {
  const source = `
// cell.slope_mean_deg should not count
fn score(other: CustomData) -> f32 {
  let unused = moon_point(0.0, 0.0);
  return other.slope_mean_deg;
}`
  assert.deepEqual(usedVariableComparisons(source, ['moon']), [])
})

test('Earth preference is shown as conceptual when used with a planetary point', () => {
  const source = `
fn score(cell: EarthCell) -> f32 {
  let target = mars_point(0.0, 0.0);
  return cell.bare_fraction + target.sampled;
}`
  const notices = usedVariableComparisons(source, ['mars'])
  assert.equal(notices.length, 1)
  assert.equal(notices[0].earthField, 'bare_fraction')
  assert.equal(notices[0].classification, 'conceptual')
  assert.match(notices[0].warning, /not a planetary measurement/)
})

test('unmapped channels used by a result are labeled contextual only', () => {
  const source = `
fn score(cell: EarthCell) -> f32 {
  let martian = mars_point(10.0, 20.0);
  return cell.annual_precip_mm + martian.minerals.olivine_fraction;
}`
  const notices = usedVariableComparisons(source, ['mars'])
  assert.equal(notices.length, 2)
  assert.ok(notices.every(item => item.classification === null))
  assert.ok(notices.some(item => item.earthField === 'annual_precip_mm' && /no Earth-indexed planetary counterpart/i.test(item.warning)))
  assert.ok(notices.some(item => item.planetaryField === 'minerals.olivine_fraction' && /no mapped Earth counterpart/.test(item.warning)))
})

test('a mapped Earth field without its planetary counterpart is not presented as a classified pair', () => {
  const source = `
fn score(cell: EarthCell) -> f32 {
  let lunar = moon_point(0.0, 0.0);
  return cell.surface_low_c + lunar.visibility.earth_visibility_fraction;
}`
  const notices = usedVariableComparisons(source, ['moon'])
  const lowTemperature = notices.find(item => item.earthField === 'surface_low_c')
  assert.equal(lowTemperature?.classification, null)
  assert.equal(lowTemperature?.planetaryField, 'Mapped counterpart is not used in this query')
})
