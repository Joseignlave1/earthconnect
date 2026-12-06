import { strict as assert } from 'node:assert'
import test from 'node:test'
import type {
  AssistantToolHost,
  FileKind,
  InspectedCell,
  RunOutcome,
  ScoredSite,
  ScoreSummary,
  ToolDiagnostic,
} from '../src/assistant/tools/contract.ts'
import { TOOL_LIMITS } from '../src/assistant/tools/contract.ts'
import { dispatchTool, limitDiagnostics, ToolFailure } from '../src/assistant/tools/dispatch.ts'
import { sourceVersion } from '../src/assistant/tools/patch.ts'
import { DEFAULT_SCORE_SHADER } from '../src/earth-score/custom-shader.ts'

type FakeFile = { id: string; name: string; kind: FileKind | 'example'; closed: boolean; source: string }

const summary: ScoreSummary = {
  fileId: 'score',
  sourceVersion: '00000000',
  validCells: 31881940,
  best: 0.99812,
  quantiles: { p50: 0.04111, p90: 0.43149, p99: 0.87749, p999: 0.97111 },
  cellsAtLeast: { '0.5': 2200000, '0.8': 620000, '0.9': 180000 },
}

function fakeHost(overrides: Partial<AssistantToolHost> = {}) {
  const files: FakeFile[] = [
    {
      id: 'score',
      name: 'score.wgsl',
      kind: 'shader',
      closed: false,
      source: 'fn score(cell: EarthCell) -> f32 {\n  return 0.0;\n}',
    },
    { id: 'hello', name: 'hello.wgsl', kind: 'example', closed: true, source: 'a\r\nb\rc\n' },
  ]
  const calls: string[] = []
  const host: AssistantToolHost = {
    listFiles: () => files.map(file => ({ ...file })),
    readFile: id => files.find(file => file.id === id),
    writeFile(id, source) {
      calls.push(`write ${id}`)
      const file = files.find(entry => entry.id === id)
      if (file) file.source = source
    },
    createFile(name, kind, source) {
      const id = `created-${files.length}`
      files.push({ id, name, kind, closed: false, source })
      calls.push(`create ${name} ${kind}`)
      return { id }
    },
    openFile: id => calls.push(`open ${id}`),
    runShader: async () => ({ fileId: 'score', status: 'ok', diagnostics: [], partialPlanetaryData: false, summary }),
    cancelRun: id => (calls.push(`cancel ${id}`), true),
    lastSummary: id => (id === 'score' ? summary : undefined),
    samplePoint: async (body, latitude, longitude) => ({
      body,
      latitude,
      longitude,
      partial: false,
      wgslCall: `${body}_point(${latitude}, ${longitude})`,
      measurements: [
        { field: 'terrain.slope_1km_deg', value: 2.43149, unit: 'degrees' },
        { field: 'terrain.elevation_m', value: -1e20, unit: 'm' },
      ],
    }),
    focus: (body, fileId) => calls.push(`focus ${body} ${fileId}`),
    setProjection: projection => (projection === 'plane' ? 'earth' : 'mars'),
    placeReferencePoint: (body, latitude, longitude) => calls.push(`place ${body} ${latitude} ${longitude}`),
    ...overrides,
  }
  return { host, files, calls }
}

test('reading lists versions and line counts, and caps long sources', async () => {
  const { host, files } = fakeHost()
  const listed = await dispatchTool(host, 'read_shader_files', {})
  assert.ok(listed.ok)
  assert.deepEqual(listed.data.files[1], {
    id: 'hello',
    name: 'hello.wgsl',
    kind: 'example',
    closed: true,
    lineCount: 4,
    version: sourceVersion('a\r\nb\rc\n'),
  })

  files[0].source = 'x'.repeat(TOOL_LIMITS.maxSourceChars + 5)
  const read = await dispatchTool(host, 'read_shader_files', { fileIds: ['score', 'score'] })
  assert.ok(read.ok)
  // The whole source exceeds the response budget, so the files array is trimmed.
  assert.deepEqual(read.data, { files: [], truncated: true })

  const missing = await dispatchTool(host, 'read_shader_files', { fileIds: ['nope'] })
  assert.deepEqual(missing, {
    ok: false,
    error: {
      code: 'FILE_NOT_FOUND',
      message: 'File nope was not found. Call read_shader_files to list the current file IDs.',
      details: { fileId: 'nope' },
    },
  })
})

