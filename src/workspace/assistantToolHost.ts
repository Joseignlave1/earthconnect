import type {
  AssistantToolHost,
  FileKind,
  FocusBody,
  InspectedCell,
  PlanetaryBody,
  Projection,
  RunOutcome,
  ScoreSummary,
  ToolDiagnostic,
} from '../assistant/tools/contract.ts'
import { ToolFailure } from '../assistant/tools/dispatch.ts'
import { sourceVersion } from '../assistant/tools/patch.ts'
import { DEFAULT_SCORE_SHADER } from '../earth-score/custom-shader.ts'
import { canonicalPoint } from '../earth-score/planetaryCoordinates.ts'
import { planetaryShaderMeasurements, type PlanetaryShaderMeasurement } from '../earth-score/planetShaderSchema.ts'
import type { ScoreDistribution } from '../shader-test/score-style.ts'
import { comparisonExamples } from './comparisonExamples.ts'
import type { CellReading, RunSettlement, RunStatus, ShownResult, TopSites } from './earthWorkspaceSession.ts'
import { helloWorldExample } from './helloWorldExample.ts'
import { formatPointCall } from './planetaryPointCache.ts'
import {
  assembleShaderProject,
  findShaderLocation,
  isBuiltInShaderFile,
  resolveShaderFiles,
  selectShaderModule,
  shaderModuleId,
  type ShaderFile,
  type ShaderProject,
} from './shaderProject.ts'

/** What one mounted preview exposes to the assistant; it mirrors the preview's own controls. */
export type PreviewControl = {
  runStatus(): RunStatus
  onRunSettled(listener: (settlement: RunSettlement) => void): () => void
  cancel(): boolean
  shownResult(): ShownResult | null
  topSites(limit: number): TopSites | null
  scoreAt(latitude: number, longitude: number): Promise<number | null>
  readCellAt(latitude: number, longitude: number, signal: AbortSignal): Promise<CellReading | null>
  focus(body: FocusBody): void
  focusLocation?(body: FocusBody, latitude: number, longitude: number): void
  /** Returns the body shown afterwards; plane focuses Earth first. */
  setProjection(projection: Projection): FocusBody
  /** Marks a point on a planetary body without moving the camera. */
  place(body: PlanetaryBody, latitude: number, longitude: number): void
}

/** The workspace operations the host adapts; SharedSkyWorkspace supplies them. */
export type WorkspaceToolDeps = {
  /** The latest project, including edits not yet published to React. */
  project(): ShaderProject
  writeSource(fileId: string, source: string): void
  createFile(name: string, kind: FileKind, source: string): string
  deleteFile?(fileId: string): boolean
  openFile(fileId: string): void
  /** Mounted previews by preview file ID. */
  previews(): ReadonlyMap<string, PreviewControl>
  /** The preview to use when a view tool omits fileId. */
  activePreviewId(): string | undefined
  isPreviewVisible(previewId: string): boolean
  /** Open or reveal the preview of a file, then resolve with its control once it is mounted. */
  showPreview(fileId: string, signal: AbortSignal): Promise<PreviewControl>
  /** Request a run of the preview's current module, like its Run command. */
  runPreview(previewId: string): void
  readPoint(
    point: { body: PlanetaryBody; latitude: number; longitude: number },
    signal: AbortSignal,
  ): Promise<{ measurements: readonly PlanetaryShaderMeasurement[]; partial: boolean }>
}

const exampleIds = new Set([...comparisonExamples, helloWorldExample].map(example => example.id))
const historyLimit = 256

function fileKind(file: ShaderFile): FileKind | 'example' {
  if (exampleIds.has(file.id)) return 'example'
  return file.kind ?? (file.id === 'score' ? 'shader' : 'helper')
}

