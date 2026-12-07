import { strict as assert } from 'node:assert'
import test from 'node:test'
import { freezePlanetaryShaderPoint } from '../src/earth-score/planetShaderSchema.ts'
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
struct CustomData { slope_mean_deg: f32, }
fn score(cell: EarthCell) -> f32 {
  let other = CustomData(0.0);
  let unused = moon_point(0.0, 0.0);
  return other.slope_mean_deg;
}`
  assert.deepEqual(usedVariableComparisons(source, ['moon']), [])
})

test('Earth preference is shown as conceptual when used with a planetary point', () => {
  const source = `
fn score(cell: EarthCell) -> f32 {
  let martian = mars_point(0.0, 0.0);
  return select(0.0, cell.bare_fraction, martian.sampled);
}`
  const notices = usedVariableComparisons(source, ['mars'])
  assert.equal(notices.length, 1)
  assert.equal(notices[0].earthField, 'bare_fraction')
  assert.equal(notices[0].classification, 'conceptual')
  assert.match(notices[0].warning, /land cover on Earth only/)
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
  assert.ok(
    notices.some(
      item => item.earthField === 'annual_precip_mm' && /outside the default Earth Index mapping/.test(item.warning),
    ),
  )
  assert.ok(
    notices.some(
      item => item.planetaryField === 'minerals.olivine_fraction' && /no mapped Earth counterpart/.test(item.warning),
    ),
  )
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

test('chained and parenthesized live point accesses use the aliased Earth field', () => {
  const notices = usedVariableComparisons(
    `
fn score(cell: EarthCell) -> f32 {
  let local = cell;
  return local.slope_mean_deg + moon_point(1.0, 2.0).terrain.slope_1km_deg
    + (moon_point(1.0, 2.0).terrain).slope_1km_deg;
}`,
    ['moon'],
  )
  assert.deepEqual(
    notices.map(n => n.id),
    ['moon:slope_mean_deg:terrain.slope_1km_deg'],
  )
})

for (const body of ['moon', 'mars'] as const) {
  test(`recognizes a copied ${body} sample without live point calls`, () => {
    const frozen = freezePlanetaryShaderPoint({ body, latitude: 1, longitude: 2, measurements: [] })
    const source = `const copied = ${frozen};
      fn score(cell: EarthCell) -> f32 {
        let local = copied;
        let t = local.terrain;
        return cell.relief_21km_m - t.relief_21km_m;
      }`
    assert.deepEqual(
      usedVariableComparisons(source, []).map(n => n.id),
      [body + ':relief_21km_m:terrain.relief_21km_m'],
    )
  })
}

test('resolves helper parameters and return chains per call, including shared terrain parameters', () => {
  const source = `
fn lunar(p: MoonPoint) -> PointTerrain { let t = p.terrain; return t; }
fn martian(p: MarsPoint) -> PointTerrain { return p.terrain; }
fn moon_sample() -> MoonPoint { return moon_point(1.0, 2.0); }
fn mars_sample() -> MarsPoint { return mars_point(2.0, 1.0); }
fn slope(t: PointTerrain) -> f32 { return t.slope_1km_deg; }
fn relief(p: PointTerrain) -> f32 { return p.relief_5km_m; }
fn score(cell: EarthCell) -> f32 {
  let t = lunar(moon_sample());
  return cell.slope_mean_deg + slope(t) + slope(martian(mars_sample())) +
    cell.relief_5km_m + relief(martian(mars_sample()));
}`
  const notices = usedVariableComparisons(source, ['moon', 'mars'])
  assert.deepEqual(
    notices
      .filter(n => n.classification)
      .map(n => n.id)
      .sort(),
    [
      'mars:relief_5km_m:terrain.relief_5km_m',
      'mars:slope_mean_deg:terrain.slope_1km_deg',
      'moon:slope_mean_deg:terrain.slope_1km_deg',
    ],
  )
  assert.equal(notices.find(n => n.body === 'moon' && n.earthField === 'relief_5km_m')?.classification, null)
})

test('lexical shadowing in a block leaves the outer receiver intact', () => {
  const source = `fn score(cell: EarthCell) -> f32 {
    let p = moon_point(1.0, 2.0);
    { let p = mars_point(1.0, 2.0); _ = p.minerals.fit_error; }
    return cell.slope_mean_deg + p.terrain.slope_1km_deg;
  }`
  const notices = usedVariableComparisons(source, ['moon', 'mars'])
  assert.deepEqual(
    notices.filter(n => n.classification).map(n => n.body),
    ['moon'],
  )
  assert.ok(notices.some(n => n.body === 'mars' && n.planetaryField === 'minerals.fit_error'))
})

test('uncalled helpers and unused global samples produce no notices on an Earth-only run', () => {
  const source = `const copied = ${freezePlanetaryShaderPoint({ body: 'mars', latitude: 0, longitude: 0, measurements: [] })};
    fn unused_fn(p: EarthCell) -> f32 { return moon_point(0.0, 0.0).terrain.slope_1km_deg + p.slope_mean_deg; }
    fn score(cell: EarthCell) -> f32 { return cell.bare_fraction; }`
  assert.deepEqual(usedVariableComparisons(source, ['moon']), [])
})

test('unused helpers cannot add field pairs to a reachable planetary body', () => {
  const source = `fn dead_helper(p: MoonPoint, cell: EarthCell) -> f32 { return p.terrain.slope_1km_deg + cell.slope_mean_deg; }
    fn score(cell: EarthCell) -> f32 { return cell.relief_5km_m + moon_point(0.0, 0.0).terrain.relief_5km_m; }`
  assert.deepEqual(
    usedVariableComparisons(source, ['moon']).map(n => n.id),
    ['moon:relief_5km_m:terrain.relief_5km_m'],
  )
})

test('branch reassignment of an outer variable unions both planetary bodies without leaking shadowed locals', () => {
  const source = `fn score(cell: EarthCell) -> f32 {
    var terrain = moon_point(1.0, 2.0).terrain;
    if (cell.latitude_deg > 0.0) {
      terrain = mars_point(1.0, 2.0).terrain;
    } else {
      let terrain = mars_point(0.0, 0.0).minerals;
      _ = terrain.fit_error;
    }
    return cell.slope_mean_deg + terrain.slope_1km_deg;
  }`
  const notices = usedVariableComparisons(source, ['moon', 'mars'])
  assert.deepEqual(
    notices
      .filter(n => n.classification === 'derived')
      .map(n => n.id)
      .sort(),
    ['mars:slope_mean_deg:terrain.slope_1km_deg', 'moon:slope_mean_deg:terrain.slope_1km_deg'],
  )
  assert.ok(notices.some(n => n.body === 'mars' && n.planetaryField === 'minerals.fit_error'))
})
