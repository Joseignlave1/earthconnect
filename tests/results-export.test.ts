import assert from 'node:assert/strict'
import { test } from 'node:test'
import { freezePlanetaryShaderPoint, type PlanetaryShaderData } from '../src/earth-score/planetShaderSchema.ts'
import { serializeResults, type ResultsExportSnapshot } from '../src/workspace/resultsExport.ts'

const dataset = {
  manifestSha256: 'a'.repeat(64),
  manifestUrl: `https://example.test/manifest-${'a'.repeat(64)}.json`,
}

test('CSV and JSON share the ranked rows, including valid scores of zero', () => {
  const snapshot: ResultsExportSnapshot = {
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
    dataset,
    ranking: 'regional-peaks',
    results: snapshot.sites.map((site, index) => ({ rank: index + 1, ...site })),
    wgsl: snapshot.source,
    replayWgsl: snapshot.source,
    planetaryReferences: [],
  })
})

test('a successful empty search still exports valid files', () => {
  const snapshot = { dataset, source: 'fn score(cell: EarthCell) -> f32 { return -1.0; }', sites: [] }
  assert.equal(serializeResults(snapshot, 'csv'), 'rank,latitude,longitude,score\r\n')
  const result = JSON.parse(serializeResults(snapshot, 'json'))
  assert.deepEqual(result.results, [])
  assert.equal(result.replayWgsl, snapshot.source)
  assert.deepEqual(result.dataset, dataset)
})

test('JSON freezes the samples used by the shader, including calls in helpers and repeated points', () => {
  const moon = 'moon_point(1.25, -2.0)'
  const mars = 'mars_point(-0.5, 3.0)'
  const main = `fn score(cell: EarthCell) -> f32 { return select(0.0, 1.0, ${mars}.sampled && moonValid()); }`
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

  const result = JSON.parse(serializeResults({ dataset, source, sites: [], points }, 'json'))
  const [frozenMars, frozenMoon] = points.samples.map(freezePlanetaryShaderPoint)
  const expected = [
    main.replace(mars, frozenMars),
    `// 🌕 ${moon}`,
    `fn moonValid() -> bool { return ${frozenMoon}.sampled && ${frozenMoon}.partial; }`,
  ].join('\n')
  assert.equal(result.wgsl, source)
  assert.equal(result.replayWgsl, expected)
  assert.match(result.replayWgsl, /23\.5, \/\/ elevation_m/)
  assert.deepEqual(result.planetaryReferences, [
    { body: 'mars', latitude: -0.5, longitude: 3, partial: false },
    { body: 'moon', latitude: 1.25, longitude: -2, partial: true },
  ])
})