/** Engine semantics: quantiles include zero scores; an empty map reports zeros. */
export function summarizeScores(
  fileId: string,
  version: string,
  distribution: ScoreDistribution,
  scope?: Pick<ShownResult, 'region' | 'runId'>,
): ScoreSummary {
  const empty = !distribution.valid
  const quantile = (fraction: number) => (empty ? 0 : distribution.quantile(-1, fraction))
  return {
    fileId,
    sourceVersion: version,
    ...(scope && { runId: scope.runId, region: scope.region }),
    validCells: distribution.valid,
    best: empty ? 0 : distribution.best,
    quantiles: { p50: quantile(0.5), p90: quantile(0.9), p99: quantile(0.99), p999: quantile(0.999) },
    cellsAtLeast: {
      '0.5': distribution.atLeast(0.5),
      '0.8': distribution.atLeast(0.8),
      '0.9': distribution.atLeast(0.9),
    },
  }
}

function lineOf(source: string, line: number) {
  return source.replace(/\r\n?/g, '\n').split('\n')[line - 1] ?? ''
}

/** Map assembled-module diagnostics to original files; unlocated ones anchor to the requested file. */
export function mapDiagnostics(
  diagnostics: Extract<RunSettlement, { status: 'error' }>['diagnostics'],
  program: ReturnType<typeof assembleShaderProject>,
  files: readonly ShaderFile[],
  requested: ShaderFile,
): ToolDiagnostic[] {
  return diagnostics.map(diagnostic => {
    const location = diagnostic.line > 0 ? findShaderLocation(program.segments, diagnostic.line) : undefined
    const file = (location && files.find(entry => entry.id === location.fileId)) || requested
    const line = location?.line ?? 1
    return {
      fileId: file.id,
      fileName: file.name,
      line,
      column: location ? Math.max(1, diagnostic.column) : 1,
      severity: diagnostic.severity,
      message: diagnostic.message,
      lineText: lineOf(file.source, line),
    }
  })
}

