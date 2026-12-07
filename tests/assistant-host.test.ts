import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import type { FileKind } from '../src/assistant/tools/contract.ts'
import type { RunSettlement, ShownResult } from '../src/workspace/earthWorkspaceSession.ts'
import type { PreviewControl, WorkspaceToolDeps } from '../src/workspace/assistantToolHost.ts'
import type { ShaderProject } from '../src/workspace/shaderProject.ts'

const wgsl = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.wgsl?raw')) return nextLoad(url, context)
    return {
      format: 'module',
      source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}`,
      shortCircuit: true,
    }
  },
})
const { WorkspaceToolHost, summarizeScores } = await import('../src/workspace/assistantToolHost.ts')
const { dispatchTool } = await import('../src/assistant/tools/dispatch.ts')
const { sourceVersion } = await import('../src/assistant/tools/patch.ts')
const { ScoreDistribution } = await import('../src/shader-test/score-style.ts')
const { assembleShaderProject, removeProjectFile, resolveShaderFiles, selectShaderModule } = await import(
  '../src/workspace/shaderProject.ts'
)
const { DEFAULT_SCORE_SHADER } = await import('../src/earth-score/custom-shader.ts')
wgsl.deregister()

const SCALE = 65534

function distribution(codes: Record<number, number>) {
  const counts = new Uint32Array(SCALE + 1)
  for (const [code, count] of Object.entries(codes)) counts[Number(code)] = count
  return new ScoreDistribution(counts)
}

class FakePreview implements PreviewControl {
  running: string | null = null
  shown: ShownResult | null = null
  readonly listeners = new Set<(settlement: RunSettlement) => void>()
  readonly log: string[] = []
  runId = 0
  region: ShownResult['region'] = null
  runStatus = () => ({ source: this.running, lastRunId: this.runId })
  start(source: string, region: ShownResult['region'] = null) {
    this.running = source
    this.region = region
    return ++this.runId
  }
  onRunSettled(listener: (settlement: RunSettlement) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  settle(
    outcome:
      | Omit<Extract<RunSettlement, { status: 'ok' }>, 'runId' | 'region'>
      | Omit<Extract<RunSettlement, { status: 'error' }>, 'runId' | 'region'>
      | Omit<Extract<RunSettlement, { status: 'cancelled' }>, 'runId' | 'region'>,
  ) {
    const settlement = { ...outcome, runId: this.runId, region: this.region }
    this.running = null
    if (settlement.status === 'ok')
      this.shown = {
        source: settlement.source,
        runId: settlement.runId,
        region: settlement.region,
        distribution: distribution({ 0: 2, 32767: 1, 65534: 1 }),
        partial: settlement.partial,
      }
    for (const listener of [...this.listeners]) listener(settlement)
  }
  cancel() {
    const active = this.running !== null
    if (this.running !== null) this.settle({ source: this.running, status: 'cancelled' })
    return active
  }
  shownResult = () => this.shown
  topSites = (limit: number) =>
    this.shown && { ...this.shown, sites: [{ latitude: 1, longitude: 2, score: 1 }].slice(0, limit) }
  scoreAt = async () => 0.5
  readCellAt = async (latitude: number) =>
    latitude > 80 ? null : { center: { latitude: 1.0004, longitude: 2 }, values: { slope_mean_deg: 2.5 } as never }
  focus = (body: string) => void this.log.push(`focus ${body}`)
  setProjection = (projection: string) => (this.log.push(`project ${projection}`), 'earth' as const)
  place = (body: string, latitude: number, longitude: number) =>
    void this.log.push(`place ${body} ${latitude} ${longitude}`)
}

function workspace() {
  let project: ShaderProject = {
    activeFileId: 'score',
    files: [
      { id: 'score', name: 'score.wgsl', source: 'fn score(cell: EarthCell) -> f32 {\n  return helper();\n}' },
      { id: 'helper', name: 'helper.wgsl', source: 'fn helper() -> f32 { return 0.5; }', kind: 'helper' },
      { id: 'alt', name: 'alt.wgsl', source: 'fn score(cell: EarthCell) -> f32 { return 1.0; }', kind: 'shader' },
      { id: 'example-hello-world', name: 'hello-world.wgsl', source: null },
    ],
  }
  const previews = new Map<string, FakePreview>()
  const visible = new Set<string>()
  const runs: string[] = []
  const program = (fileId: string) => {
    const files = resolveShaderFiles(project, DEFAULT_SCORE_SHADER)
    return assembleShaderProject(selectShaderModule(files, fileId)).source
  }
  const deps: WorkspaceToolDeps = {
    project: () => project,
    writeSource(fileId, source) {
      project = { ...project, files: project.files.map(file => (file.id === fileId ? { ...file, source } : file)) }
    },
    createFile(name, kind: FileKind, source) {
      project = { activeFileId: name, files: [...project.files, { id: name, name, kind, source }] }
      return name
    },
    deleteFile(fileId) {
      const next = removeProjectFile(project, fileId)
      if (!next) return false
      project = next
      return true
    },
    openFile: fileId => void (project = { ...project, activeFileId: fileId }),
    previews: () => previews,
    activePreviewId: () => [...visible][0],
    isPreviewVisible: id => visible.has(id),
    async showPreview(fileId) {
      const preview = previews.get(fileId) ?? new FakePreview()
      previews.set(fileId, preview)
      visible.add(fileId)
      return preview
    },
    runPreview(previewId) {
      runs.push(previewId)
      const preview = previews.get(previewId)
      preview?.start(program(previewId))
    },
    readPoint: async () => ({ measurements: [], partial: true }),
  }
  return { host: new WorkspaceToolHost(deps), previews, visible, runs, program, project: () => project }
}

test('a run opens the preview, starts it once, and reports the executed file version', async () => {
  const { host, previews, runs, program, project } = workspace()
  const version = sourceVersion(project().files[1].source ?? '')
  const pending = dispatchTool(host, 'run_shader', { fileId: 'helper' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(runs, ['helper'])
  const preview = previews.get('helper')
  assert.ok(preview?.running === program('score'))
  preview.settle({ source: program('score'), status: 'ok', partial: true })
  const result = await pending
  assert.ok(result.ok && result.data.status === 'ok')
  assert.equal(result.data.partialPlanetaryData, true)
  assert.deepEqual(result.data.summary, {
    fileId: 'helper',
    runId: 1,
    region: null,
    sourceVersion: version,
    validCells: 4,
    best: 1,
    quantiles: { p50: 0, p90: 1, p99: 1, p999: 1 },
    cellsAtLeast: { '0.5': 2, '0.8': 1, '0.9': 1 },
  })

  // Editing the helper changes the module, but the shown result still reports the executed version.
  host.recordProject(project())
  const edited = await dispatchTool(host, 'edit_shader', {
    fileId: 'helper',
    baseVersion: version,
    edits: [{ oldText: '0.5', newText: '0.25' }],
  })
  assert.ok(edited.ok)
  const summary = await dispatchTool(host, 'get_score_summary', { fileId: 'helper' })
  assert.ok(summary.ok && summary.data.sourceVersion === version)
})

test('runs join an automatic preview of the same source and report BUSY for another one', async () => {
  const { host, previews, visible, runs, program } = workspace()
  const preview = new FakePreview()
  previews.set('score', preview)
  visible.add('score')
  preview.start(program('score'))
  const joined = dispatchTool(host, 'run_shader', { fileId: 'score' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(runs, [])
  preview.settle({ source: program('score'), status: 'ok', partial: false })
  assert.ok((await joined).ok)

  preview.start('an older edit')
  const busy = await dispatchTool(host, 'run_shader', { fileId: 'score' })
  assert.equal(!busy.ok && busy.error.code, 'BUSY')
  assert.deepEqual(await dispatchTool(host, 'cancel_run', { fileId: 'score' }), { ok: true, data: { cancelled: true } })
  assert.deepEqual(await dispatchTool(host, 'cancel_run', { fileId: 'score' }), {
    ok: true,
    data: { cancelled: false },
  })
})

test('failed runs map diagnostics to original files, and cancellations settle the caller', async () => {
  const { host, previews, program } = workspace()
  const pending = dispatchTool(host, 'run_shader', { fileId: 'score' })
  await new Promise(resolve => setImmediate(resolve))
  const preview = previews.get('score')
  assert.ok(preview)
  preview.settle({
    source: program('score'),
    status: 'error',
    failure: 'shader',
    diagnostics: [
      { line: 4, column: 22, length: 3, severity: 'error', message: 'bad literal' },
      { line: 0, column: 0, length: 0, severity: 'warning', message: 'engine note' },
    ],
  })
  const failed = await pending
  assert.ok(failed.ok && failed.data.status === 'compile_error')
  assert.deepEqual(failed.data.diagnostics, [
    {
      fileId: 'helper',
      fileName: 'helper.wgsl',
      line: 1,
      column: 22,
      severity: 'error',
      message: 'bad literal',
      lineText: 'fn helper() -> f32 { return 0.5; }',
    },
    {
      fileId: 'score',
      fileName: 'score.wgsl',
      line: 1,
      column: 1,
      severity: 'warning',
      message: 'engine note',
      lineText: 'fn score(cell: EarthCell) -> f32 {',
    },
  ])

  const sampling = dispatchTool(host, 'run_shader', { fileId: 'score' })
  await new Promise(resolve => setImmediate(resolve))
  preview.settle({
    source: program('score'),
    status: 'error',
    failure: 'sample',
    diagnostics: [{ line: 2, column: 1, length: 1, severity: 'error', message: 'Mars · 1°, 2°: offline' }],
  })
  const sampleError = await sampling
  assert.equal(!sampleError.ok && sampleError.error.code, 'SAMPLE_FAILED')

  const controller = new AbortController()
  const cancelled = dispatchTool(host, 'run_shader', { fileId: 'score' }, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  const result = await cancelled
  assert.equal(!result.ok && result.error.code, 'CANCELLED')
  assert.equal(preview.running, null)
})

test('summaries, sites, and cells come from the file preview; view tools need one', async () => {
  const { host, previews, visible, program } = workspace()
  assert.equal(
    ((await dispatchTool(host, 'focus_body', { body: 'mars' })) as { error: { code: string } }).error.code,
    'ENGINE_NOT_READY',
  )
  const preview = new FakePreview()
  previews.set('alt', preview)
  visible.add('alt')
  const none = await dispatchTool(host, 'get_score_summary', { fileId: 'alt' })
  assert.equal(!none.ok && none.error.code, 'NO_RESULT')
  preview.start(program('alt'))
  preview.settle({ source: program('alt'), status: 'ok', partial: false })
  const summary = await dispatchTool(host, 'get_score_summary', { fileId: 'alt' })
  assert.ok(summary.ok && summary.data.validCells === 4)
  assert.deepEqual(await dispatchTool(host, 'rank_regions', { fileId: 'alt', limit: 3 }), {
    ok: true,
    data: { fileId: 'alt', runId: 1, region: null, sites: [{ rank: 1, latitude: 1, longitude: 2, score: 1 }] },
  })
  // The score module has no preview, so its sites are not available yet.
  const missing = await dispatchTool(host, 'rank_regions', { fileId: 'score' })
  assert.equal(!missing.ok && missing.error.code, 'NO_RESULT')

  assert.deepEqual(
    await dispatchTool(host, 'inspect_cell', {
      latitude: 1,
      longitude: 2,
      fileId: 'alt',
      fields: ['slope_mean_deg', 'bare_fraction'],
    }),
    {
      ok: true,
      data: {
        latitude: 1,
        longitude: 2,
        center: { latitude: 1, longitude: 2 },
        score: 0.5,
        fields: { slope_mean_deg: 2.5, bare_fraction: null },
      },
    },
  )
  const outside = await dispatchTool(host, 'inspect_cell', { latitude: 85, longitude: 2, fields: ['slope_mean_deg'] })
  assert.deepEqual(outside.ok && outside.data, {
    latitude: 85,
    longitude: 2,
    center: null,
    score: null,
    fields: { slope_mean_deg: null },
  })

  assert.ok((await dispatchTool(host, 'focus_body', { body: 'mars' })).ok)
  assert.ok((await dispatchTool(host, 'set_projection', { projection: 'plane', fileId: 'alt' })).ok)
  assert.ok((await dispatchTool(host, 'place_reference_point', { body: 'moon', latitude: 1, longitude: 2 })).ok)
  assert.deepEqual(preview.log, ['focus mars', 'project plane', 'place moon 1 2'])
})

test('files list kinds and versions, and planetary samples use the exact WGSL point', async () => {
  const { host } = workspace()
  const listed = await dispatchTool(host, 'read_shader_files', {})
  assert.ok(listed.ok)
  const kinds = Object.fromEntries(listed.data.files.map(file => [file.id, 'kind' in file ? file.kind : '']))
  assert.equal(kinds.score, 'shader')
  assert.equal(kinds.helper, 'helper')
  assert.equal(kinds.alt, 'shader')
  assert.equal(kinds['example-hello-world'], 'example')

  const created = await dispatchTool(host, 'create_shader', { name: 'new.wgsl', kind: 'helper' })
  assert.deepEqual(created, { ok: true, data: { fileId: 'new.wgsl', name: 'new.wgsl', version: sourceVersion('') } })

  const sample = await dispatchTool(host, 'sample_planetary_point', {
    body: 'mars',
    latitude: 18.4447,
    longitude: 77.4508,
    fields: ['terrain.slope_1km_deg'],
  })
  assert.ok(sample.ok)
  assert.equal(sample.data.wgslCall, 'mars_point(18.444700241088867, 77.45079803466797)')
  assert.equal(sample.data.partial, true)
  assert.deepEqual(sample.data.measurements, [{ field: 'terrain.slope_1km_deg', value: null, unit: 'degrees' }])
})

test('empty score maps summarize as zeros', () => {
  assert.deepEqual(summarizeScores('f', '00000000', distribution({})), {
    fileId: 'f',
    sourceVersion: '00000000',
    validCells: 0,
    best: 0,
    quantiles: { p50: 0, p90: 0, p99: 0, p999: 0 },
    cellsAtLeast: { '0.5': 0, '0.8': 0, '0.9': 0 },
  })
})

test('delete_shader removes custom files and refuses built-in or missing files', async () => {
  const { host, project } = workspace()
  const builtIn = await dispatchTool(host, 'delete_shader', { fileId: 'score' })
  assert.equal(!builtIn.ok && builtIn.error.code, 'INVALID_ARGUMENTS')

  const example = await dispatchTool(host, 'delete_shader', { fileId: 'example-hello-world' })
  assert.equal(!example.ok && example.error.code, 'INVALID_ARGUMENTS')

  const missing = await dispatchTool(host, 'delete_shader', { fileId: 'nope' })
  assert.equal(!missing.ok && missing.error.code, 'FILE_NOT_FOUND')

  const removed = await dispatchTool(host, 'delete_shader', { fileId: 'alt' })
  assert.deepEqual(removed, { ok: true, data: { fileId: 'alt', name: 'alt.wgsl' } })
  assert.equal(
    project().files.some(file => file.id === 'alt'),
    false,
  )
})

test('a same-source replacement joins by run ID and publishes its region, even with no ranked sites', async () => {
  const { host, previews, visible, program, runs } = workspace()
  const preview = new FakePreview()
  previews.set('score', preview)
  visible.add('score')
  const source = program('score')
  const previous = preview.start(source)
  const region = { south: -10, north: 10, west: 160, east: -160 }
  const runId = preview.start(source, region)
  const joined = dispatchTool(host, 'run_shader', { fileId: 'score' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(runs, [])
  for (const listener of preview.listeners) listener({ source, runId: previous, region: null, status: 'cancelled' })
  assert.equal(preview.listeners.size, 1)
  preview.settle({ source, status: 'ok', partial: false })
  const result = await joined
  assert.ok(result.ok && result.data.status === 'ok')
  assert.equal(result.data.summary.runId, runId)
  assert.deepEqual(result.data.summary.region, region)
  preview.topSites = () => preview.shown && { ...preview.shown, sites: [] }
  assert.deepEqual(await dispatchTool(host, 'rank_regions', { fileId: 'score' }), {
    ok: true,
    data: { fileId: 'score', runId, region, sites: [] },
  })
})

test('aborting a joined run cannot cancel its same-source successor', async () => {
  const { host, previews, visible, program } = workspace()
  const preview = new FakePreview()
  previews.set('score', preview)
  visible.add('score')
  const source = program('score')
  preview.start(source)
  const controller = new AbortController()
  const joined = dispatchTool(host, 'run_shader', { fileId: 'score' }, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  preview.start(source, { south: 10, north: 20, west: 30, east: 40 })
  controller.abort()
  assert.equal((await joined).ok, false)
  assert.equal(preview.running, source)
})