test('editing checks the version, applies patches atomically, and writes once', async () => {
  const { host, files, calls } = fakeHost()
  const baseVersion = sourceVersion(files[0].source)
  const conflict = await dispatchTool(host, 'edit_shader', {
    fileId: 'score',
    baseVersion: 'ffffffff',
    edits: [{ oldText: 'return 0.0;', newText: 'return 1.0;' }],
  })
  assert.equal(!conflict.ok && conflict.error.code, 'VERSION_CONFLICT')
  assert.deepEqual(!conflict.ok && conflict.error.details, { currentVersion: baseVersion })

  const ambiguous = await dispatchTool(host, 'edit_shader', {
    fileId: 'score',
    baseVersion,
    edits: [
      { oldText: 'return 0.0;', newText: 'return 1.0;' },
      { oldText: ' ', newText: '' },
    ],
  })
  assert.equal(!ambiguous.ok && ambiguous.error.code, 'PATCH_AMBIGUOUS')
  assert.deepEqual(calls, [])

  const edited = await dispatchTool(host, 'edit_shader', {
    fileId: 'score',
    baseVersion,
    edits: [{ oldText: 'return 0.0;', newText: 'return 1.0;' }],
  })
  assert.deepEqual(edited, {
    ok: true,
    data: {
      fileId: 'score',
      version: sourceVersion(files[0].source),
      lineCount: 3,
      changedLines: { start: 2, end: 2 },
    },
  })
  assert.match(files[0].source, /return 1\.0;/)
  assert.deepEqual(calls, ['write score'])
})

test('creating rejects names taken ignoring case and supplies default sources', async () => {
  const { host, files } = fakeHost()
  const taken = await dispatchTool(host, 'create_shader', { name: 'SCORE.wgsl' })
  assert.equal(!taken.ok && taken.error.code, 'NAME_TAKEN')

  const shader = await dispatchTool(host, 'create_shader', { name: 'jezero.wgsl' })
  assert.deepEqual(shader, {
    ok: true,
    data: { fileId: 'created-2', name: 'jezero.wgsl', version: sourceVersion(DEFAULT_SCORE_SHADER) },
  })
  const helper = await dispatchTool(host, 'create_shader', { name: 'util.wgsl', kind: 'helper', source: '' })
  assert.ok(helper.ok)
  assert.deepEqual(
    files.slice(2).map(({ kind, source }) => ({ kind, source })),
    [
      { kind: 'shader', source: DEFAULT_SCORE_SHADER },
      { kind: 'helper', source: '' },
    ],
  )
})