function settlementOf(control: PreviewControl, runId: number, signal: AbortSignal) {
  return new Promise<RunSettlement>((resolve, reject) => {
    const abort = () => {
      stop()
      signal.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    const stop = control.onRunSettled(settlement => {
      if (settlement.runId !== runId) return
      stop()
      signal.removeEventListener('abort', abort)
      resolve(settlement)
    })
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

type Program = ReturnType<typeof assembleShaderProject>
type Preview = { id: string; control: PreviewControl }

/** AssistantToolHost over the shader project and its mounted previews. */
export class WorkspaceToolHost implements AssistantToolHost {
  // Assembled module source -> file versions, so summaries report the executed file content.
  private readonly history = new Map<string, ReadonlyMap<string, string>>()

  private readonly requests = new WeakMap<AbortSignal, { control: PreviewControl; runId: number }>()
  private readonly deps: WorkspaceToolDeps

  constructor(deps: WorkspaceToolDeps) {
    this.deps = deps
  }

  private files() {
    return resolveShaderFiles(this.deps.project(), DEFAULT_SCORE_SHADER)
  }

  private moduleProgram(all: readonly ShaderFile[], fileId: string): Program {
    const module = selectShaderModule(all, shaderModuleId(fileId, all))
    const program = assembleShaderProject(module)
    this.history.delete(program.source)
    this.history.set(program.source, new Map(module.map(file => [file.id, sourceVersion(file.source)])))
    for (const key of this.history.keys()) {
      if (this.history.size <= historyLimit) break
      this.history.delete(key)
    }
    return program
  }

  /** Remember file versions of every module the previews can run from this project. */
  recordProject(project: ShaderProject) {
    const all = resolveShaderFiles(project, DEFAULT_SCORE_SHADER)
    for (const moduleId of new Set(all.map(file => shaderModuleId(file.id, all)))) this.moduleProgram(all, moduleId)
  }

  private previewFor(fileId: string): Preview | undefined {
    const all = this.files()
    const moduleId = shaderModuleId(fileId, all)
    const previews = this.deps.previews()
    const id = [fileId, moduleId, ...previews.keys()].find(
      candidate => previews.has(candidate) && shaderModuleId(candidate, all) === moduleId,
    )
    const control = id === undefined ? undefined : previews.get(id)
    return id === undefined || !control ? undefined : { id, control }
  }

  private viewPreview(fileId: string | undefined) {
    const previews = this.deps.previews()
    const active = this.deps.activePreviewId()
    const control =
      fileId === undefined
        ? ((active === undefined ? undefined : previews.get(active)) ?? previews.values().next().value)
        : this.previewFor(fileId)?.control
    if (!control) {
      throw new ToolFailure(
        'ENGINE_NOT_READY',
        fileId === undefined
          ? 'No preview is open. Run a shader or open a preview, then retry.'
          : `No preview of ${fileId} is open. Call run_shader for it first, then retry.`,
      )
    }
    return control
  }

  private requireFile(fileId: string) {
    const all = this.files()
    const file = all.find(entry => entry.id === fileId)
    if (!file) throw new ToolFailure('FILE_NOT_FOUND', `File ${fileId} was not found.`, { fileId })
    return { all, file }
  }

  private async openPreview(fileId: string, signal: AbortSignal): Promise<Preview> {
    const found = this.previewFor(fileId)
    if (found && this.deps.isPreviewVisible(found.id)) return found
    const control = await this.deps.showPreview(found?.id ?? fileId, signal)
    return this.previewFor(fileId) ?? { id: fileId, control }
  }

  listFiles() {
    return this.files().map(file => ({
      id: file.id,
      name: file.name,
      kind: fileKind(file),
      closed: Boolean(file.closed),
      source: file.source,
    }))
  }

  readFile(fileId: string) {
    const file = this.files().find(entry => entry.id === fileId)
    return file && { id: file.id, name: file.name, source: file.source }
  }

  writeFile(fileId: string, source: string) {
    this.deps.writeSource(fileId, source)
  }

  createFile(name: string, kind: FileKind, source: string) {
    return { id: this.deps.createFile(name, kind, source) }
  }

  deleteFile(fileId: string) {
    if (!this.deps.deleteFile)
      throw new ToolFailure('NOT_AVAILABLE', 'File deletion is not available in this workspace.')
    if (isBuiltInShaderFile(fileId)) return false
    this.cancelRun(fileId)
    return this.deps.deleteFile(fileId)
  }

  openFile(fileId: string) {
    this.deps.openFile(fileId)
  }

  async runShader(fileId: string, signal: AbortSignal): Promise<RunOutcome> {
    const { all, file } = this.requireFile(fileId)
    const program = this.moduleProgram(all, fileId)
    const version = sourceVersion(file.source)
    const preview = await this.openPreview(fileId, signal)
    signal.throwIfAborted()
    const { source: running, lastRunId } = preview.control.runStatus()
    if (running !== null && running !== program.source) {
      throw new ToolFailure(
        'BUSY',
        'The preview is running a different version of this shader. Wait for it to finish, or call cancel_run first.',
      )
    }
    const runId = running === null ? lastRunId + 1 : lastRunId
    this.requests.set(signal, { control: preview.control, runId })
    const settled = settlementOf(preview.control, runId, signal)
    // An automatic preview of the same source may already be running; await it instead of restarting.
    if (running === null) this.deps.runPreview(preview.id)
    try {
      const settlement = await settled
      if (settlement.source !== program.source) throw new ToolFailure('CANCELLED', 'The requested shader was replaced.')
      return runOutcome(settlement, { fileId, version, control: preview.control }, { all, file, program })
    } catch (error) {
      if (signal.aborted) this.cancelRun(fileId, signal)
      throw error
    } finally {
      this.requests.delete(signal)
    }
  }

  cancelRun(fileId: string, requestSignal?: AbortSignal) {
    if (requestSignal) {
      const request = this.requests.get(requestSignal)
      return request && request.control.runStatus().lastRunId === request.runId ? request.control.cancel() : false
    }
    return this.previewFor(fileId)?.control.cancel() ?? false
  }

  private shownVersion(fileId: string, shown: ShownResult) {
    const known = this.history.get(shown.source)?.get(fileId)
    if (known) return known
    const all = this.files()
    const current = assembleShaderProject(selectShaderModule(all, shaderModuleId(fileId, all)))
    const file = all.find(entry => entry.id === fileId)
    return current.source === shown.source && file ? sourceVersion(file.source) : undefined
  }

  lastSummary(fileId: string) {
    const shown = this.previewFor(fileId)?.control.shownResult()
    const version = shown && this.shownVersion(fileId, shown)
    return shown && version ? summarizeScores(fileId, version, shown.distribution, shown) : undefined
  }

  topSites(fileId: string, limit: number) {
    const ranking = this.previewFor(fileId)?.control.topSites(limit)
    return ranking ? { runId: ranking.runId, region: ranking.region, sites: ranking.sites } : undefined
  }

  async readCell(
    latitude: number,
    longitude: number,
    fields: string[],
    fileId: string | undefined,
    signal: AbortSignal,
  ): Promise<InspectedCell> {
    const control = this.viewPreview(fileId)
    let reading: CellReading | null
    try {
      reading = await control.readCellAt(latitude, longitude, signal)
    } catch (error) {
      signal.throwIfAborted()
      throw new ToolFailure('ENGINE_NOT_READY', `${messageOf(error)} Wait for the Earth data to load, then retry.`)
    }
    const scored = fileId !== undefined && reading && control.shownResult()
    const score = scored ? await control.scoreAt(latitude, longitude) : null
    const values: Readonly<Record<string, number | null>> = reading?.values ?? {}
    return {
      latitude,
      longitude,
      center: reading?.center ?? null,
      score,
      fields: Object.fromEntries(fields.map(field => [field, values[field] ?? null])),
    }
  }

  async samplePoint(body: PlanetaryBody, latitude: number, longitude: number, signal: AbortSignal) {
    const point = canonicalPoint({ body, latitude, longitude })
    let sample: Awaited<ReturnType<WorkspaceToolDeps['readPoint']>>
    try {
      sample = await this.deps.readPoint(point, signal)
    } catch (error) {
      signal.throwIfAborted()
      throw new ToolFailure('SAMPLE_FAILED', `${messageOf(error)} Retry when the planetary data service is available.`)
    }
    return {
      ...point,
      partial: sample.partial,
      wgslCall: formatPointCall(point),
      measurements: planetaryShaderMeasurements({ ...point, ...sample }),
    }
  }

  focus(body: FocusBody, fileId?: string) {
    this.viewPreview(fileId).focus(body)
  }

  focusLocation(body: FocusBody, latitude: number, longitude: number, fileId?: string) {
    const control = this.viewPreview(fileId)
    if (control.focusLocation) control.focusLocation(body, latitude, longitude)
    else control.focus(body)
  }

  setProjection(projection: Projection, fileId?: string) {
    return this.viewPreview(fileId).setProjection(projection)
  }

  placeReferencePoint(body: PlanetaryBody, latitude: number, longitude: number, fileId?: string) {
    this.viewPreview(fileId).place(body, latitude, longitude)
  }
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function runOutcome(
  settlement: RunSettlement,
  run: { fileId: string; version: string; control: PreviewControl },
  context: { all: readonly ShaderFile[]; file: ShaderFile; program: Program },
): RunOutcome {
  if (settlement.status === 'cancelled') {
    throw new ToolFailure('CANCELLED', 'The run was cancelled in the preview. Start it again only when needed.')
  }
  if (settlement.status === 'ok') {
    const shown = run.control.shownResult()
    if (!shown || shown.runId !== settlement.runId) {
      throw new ToolFailure('CANCELLED', 'A newer run replaced this result. Run the shader again if needed.')
    }
    return {
      fileId: run.fileId,
      status: 'ok',
      diagnostics: [],
      partialPlanetaryData: settlement.partial,
      summary: summarizeScores(run.fileId, run.version, shown.distribution, shown),
    }
  }
  if (settlement.failure === 'sample') {
    const reason = settlement.diagnostics.map(item => item.message).join(' ')
    throw new ToolFailure('SAMPLE_FAILED', `${reason} Retry when the planetary data service is available.`)
  }
  return {
    fileId: run.fileId,
    status: settlement.failure === 'shader' ? 'compile_error' : 'runtime_error',
    summary: null,
    diagnostics: mapDiagnostics(settlement.diagnostics, context.program, context.all, context.file),
    partialPlanetaryData: false,
  }
}
