import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import type { ShaderProject, ShaderProjectStorage } from '../src/workspace/shaderProject.ts'
import { flushWgslLanguageChanges, startWgslLanguageServer } from '../src/workspace/wgslLanguageServer.ts'

const analyzerUrl =
  'data:text/javascript,' +
  encodeURIComponent(`
  export const messages = []
  export class WgslAnalyzerServer {
    static async start() { return new WgslAnalyzerServer() }
    rootUri = 'file:///workspace'
    uriOf(file) { return this.rootUri + '/' + file }
    onMessage(receive) {
      this.receive = receive
      return { dispose() {} }
    }
    sendMessage(message) {
      messages.push(message)
      if (message.id === undefined) return
      const result = message.method === 'wgsl-analyzer/viewSyntaxTree' ? 'tree' : null
      queueMicrotask(() => this.receive({ id: message.id, result }))
    }
    dispose() {}
  }
`)

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'wgsl-analyzer-web') return { url: analyzerUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.endsWith('.wgsl?raw')) return nextLoad(url, context)
    return {
      format: 'module',
      source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}`,
      shortCircuit: true,
    }
  },
})
const { createShaderProjectAutosave, createShaderPreviewQueue, shaderModulePrograms } = await import(
  '../src/workspace/shaderProject.ts'
)
const {
  messages,
}: {
  messages: { method: string; params?: { contentChanges?: { text: string }[] } }[]
} = await import(analyzerUrl)
test.after(() => hooks.deregister())

function project(source: string): ShaderProject {
  return { activeFileId: 'score', files: [{ id: 'score', name: 'score.wgsl', source }] }
}

test('autosave writes only the latest snapshot after typing and flushes on demand', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const saved: ShaderProject[] = []
  const storage: ShaderProjectStorage = {
    async load() {
      return null
    },
    async save(snapshot) {
      saved.push(snapshot)
    },
  }
  const autosave = createShaderProjectAutosave(storage, 50)
  autosave.schedule(project('a'))
  t.mock.timers.tick(30)
  autosave.schedule(project('ab'))
  t.mock.timers.tick(30)
  await Promise.resolve()
  assert.deepEqual(saved, [])
  t.mock.timers.tick(20)
  await Promise.resolve()
  assert.deepEqual(saved, [project('ab')])

  autosave.schedule(project('abc'))
  await autosave.flush()
  assert.deepEqual(saved, [project('ab'), project('abc')])
})

test('page exit checkpoints the newest edit while an older IndexedDB write is in flight', async t => {
  let fallback: string | null = null
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      setItem(_key: string, value: string) {
        fallback = value
      },
      removeItem() {
        fallback = null
      },
    },
  })
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const firstWrite = Promise.withResolvers<void>()
  const saved: ShaderProject[] = []
  const storage: ShaderProjectStorage = {
    async load() {
      return null
    },
    async save(snapshot) {
      saved.push(snapshot)
      if (saved.length === 1) await firstWrite.promise
      else assert.ok(fallback?.includes('newest'))
    },
  }
  const autosave = createShaderProjectAutosave(storage)
  autosave.schedule(project('old'))
  const firstFlush = autosave.flush()
  await Promise.resolve()
  autosave.schedule(project('intermediate'))
  autosave.schedule(project('newest'))
  const exitFlush = autosave.flushOnExit()
  firstWrite.resolve()
  assert.deepEqual(JSON.parse(fallback ?? 'null'), { ...project('newest'), fallbackPending: true })
  assert.deepEqual(saved, [project('old')])
  await Promise.all([firstFlush, exitFlush])
  assert.deepEqual(saved, [project('old'), project('newest')])
  assert.equal(fallback, null)
})

test('parked previews launch only the latest source on reveal', () => {
  const preview = createShaderPreviewQueue()
  assert.deepEqual(preview('initial', undefined, false, false), { cancel: false })
  assert.deepEqual(preview('next', { id: 1 }, false, false), { cancel: false })
  assert.deepEqual(preview('latest', { id: 1 }, false, false), { cancel: false })
  assert.deepEqual(preview('latest', { id: 1 }, true, false), { source: 'latest' })
  assert.deepEqual(preview('latest', { id: 1 }, true, false), {})
  assert.deepEqual(preview('latest', { id: 2 }, true, false), { source: 'latest' })
})

test('parking interrupts an active score and preserves a completed score', () => {
  const preview = createShaderPreviewQueue()
  assert.deepEqual(preview('source', undefined, true, false), { source: 'source' })
  assert.deepEqual(preview('source', undefined, false, true), { cancel: true })
  assert.deepEqual(preview('source', undefined, true, false), { source: 'source' })
  assert.deepEqual(preview('source', undefined, false, false), { cancel: false })
  assert.deepEqual(preview('source', undefined, true, false), {})
})

test('applying, changing and clearing a region reruns only its preview', () => {
  const first = createShaderPreviewQueue()
  const second = createShaderPreviewQueue()
  const source = 'fn score(cell: EarthCell) -> f32 { return 1.0; }'
  const region = { south: -20, north: 20, west: 160, east: -160 }
  assert.deepEqual(first(source, undefined, true, false), { source })
  assert.deepEqual(second(source, undefined, true, false), { source })
  assert.deepEqual(first(source, undefined, true, false, region), { source })
  assert.deepEqual(first(source, undefined, true, true, { ...region }), {})
  assert.deepEqual(second(source, undefined, true, false), {})
  assert.deepEqual(first(source, undefined, true, true, { ...region, south: -30 }), { source })
  assert.deepEqual(first(source, undefined, true, true, null), { source })
  assert.deepEqual(first(source, undefined, true, false), {})
})

test('a hidden preview resumes with its latest requested region', () => {
  const preview = createShaderPreviewQueue()
  const region = { south: -20, north: 20, west: 160, east: -160 }
  assert.deepEqual(preview('source', undefined, true, false, region), { source: 'source' })
  assert.deepEqual(preview('source', undefined, false, true, region), { cancel: true })
  assert.deepEqual(preview('source', undefined, false, false, null), { cancel: false })
  assert.deepEqual(preview('source', undefined, true, false, null), { source: 'source' })
  assert.deepEqual(preview('source', undefined, true, false, null), {})
})

test('a preview and its helper reuse the same assembled module for a snapshot', () => {
  const files = [
    { id: 'score', name: 'score.wgsl', source: 'query' },
    { id: 'helper', name: 'helper.wgsl', source: 'helper' },
    { id: 'other', name: 'other.wgsl', source: 'other', kind: 'shader' as const },
  ]
  const programFor = shaderModulePrograms(files)
  assert.equal(programFor('helper'), programFor('score'))
  assert.equal(programFor('score').source, 'query\nhelper')
  assert.equal(programFor('other').source, 'other')
})

test('full-source language updates coalesce and flush before interactive requests and Run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const server = await startWgslLanguageServer(
    () => 'initial',
    () => undefined,
    assert.fail,
    new AbortController().signal,
  )
  t.after(server.dispose)
  const changes = () =>
    messages
      .filter(message => message.method === 'textDocument/didChange')
      .map(message => message.params?.contentChanges?.[0]?.text)
  const position = { line: 0, character: 0 }

  server.change('n')
  server.change('ne')
  server.change('new')
  assert.deepEqual(changes(), [])
  t.mock.timers.tick(120)
  assert.deepEqual(changes(), ['new'])

  const requests = [
    ['completion', server.complete],
    ['hover', server.hover],
    ['signatureHelp', server.signatureHelp],
  ] as const
  for (const [method, request] of requests) {
    server.change(method + ' draft')
    server.change(method)
    await request(position)
    assert.equal(changes().at(-1), method)
    assert.deepEqual(
      messages.slice(-2).map(message => message.method),
      ['textDocument/didChange', 'textDocument/' + method],
    )
  }
  server.change('run draft')
  server.change('run')
  flushWgslLanguageChanges()
  server.change('reverted edit')
  server.change('run')
  t.mock.timers.tick(120)
  assert.deepEqual(changes(), ['new', 'completion', 'hover', 'signatureHelp', 'run'])
  server.change('unmount edit')
  server.dispose()
  t.mock.timers.tick(120)
  assert.equal(changes().at(-1), 'run')
})

test('repeat planetary analyses reuse cached analyzer syntax trees by source', async t => {
  const server = await startWgslLanguageServer(() => 'initial', null, assert.fail, new AbortController().signal)
  t.after(server.dispose)
  const first = messages.length
  await server.syntaxTreeFor('moon_point(0, 0)')
  await server.syntaxTreeFor('moon_point(1, 1)')
  await server.syntaxTreeFor('moon_point(0, 0)')
  const requests = messages.slice(first).filter(message => message.method === 'wgsl-analyzer/viewSyntaxTree')
  assert.equal(requests.length, 2)
})

test('session publication, retries and device recovery preserve exact run provenance', async t => {
  // Substitute the browser renderer and analyzer at the module boundary. The session,
  // score publication and cancellation paths run normally with a controllable GPU lease.
  const { transpileModule, ScriptTarget, ModuleKind } = await import('typescript')
  const sessionUrl = new URL('../src/workspace/earthWorkspaceSession.ts', import.meta.url).href
  const stubs = new Map([
    ['../shader-test/renderer.ts', 'export const SurfaceRenderer = {create: async canvas => canvas.surface}'],
    ['./solarScene.ts', 'export const SolarScene = {}'],
    [
      './earthWorkspaceResources.ts',
      'export function createEarthWorkspaceResources() { throw Error("missing test resources") }',
    ],
    [
      './planetaryShaderAnalysis.ts',
      `export class PlanetaryAnalysisError extends Error {}
      export const analyzePlanetaryShader = () => [{body:'moon', latitude:1, longitude:2, line:1, column:1, length:0, offset:0, endOffset:0}]`,
    ],
  ])
  const browserModules = registerHooks({
    resolve(specifier, context, nextResolve) {
      const source = context.parentURL === sessionUrl && stubs.get(specifier)
      return source
        ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
        : nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url !== sessionUrl) return nextLoad(url, context)
      return {
        format: 'module',
        source:
          'import.meta.env = {};\n' +
          transpileModule(readFileSync(new URL(url), 'utf8'), {
            compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ESNext },
          }).outputText,
        shortCircuit: true,
      }
    },
  })
  t.after(() => browserModules.deregister())
  const { EarthWorkspaceSession } = await import('../src/workspace/earthWorkspaceSession.ts')
  const surface = {
    computeDevice: {} as object | null,
    scoreBankConfig: {},
    setProjection() {},
    focusSolarBody() {},
    setSharedComputedScores() {},
    topScoreSites() {
      return []
    },
    destroy() {},
  }
  const canvas = Object.assign(new EventTarget(), { surface, dataset: {} })
  const state: Partial<import('../src/workspace/earthWorkspaceSession.ts').WorkspaceState> = {}
  let fail = false
  const receivedRegions: unknown[] = []
  const data = { computed: { layout: {}, peaks: [] }, distribution: {} }
  let nextLease = Promise.resolve({ data, release() {} })
  const resources = {
    acquireWorld: (device: object) => ({
      device,
      release() {},
      loading: Promise.resolve({}),
      acquireScore(source: string, config: unknown, signal: AbortSignal, points: unknown, region: unknown) {
        receivedRegions.push(region)
        if (fail) throw new Error('Failed rerun')
        return nextLease
      },
    }),
    readPoint: async () => ({ measurements: [], partial: true, cached: false }),
  }
  const session = new EarthWorkspaceSession(
    canvas as never,
    { scoreDataset: {} } as never,
    resources as never,
    { latitude: 0, longitude: 0 },
    changes => Object.assign(state, changes),
    () => {},
  )
  t.after(() => session.dispose())
  const settlements: import('../src/workspace/earthWorkspaceSession.ts').RunSettlement[] = []
  session.onRunSettled(result => settlements.push(result))
  session.start()
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const source = 'fn score(c: EarthCell) -> f32 {return 1.0;}'
  const region = { south: -30, north: 30, west: 160, east: -160 }
  const first = session.runShader(source)
  const second = session.runShader(source, region)
  assert.equal(second, first + 1)
  await tick()
  assert.deepEqual(
    settlements.map(({ runId, status }) => [runId, status]),
    [
      [first, 'cancelled'],
      [second, 'ok'],
    ],
  )
  assert.equal(state.lastRunId, second)
  assert.deepEqual(state.shownRegion, region)
  assert.deepEqual(state.planetarySamples, [
    { body: 'moon', latitude: 1, longitude: 2, measurements: [], partial: true },
  ])
  assert.equal(session.shownResult()?.runId, second)
  assert.equal(session.topSites(3)?.runId, second)
  assert.deepEqual(receivedRegions, [region])
  fail = true
  const failed = session.runShader(source, region)
  await tick()
  assert.equal(state.lastRunId, failed)
  assert.equal(settlements.at(-1)?.status, 'error')
  assert.equal(state.exportSnapshot?.runId, second)
  assert.deepEqual(state.exportSnapshot?.region, region)
  fail = false
  const pending = Promise.withResolvers<Awaited<typeof nextLease>>()
  nextLease = pending.promise
  const recovering = session.runShader(source, region)
  await tick()
  surface.computeDevice = null
  canvas.dispatchEvent(new Event('computedevicechange'))
  assert.equal(state.shaderActive, false)
  assert.equal(state.shaderPartial, false)
  assert.equal(state.shownRegion, null)
  assert.equal(state.planetarySamples, undefined)
  assert.equal(session.shownResult(), null)
  assert.equal(session.topSites(1), null)
  nextLease = Promise.resolve({ data, release() {} })
  surface.computeDevice = {}
  canvas.dispatchEvent(new Event('computedevicechange'))
  let released = 0
  pending.resolve({
    data,
    release() {
      released++
    },
  })
  await tick()
  assert.equal(released, 1)
  assert.equal(state.exportSnapshot?.runId, recovering)
  assert.deepEqual(
    settlements.filter(result => result.runId === recovering).map(result => result.status),
    ['ok'],
  )
})