test('runs round summaries, limit diagnostics, and map timeouts and cancellation', async () => {
  const { host } = fakeHost()
  const run = await dispatchTool(host, 'run_shader', { fileId: 'score' })
  assert.ok(run.ok && run.data.status === 'ok')
  assert.deepEqual(run.data.summary.quantiles, { p50: 0.041, p90: 0.431, p99: 0.877, p999: 0.971 })
  assert.equal(run.data.summary.best, 0.998)

  const diagnostic = (severity: ToolDiagnostic['severity'], line: number): ToolDiagnostic => ({
    fileId: 'score',
    fileName: 'score.wgsl',
    line,
    column: 0,
    severity,
    message: 'm',
    lineText: 'y'.repeat(300),
  })
  const many = [diagnostic('warning', 1), ...Array.from({ length: 25 }, (_, index) => diagnostic('error', index + 2))]
  const limited = limitDiagnostics(many)
  assert.equal(limited.diagnostics.length, TOOL_LIMITS.maxDiagnostics)
  assert.ok(limited.truncated)
  assert.ok(limited.diagnostics.every(item => item.severity === 'error' && item.column === 1))
  assert.equal(limited.diagnostics[0].lineText.length, 200)

  const failing = fakeHost({
    runShader: async (): Promise<RunOutcome> => ({
      fileId: 'score',
      status: 'compile_error',
      summary: null,
      diagnostics: [diagnostic('error', 3)],
      partialPlanetaryData: false,
    }),
  })
  const compileError = await dispatchTool(failing.host, 'run_shader', { fileId: 'score' })
  assert.ok(compileError.ok && compileError.data.status === 'compile_error' && compileError.data.summary === null)

  const hanging = fakeHost({ runShader: () => new Promise<RunOutcome>(() => undefined) })
  const controller = new AbortController()
  const cancelled = dispatchTool(hanging.host, 'run_shader', { fileId: 'score' }, controller.signal)
  controller.abort()
  assert.equal(((await cancelled) as { error: { code: string } }).error.code, 'CANCELLED')

  const busy = fakeHost({
    runShader: () => Promise.reject(new ToolFailure('BUSY', 'The preview is running another shader.')),
  })
  const occupied = await dispatchTool(busy.host, 'run_shader', { fileId: 'score' })
  assert.deepEqual(occupied, { ok: false, error: { code: 'BUSY', message: 'The preview is running another shader.' } })
})

test('a run that exceeds the time limit is cancelled and reported as TIMEOUT', async () => {
  const { host, calls } = fakeHost({
    runShader: (_fileId, signal) =>
      new Promise<RunOutcome>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  })
  const original = AbortSignal.timeout
  AbortSignal.timeout = () => AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
  try {
    const result = await dispatchTool(host, 'run_shader', { fileId: 'score' })
    assert.equal(!result.ok && result.error.code, 'TIMEOUT')
    assert.deepEqual(calls, ['cancel score'])
  } finally {
    AbortSignal.timeout = original
  }
})

test('summaries and staged tools report NO_RESULT and NOT_AVAILABLE', async () => {
  const { host } = fakeHost()
  const none = await dispatchTool(host, 'get_score_summary', { fileId: 'hello' })
  assert.equal(!none.ok && none.error.code, 'NO_RESULT')
  for (const [name, input] of [
    ['rank_regions', { fileId: 'score' }],
    ['inspect_cell', { latitude: 1, longitude: 2 }],
    ['compare_region', { name: 'Atacama', bounds: { south: -27, west: -71, north: -22, east: -67 }, fileId: 'score' }],
  ] as const) {
    const result = await dispatchTool(host, name, input)
    assert.equal(!result.ok && result.error.code, 'NOT_AVAILABLE', name)
  }
})

test('ranked sites and inspected cells are ranked, rounded, and filtered', async () => {
  const sites: ScoredSite[] = [
    { latitude: -26.27712, longitude: 15.55891, score: 0.99812 },
    { latitude: 30.4, longitude: 58.2, score: 0.991 },
  ]
  let readArgs: unknown[] = []
  const { host } = fakeHost({
    topSites: (fileId, limit) => (fileId === 'score' ? sites.slice(0, limit) : undefined),
    readCell: async (...args): Promise<InspectedCell> => {
      readArgs = args.slice(0, 4)
      return {
        latitude: -26.28,
        longitude: 15.55,
        center: { latitude: -26.27712, longitude: 15.55891 },
        score: 0.99812,
        fields: { slope_mean_deg: 2.43149, terrain_valid_fraction: null },
      }
    },
  })
  assert.deepEqual(await dispatchTool(host, 'rank_regions', { fileId: 'score', limit: 1 }), {
    ok: true,
    data: { fileId: 'score', sites: [{ rank: 1, latitude: -26.277, longitude: 15.559, score: 0.998 }] },
  })
  const unrun = await dispatchTool(host, 'rank_regions', { fileId: 'hello' })
  assert.equal(!unrun.ok && unrun.error.code, 'NO_RESULT')

  const fields = ['slope_mean_deg', 'terrain_valid_fraction']
  assert.deepEqual(
    await dispatchTool(host, 'inspect_cell', { latitude: -26.28, longitude: 15.55, fields, fileId: 'score' }),
    {
      ok: true,
      data: {
        latitude: -26.28,
        longitude: 15.55,
        center: { latitude: -26.277, longitude: 15.559 },
        score: 0.998,
        fields: { slope_mean_deg: 2.431, terrain_valid_fraction: null },
      },
    },
  )
  assert.deepEqual(readArgs, [-26.28, 15.55, fields, 'score'])
  const unknown = await dispatchTool(host, 'inspect_cell', { latitude: 0, longitude: 0, fields: ['nope'] })
  assert.equal(!unknown.ok && unknown.error.code, 'INVALID_ARGUMENTS')
  const missingFile = await dispatchTool(host, 'inspect_cell', { latitude: 0, longitude: 0, fileId: 'nope' })
  assert.equal(!missingFile.ok && missingFile.error.code, 'FILE_NOT_FOUND')
})

