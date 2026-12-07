import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { SCORE_SHADER_FIELDS } from '../src/earth-score/custom-shader.ts'
import type { Ecp1LayerMeta } from '../src/workspace/ecp1Reader.ts'
import { earthVariableMetadata, planetaryVariableMetadata } from '../src/workspace/variableMetadata.ts'
import { workspaceAssets } from '../src/workspace/workspaceAssets.ts'

function layer(variable_id: string, source_id: string, overrides: Partial<Ecp1LayerMeta> = {}): Ecp1LayerMeta {
  return {
    variable_id,
    source_id,
    label: variable_id,
    unit: 'm',
    notes: '',
    quality_flags: [],
    source_url: '',
    projection: { kind: 'geographic' },
    extent: [-180, -90, 180, 90],
    width: 720,
    height: 360,
    cols: 3,
    rows: 2,
    pixel_spacing: 0.5,
    pixel_spacing_unit: 'degree',
    valid_range: null,
    ...overrides,
  }
}

test('each polar and thorium layer retains its own source, footprint and raster dimensions', () => {
  for (const id of ['solar_illumination', 'earth_visibility', 'radar_cpr', 'thorium']) {
    const variable = 'moon.' + id
    const layers = [
      layer(variable, 'first', { projection: { kind: 'polar', north: true }, extent: [-100, -80, 100, 80] }),
      layer(variable, 'second', {
        projection: { kind: 'polar', north: false },
        extent: [-50, -40, 50, 40],
        width: 400,
        height: 320,
      }),
      layer('mars.' + id, 'unrelated'),
    ]
    const entry = planetaryVariableMetadata('moon', layers).find(field => field.id === variable)
    assert.ok(entry)
    assert.equal(entry.sources.length, 2)
    assert.match(entry.sources[0].name, /first/)
    assert.match(entry.sources[0].coverage, /North polar.*-100, -80.*100, 80.*720 × 360 pixels/)
    assert.match(entry.sources[1].name, /second/)
    assert.match(entry.sources[1].coverage, /South polar.*-50, -40.*50, 40.*400 × 320 pixels/)
    assert.doesNotMatch(entry.sources[0].coverage, /3 × 2/)
  }
})

test('analysis window and pack spacing are separate and source flags survive terrain derivation', () => {
  const entries = planetaryVariableMetadata('moon', [
    layer('moon.elevation', 'DEM', { quality_flags: ['datum_warning'] }),
  ])
  for (const window of [5, 21]) {
    const entry = entries.find(item => item.id === 'moon.relief_' + window + 'km')
    assert.ok(entry)
    assert.match(entry.method ?? '', new RegExp(window + ' km analysis window'))
    assert.match(entry.sources[0].resolution, /Packed grid spacing 0.5 degree/)
    assert.match(entry.sources[0].quality, /datum warning/)
  }
})

test('both temperature extrema retain their own product notes and sources', () => {
  for (const body of ['moon', 'mars'] as const) {
    const prefix = body === 'moon' ? 'moon.surface_' : 'mars.modeled_surface_temperature_'
    const layers = ['min', 'max'].map(role => layer(prefix + role, role, { notes: 'KRC v2.3.2 ' + role }))
    const entry = planetaryVariableMetadata(body, layers).find(item => item.id.endsWith('.surface_temperature_range'))
    assert.deepEqual(
      entry?.sources.map(item => item.notes),
      ['KRC v2.3.2 min', 'KRC v2.3.2 max'],
    )
    assert.match(entry?.method ?? '', /Both source extrema/)
  }
})

test('Earth lineage is specific to the pinned score manifest, with native grids and QC by source', () => {
  const release = JSON.parse(readFileSync(new URL('../cdn/pinned-release.json', import.meta.url), 'utf8'))
  const entries = earthVariableMetadata(release.scoreManifest.sha256)
  assert.deepEqual(
    entries.map(e => e.id),
    SCORE_SHADER_FIELDS.map(f => f.name),
  )
  assert.ok(entries.every(e => e.sources[0]?.notes.includes('ed5bc990')))
  assert.match(entries.find(e => e.id === 'elevation_median_m')?.method ?? '', /average of source elevations/)
  for (const [id, resolution, qc] of [
    ['slope_mean_deg', '1 km', '90%'],
    ['bare_fraction', '500 m', 'QC'],
    ['surface_mean_c', '1 km', '44 of 46'],
    ['annual_precip_mm', '0.625°', '99.9%'],
    ['permafrost_fraction', '0.01°', '100%'],
    ['dominant_lithology_code', '0.5°', '−9999'],
  ]) {
    const source = entries.find(e => e.id === id)?.sources[0]
    assert.ok(source?.resolution.includes(resolution))
    assert.ok(source.quality.includes(qc))
  }
  for (const sha of ['a'.repeat(64), undefined]) {
    const unknown = earthVariableMetadata(sha)
    assert.ok(unknown.every(e => !e.sources.length && e.method?.includes('Unknown upstream provenance')))
  }
})

const hooks = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.wgsl?raw')) return next(url, context)
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(readFileSync(new URL(url), 'utf8')),
    }
  },
})
const { planetaryLayerMetadata } = await import('../src/earthIndexApi.ts')
hooks.deregister()

function directory(layers: Ecp1LayerMeta[]) {
  const data = new TextEncoder().encode(JSON.stringify({ layers }))
  const bytes = new Uint8Array(40 + data.length)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 0x31504345, true)
  view.setUint32(4, 1, true)
  view.setUint16(8, 1, true)
  view.setUint16(10, 512, true)
  view.setUint32(20, 40, true)
  view.setUint32(24, data.length, true)
  view.setUint32(28, 40, true)
  bytes.set(data, 40)
  return new Blob([bytes])
}

test('aborting a metadata consumer leaves shared directory reads usable', async () => {
  const pack = Promise.withResolvers<Blob>()
  let reads = 0
  const assets = workspaceAssets(() => {
    reads++
    return pack.promise
  })
  const controller = new AbortController()
  const first = planetaryLayerMetadata(assets, 'moon', controller.signal)
  const second = planetaryLayerMetadata(assets, 'moon', new AbortController().signal)
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  const expected = [layer('moon.thorium', 'primary')]
  pack.resolve(directory(expected))
  assert.deepEqual(await second, expected)
  assert.deepEqual(await planetaryLayerMetadata(assets, 'moon', new AbortController().signal), expected)
  assert.equal(reads, 1)
})

test('offline errors propagate and a retry can read the recovered workspace pack', async t => {
  let online = false
  t.mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('Network offline')))
  const assets = workspaceAssets(() => {
    if (!online) throw Error('Missing local data')
    return directory([])
  })
  const signal = new AbortController().signal
  await assert.rejects(planetaryLayerMetadata(assets, 'moon', signal), /offline/i)
  online = true
  assert.deepEqual(await planetaryLayerMetadata(assets, 'moon', signal), [])
})
