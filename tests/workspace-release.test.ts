import { strict as assert } from 'node:assert'
import test, { type TestContext } from 'node:test'
import { parseRelease } from '../src/workspace/workspaceRelease.ts'

const runtimePaths = [
  'textures/earth-terrain.bin',
  'textures/moon-terrain.bin',
  'textures/mars-terrain.bin',
  'textures/nasa-deep-star-map.avif',
  'compute-data/world/manifest.json',
  'compute-data/world/chunk-00.zst',
]

function asset(path: string, index: number, bytes = 100 + index) {
  const sha256 = index.toString(16).padStart(64, '0')
  const dot = path.lastIndexOf('.')
  const prefix = path.startsWith('compute-data/world/') ? '' : 'assets/'
  return {
    key: `${prefix}${path.slice(0, dot)}-${sha256}${path.slice(dot)}`,
    sha256,
    bytes,
    contentType: 'application/octet-stream',
  }
}

function release(extraPaths: readonly string[] = []) {
  const paths = [...runtimePaths, ...extraPaths]
  const assets = Object.fromEntries(paths.map((path, index) => [path, asset(path, index + 1)]))
  const score = assets['compute-data/world/manifest.json']
  return {
    format: 'earth-connect-assets-v1',
    assets,
    scoreManifest: { key: score.key, sha256: score.sha256, bytes: score.bytes },
    runtimeFileCount: paths.length,
    runtimeBytes: Object.values(assets).reduce((total, item) => total + item.bytes, 0),
  }
}

function captureWarnings(t: TestContext) {
  const warnings: string[] = []
  t.mock.method(console, 'warn', (message: string) => void warnings.push(message))
  return warnings
}

test('files a newer release adds are skipped with a warning instead of stopping the workspace', t => {
  const warnings = captureWarnings(t)
  const planetary = ['compute-data/planetary/mars-1km.ecp1', 'compute-data/planetary/moon-1km.ecp1']
  const parsed = parseRelease(release(planetary), 'etag')
  assert.deepEqual(Object.keys(parsed.files).sort(), [...runtimePaths].sort())
  assert.equal(
    parsed.bytes,
    runtimePaths.reduce((total, _, index) => total + 101 + index, 0),
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /compute-data\/planetary\/mars-1km\.ecp1, compute-data\/planetary\/moon-1km\.ecp1/)
})

test('known legacy files are skipped silently', t => {
  const warnings = captureWarnings(t)
  const parsed = parseRelease(release(['textures/moon-albedo.webp']), null)
  assert.ok(!('textures/moon-albedo.webp' in parsed.files))
  assert.deepEqual(warnings, [])
})

test('skipped files still need valid metadata and consistent totals', t => {
  captureWarnings(t)
  const badKey = release(['compute-data/planetary/mars-1km.ecp1'])
  badKey.assets['compute-data/planetary/mars-1km.ecp1'].key = 'elsewhere/mars.ecp1'
  assert.throws(() => parseRelease(badKey, null), /Invalid Earth data URL for compute-data\/planetary\/mars-1km\.ecp1/)

  const badTotals = release(['compute-data/planetary/mars-1km.ecp1'])
  badTotals.runtimeBytes -= 1
  assert.throws(() => parseRelease(badTotals, null), /inconsistent file totals/)

  const missing = release()
  delete (missing.assets as Record<string, unknown>)['textures/earth-terrain.bin']
  assert.throws(() => parseRelease(missing, null), /missing required files/)
})