test('planetary samples keep exact calls and filter fields; view tools report results', async () => {
  const { host, calls } = fakeHost()
  const sample = await dispatchTool(host, 'sample_planetary_point', {
    body: 'mars',
    latitude: 18.4447,
    longitude: 77.4508,
    fields: ['terrain.slope_1km_deg'],
  })
  assert.deepEqual(sample, {
    ok: true,
    data: {
      body: 'mars',
      latitude: 18.445,
      longitude: 77.451,
      partial: false,
      wgslCall: 'mars_point(18.4447, 77.4508)',
      measurements: [{ field: 'terrain.slope_1km_deg', value: 2.431, unit: 'degrees' }],
    },
  })
  const all = await dispatchTool(host, 'sample_planetary_point', { body: 'mars', latitude: 0, longitude: 0 })
  assert.ok(all.ok)
  assert.deepEqual(
    all.data.measurements.map(item => item.value),
    [2.431, null],
  )

  assert.deepEqual(await dispatchTool(host, 'set_projection', { projection: 'plane' }), {
    ok: true,
    data: { projection: 'plane', body: 'earth' },
  })
  assert.deepEqual(await dispatchTool(host, 'focus_body', { body: 'moon', fileId: 'score' }), {
    ok: true,
    data: { body: 'moon' },
  })
  assert.deepEqual(
    await dispatchTool(host, 'place_reference_point', { body: 'mars', latitude: 18.4447, longitude: 77.4508 }),
    {
      ok: true,
      data: {
        body: 'mars',
        latitude: 18.445,
        longitude: 77.451,
        wgslCall: 'mars_point(18.444700241088867, 77.45079803466797)',
      },
    },
  )
  assert.deepEqual(await dispatchTool(host, 'cancel_run', { fileId: 'score' }), { ok: true, data: { cancelled: true } })
  assert.deepEqual(calls, ['focus moon score', 'place mars 18.4447 77.4508', 'cancel score'])
})

test('invalid input, host exceptions, and cancelled calls become tool errors', async () => {
  const { host } = fakeHost({
    focus: () => {
      throw new Error('renderer exploded')
    },
  })
  const invalid = await dispatchTool(host, 'focus_body', { body: 'venus' })
  assert.equal(!invalid.ok && invalid.error.code, 'INVALID_ARGUMENTS')
  const unknown = await dispatchTool(host, 'delete_everything', {})
  assert.equal(!unknown.ok && unknown.error.code, 'INVALID_ARGUMENTS')
  const internal = await dispatchTool(host, 'focus_body', { body: 'earth' })
  assert.deepEqual(internal, {
    ok: false,
    error: {
      code: 'INTERNAL',
      message: 'focus_body failed in the workspace: renderer exploded. Report this failure to the user.',
    },
  })
  const cancelled = await dispatchTool(host, 'get_wgsl_reference', {}, AbortSignal.abort())
  assert.equal(!cancelled.ok && cancelled.error.code, 'CANCELLED')
  const reference = await dispatchTool(host, 'get_wgsl_reference', {})
  assert.ok(reference.ok && reference.data.reference.includes('fn score(cell: EarthCell)'))
})
