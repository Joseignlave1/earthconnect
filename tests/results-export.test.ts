import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { prepareScoreShader } from '../src/earth-score/custom-shader.ts'
import { parseManifest } from '../src/earth-score/manifest.ts'
import { test } from 'node:test'
import { freezePlanetaryShaderPoint, type PlanetaryShaderData } from '../src/earth-score/planetShaderSchema.ts'
import { exportStatus, serializeResults, type ResultsExportSnapshot } from '../src/workspace/resultsExport.ts'

const identity = { runId: 7, region: null }
const dataset = {
  manifestSha256: 'a'.repeat(64),
  manifestUrl: `https://example.test/manifest-${'a'.repeat(64)}.json`,
}

test('CSV and JSON share the ranked rows, including valid scores of zero', () => {
  const snapshot: ResultsExportSnapshot = {
    ...identity,
    dataset,
    source: 'fn score(cell: EarthCell) -> f32 { return 0.0; }',
    sites: [
      { latitude: 12.3456789, longitude: -42.3456789, score: 1 },
      { latitude: -15, longitude: 1.25, score: 0 },
    ],
  }
  assert.equal(
    serializeResults(snapshot, 'csv'),
    'rank,latitude,longitude,score\r\n1,12.3456789,-42.3456789,1\r\n2,-15,1.25,0\r\n',
  )
  assert.deepEqual(JSON.parse(serializeResults(snapshot, 'json')), {
    schemaVersion: 1,
    ...identity,
    dataset,
    ranking: 'regional-peaks',
    results: snapshot.sites.map((site, index) => ({ rank: index + 1, ...site })),
    wgsl: snapshot.source,
    replayWgsl: snapshot.source,
    planetaryReferences: [],
  })
})

test('a successful empty search still exports valid files', () => {
  const snapshot = { ...identity, dataset, source: 'fn score(cell: EarthCell) -> f32 { return -1.0; }', sites: [] }
  assert.equal(serializeResults(snapshot, 'csv'), 'rank,latitude,longitude,score\r\n')
  const result = JSON.parse(serializeResults(snapshot, 'json'))
  assert.deepEqual(result.results, [])
  assert.equal(result.replayWgsl, snapshot.source)
  assert.deepEqual(result.dataset, dataset)
})

test('JSON freezes the samples used by the shader, including calls in helpers and repeated points', () => {
  const moon = 'moon_point(1.25, -2.0)'
  const mars = 'mars_point(-0.5, 3.0)'
  const main = `fn score(cell: EarthCell) -> f32 { let NO_DATA = 0.0; let ec_replay_point_0 = NO_DATA; return select(0.0, 1.0, ${mars}.sampled && moonValid()); }`
  const helper = `// 🌕 ${moon}\nfn moonValid() -> bool { return ${moon}.sampled && ${moon}.partial; }`
  const source = [main, helper].join('\n')
  const marsOffset = source.indexOf(mars)
  const firstMoon = source.indexOf(moon, source.indexOf('fn moonValid'))
  const lastMoon = source.lastIndexOf(moon)
  const points: PlanetaryShaderData = {
    samples: [
      { body: 'mars', latitude: -0.5, longitude: 3, measurements: [] },
      {
        body: 'moon',
        latitude: 1.25,
        longitude: -2,
        partial: true,
        measurements: [{ variableId: 'moon.elevation', unit: 'm', status: 1, qualityFlags: [], decoded: 23.5 }],
      },
    ],
    calls: [
      { body: 'moon', offset: lastMoon, length: moon.length, slot: 1 },
      { body: 'mars', offset: marsOffset, length: mars.length, slot: 0 },
      { body: 'moon', offset: firstMoon, length: moon.length, slot: 1 },
    ],
  }

  const result = JSON.parse(serializeResults({ ...identity, dataset, source, sites: [], points }, 'json'))
  const [frozenMars, frozenMoon] = points.samples.map(freezePlanetaryShaderPoint)
  const expected = [
    main.replace(mars, 'ec_replay_point_0_1()'),
    helper.replace(
      'return ' + moon + '.sampled && ' + moon,
      'return ec_replay_point_1().sampled && ec_replay_point_1()',
    ),
  ].join('\n')
  assert.equal(result.wgsl, source)
  assert.equal(
    result.replayWgsl,
    [
      expected,
      `fn ec_replay_point_0_1() -> MarsPoint {\n  return ${frozenMars};\n}`,
      `fn ec_replay_point_1() -> MoonPoint {\n  return ${frozenMoon};\n}`,
    ].join('\n\n'),
  )
  assert.match(result.replayWgsl, /23\.5, \/\/ elevation_m/)
  assert.deepEqual(result.planetaryReferences, [
    { body: 'mars', latitude: -0.5, longitude: 3, partial: false },
    { body: 'moon', latitude: 1.25, longitude: -2, partial: true },
  ])
})

test('pasted replay filters the same canonical cells and preserves calls to the original score', () => {
  const manifest = parseManifest(
    JSON.parse(readFileSync(new URL('../compute-data/world/manifest.json', import.meta.url), 'utf8')),
  )
  const source = `const ec_replay_score = 1.0;
@must_use fn score(c: EarthCell) -> f32 { return ec_replay_score; }
fn read_score(c: EarthCell) -> f32 { return score(c); }`
  const region = { south: -20.00000001, north: 40, west: 160.000001, east: -56.0007935 }
  const snapshot = { runId: 9, source, dataset, region, sites: [] }
  const result = JSON.parse(serializeResults(snapshot, 'json'))
  assert.deepEqual(result.region, region)
  assert.equal(result.wgsl, source)
  assert.match(result.replayWgsl, /@must_use fn ec_replay_score_1\(/)
  assert.match(result.replayWgsl, /return ec_replay_score_1\(c\)/)
  const live = prepareScoreShader(source, manifest, undefined, undefined, region)
  const replay = prepareScoreShader(result.replayWgsl, manifest)
  const mask = (code: string) => {
    const expression = /let inside = ([^;]+);/.exec(code)?.[1]
    assert.ok(expression)
    return expression
  }
  for (const [latitude, longitude, expected] of [
    [3, Math.fround(-56.0007935), false],
    [3, -56.1, true],
    [40, 161, true],
    [-20, 160, false],
    [-1e20, -1e20, false],
  ] as const) {
    const values = {
      latitude,
      longitude,
      cell: { latitude_deg: latitude, longitude_deg: longitude },
      has_data: (x: number) => x > -1e20,
    }
    assert.equal(runInNewContext(mask(live.code), values), expected)
    assert.equal(runInNewContext(mask(replay.code), values), expected)
  }
})

test('a failed rerun with identical source and region still labels the previous export', () => {
  const snapshot = { ...identity, dataset, source: 'same', sites: [{ latitude: 0, longitude: 0, score: 0 }] }
  assert.equal(exportStatus(snapshot, 'same', 7, false), '')
  assert.equal(exportStatus(snapshot, 'same', 8, true), 'Exports last successful run')
  assert.equal(exportStatus(snapshot, 'same', 8, false), 'Exports last successful run')
  assert.equal(exportStatus({ ...snapshot, runId: 9 }, 'same', 9, false), '')
})
