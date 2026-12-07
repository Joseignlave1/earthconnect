import { raceAbort } from '../earth-score/abort.ts'
import { canonicalPoint } from '../earth-score/planetaryCoordinates.ts'
import {
  freezePlanetaryShaderPoint,
  type EarthCellValues,
  type PlanetaryShaderData,
  type PlanetaryShaderSample,
} from '../earth-score/index.ts'
import { ScoreShaderError } from '../earth-score/custom-shader.ts'
import { friendlyApiError, type SampleResult } from '../earthIndexApi.ts'
import type { BodyId } from '../explorerData.ts'
import { topScoreSites, type ScoreSite } from '../shader-test/computed-score-layout.ts'
import type { ScoreDistribution } from '../shader-test/score-style.ts'
import { SurfaceRenderer } from '../shader-test/renderer.ts'
import { scoreManifestUrl, type WorkspaceAssets } from './workspaceAssets.ts'
import type { SolarFocus } from './solarCamera.ts'
import { SolarScene } from './solarScene.ts'
import { coordinatesValid, pointKey } from './planetaryPointCache.ts'
import { createEarthWorkspaceResources, type EarthWorkspaceResources } from './earthWorkspaceResources.ts'
import type { GeographicRegion } from './geographicRegion.ts'
import type { ResultsExportSnapshot } from './resultsExport.ts'
import { usedVariableComparisons, type ResultComparabilityNotice } from './resultComparability.ts'
import type { PlanetaryCall } from './planetaryShaderAnalysis.ts'
import { endStartupSpan, startStartupSpan } from './startupTiming.ts'

export type Reference = { body: BodyId; latitude: number; longitude: number }
type Inspection = { latitude: number; longitude: number; score: number | null; elevation: number | null }
type Job = Readonly<{ runId: number; source: string; region: GeographicRegion | null }>
export type RunStatus = { source: string | null; lastRunId: number }
/** Ranked regional peaks of the last shown run, with the assembled source that produced them. */
export type TopSites = Job & { sites: ScoreSite[] }
/** Earth measurements and coverage of the cell containing a coordinate; center is null outside the grid. */
export type CellReading = { center: { latitude: number; longitude: number } | null; values: EarthCellValues }
/** How one run of an assembled source ended; every started or resumed run settles exactly once. */
export type RunSettlement = Job &
  (
    | { status: 'ok'; partial: boolean }
    | {
        status: 'error'
        /** shader: WGSL diagnostics; sample: a planetary point could not be resolved; engine: anything else. */
        failure: 'shader' | 'sample' | 'engine'
        diagnostics: ScoreShaderError['diagnostics']
      }
    | { status: 'cancelled' }
  )
/** The score map shown by this preview, with the assembled source that produced it. */
export type ShownResult = Job & { distribution: ScoreDistribution; partial: boolean }
type World = ReturnType<EarthWorkspaceResources['acquireWorld']>
export type Commands = {
  place: (reference: Reference) => void
  pickSourceAt: (clientX: number, clientY: number) => Reference | undefined
  readPoint: (reference: Reference, signal: AbortSignal) => Promise<SampleResult>
  freezePoint: (reference: Reference, signal: AbortSignal) => Promise<{ code: string; partial: boolean }>
  retry: () => void
  setProjection: (projection: 'globe' | 'plane') => void
  focus: (body: SolarFocus) => void
  focusLocation: (body: 'earth' | 'moon' | 'mars', latitude: number, longitude: number) => void
  runShader: (source: string, region?: GeographicRegion | null) => number | undefined
  /** Returns whether a running or waiting run was cancelled. */
  cancelShader: () => boolean
  topSites: (limit: number) => TopSites | null
  readCellAt: (latitude: number, longitude: number, signal?: AbortSignal) => Promise<CellReading | null>
  /** Source of the run in progress or waiting for WebGPU, if any. */
  runStatus: () => RunStatus
  shownResult: () => ShownResult | null
  scoreAt: (latitude: number, longitude: number) => Promise<number | null>
  onRunSettled: (listener: (settlement: RunSettlement) => void) => () => void
}
export type WorkspaceState = {
  busy: boolean
  status: string
  error: string
  inspection: Inspection | null
  ready: boolean
  frameSource?: string
  surfaceFailed: boolean
  worldSettled: boolean
  mapName: string
  shaderActive: boolean
  shaderPartial: boolean
  planetarySamples?: readonly PlanetaryShaderSample[]
  lastRunId: number
  shownRegion: GeographicRegion | null
  exportSnapshot: ResultsExportSnapshot | null
  comparability: readonly ResultComparabilityNotice[]
  shaderDiagnostics: ScoreShaderError['diagnostics']
  shaderSource: string | null
}

export const initialWorkspaceState: WorkspaceState = {
  busy: false,
  status: 'Preparing the Earth surface…',
  error: '',
  inspection: null,
  ready: false,
  frameSource: undefined,
  planetarySamples: undefined,
  surfaceFailed: false,
  worldSettled: false,
  mapName: '',
  shaderActive: false,
  lastRunId: 0,
  shownRegion: null,
  exportSnapshot: null,
  comparability: [],
  shaderPartial: false,
  shaderDiagnostics: [],
  shaderSource: null,
}

const coordinate = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 })
function referenceName({ body, latitude, longitude }: Reference) {
  return `${body === 'moon' ? 'Moon' : 'Mars'} · ${coordinate.format(latitude)}°, ${coordinate.format(longitude)}°`
}
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

const analyzeShader = import.meta.env.VITE_WORKSPACE_STANDALONE
  ? undefined
  : async (source: string, signal: AbortSignal) => {
      const { analyzePlanetaryShader, PlanetaryAnalysisError } = await import('./planetaryShaderAnalysis.ts')
      signal.throwIfAborted()
      try {
        return await analyzePlanetaryShader(source, signal)
      } catch (error) {
        if (error instanceof PlanetaryAnalysisError) throw new ScoreShaderError(error.diagnostics)
        throw error
      }
    }

class PointFetchError extends ScoreShaderError {}

function pointDiagnostic(call: PlanetaryCall, message: string) {
  return { line: call.line, column: call.column, length: call.length, severity: 'error' as const, message }
}

export class EarthWorkspaceSession implements Commands {
  private readonly lifecycle = new AbortController()
  private readonly shared: EarthWorkspaceResources
  private renderer?: SurfaceRenderer
  private creating = false
  private surfaceError?: Error
  private world?: World
  private current?: { controller: AbortController; job: Job }
  private failed?: Job
  private resume?: Job
  private lastRunId = 0
  private shown: ShownResult | null = null
  private readonly settleListeners = new Set<(settlement: RunSettlement) => void>()
  private wasRendered = false
  private completedFrame?: string
  private pendingFrame?: string
  private displayedMap = ''
  private projection: 'globe' | 'plane' = 'globe'
  private focusBody: SolarFocus = 'earth'
  private readonly sourcePoints = new Map<BodyId, Reference>()

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly assets: WorkspaceAssets,
    resources: EarthWorkspaceResources | undefined,
    private readonly initialView: { latitude: number; longitude: number },
    private readonly onUpdate: (changes: Partial<WorkspaceState>) => void,
    private readonly reportSourcePick: (body: BodyId, point: Pick<Reference, 'latitude' | 'longitude'>) => void,
  ) {
    this.shared = resources ?? createEarthWorkspaceResources(undefined, this.lifecycle.signal, assets)
  }

  start() {
    this.update(initialWorkspaceState)
    this.canvas.addEventListener('renderstatus', this.rendered)
    this.canvas.addEventListener('computedevicechange', this.deviceChanged)
    void this.startRenderer()
  }

  dispose() {
    this.canvas.removeEventListener('renderstatus', this.rendered)
    this.canvas.removeEventListener('computedevicechange', this.deviceChanged)
    this.lifecycle.abort()
    this.cancelShader()
    this.releaseWorld()
    this.renderer?.destroy()
  }

  private update(changes: Partial<WorkspaceState>) {
    if (!this.lifecycle.signal.aborted) this.onUpdate(changes)
  }

  private settle(settlement: RunSettlement) {
    for (const listener of [...this.settleListeners]) listener(settlement)
  }

  onRunSettled(listener: (settlement: RunSettlement) => void) {
    this.settleListeners.add(listener)
    return () => {
      this.settleListeners.delete(listener)
    }
  }

  private reportFailure(message: string) {
    this.update({ error: message, status: '' })
  }

  place(reference: Reference) {
    const { body, latitude, longitude } = reference
    if (!coordinatesValid(latitude, longitude)) return
    this.sourcePoints.set(body, reference)
    this.renderer?.setSourcePoint(body, reference)
  }

  private async resolveShaderPoints(
    calls: readonly PlanetaryCall[],
    signal: AbortSignal,
  ): Promise<PlanetaryShaderData | undefined> {
    if (!calls.length) return
    const slots = new Map<string, number>()
    const unique: PlanetaryCall[] = []
    for (const call of calls) {
      const key = pointKey(canonicalPoint(call))
      if (!slots.has(key)) {
        slots.set(key, unique.length)
        unique.push(call)
      }
    }
    this.update({
      status: `Resolving ${unique.length === 1 ? '1 planetary point' : `${unique.length} planetary points`}…`,
    })
    const batch = new AbortController()
    const batchSignal = AbortSignal.any([signal, batch.signal])
    const samples: PlanetaryShaderSample[] = []
    let next = 0
    try {
      await Promise.all(
        Array.from({ length: Math.min(4, unique.length) }, async () => {
          while (next < unique.length) {
            batchSignal.throwIfAborted()
            const index = next++
            const call = unique[index]
            const point = canonicalPoint(call)
            try {
              const sample = await this.shared.readPoint(point, batchSignal)
              samples[index] = { ...point, measurements: sample.measurements, partial: sample.partial }
            } catch (error) {
              batchSignal.throwIfAborted()
              throw new PointFetchError([pointDiagnostic(call, `${referenceName(point)}: ${friendlyApiError(error)}`)])
            }
          }
        }),
      )
      return {
        samples,
        calls: calls.map(call => {
          const slot = slots.get(pointKey(canonicalPoint(call)))
          if (slot === undefined) throw new Error('Could not find the planetary point sample for this call.')
          return { body: call.body, offset: call.offset, length: call.endOffset - call.offset, slot }
        }),
      }
    } finally {
      batch.abort()
    }
  }

  private releaseWorld() {
    const previous = this.world
    this.world = undefined
    previous?.release()
  }

  private prepareWorld(device: GPUDevice) {
    if (this.world?.device === device) return this.world
    this.releaseWorld()
    const entry = this.shared.acquireWorld(device, {
      manifestUrl: scoreManifestUrl,
      readAsset: this.assets.readAsset,
    })
    this.world = entry
    this.update({ worldSettled: false, ...(!this.current && { status: 'Loading Earth data for live scoring…' }) })
    void entry.loading.then(
      () => {
        if (this.world === entry) this.update({ worldSettled: true, ...(!this.current && { status: '' }) })
      },
      error => {
        if (this.world !== entry || this.lifecycle.signal.aborted) return
        this.releaseWorld()
        this.update({ worldSettled: true })
        if (!this.current) this.reportFailure(`Could not load the Earth dataset. ${errorMessage(error)}`)
      },
    )
    return entry
  }

  private readonly mapStatus = () => {
    const mapName = this.canvas.dataset.scoreName ?? ''
    if (this.displayedMap === mapName) return
    this.displayedMap = mapName
    this.update({ mapName })
  }

  private readonly rendered = () => {
    if (!this.wasRendered) {
      this.wasRendered = true
      this.update({ ready: true })
    }
    const source = this.canvas.dataset.frameSource
    const size = this.canvas.dataset.renderSize
    const { clientWidth, clientHeight } = this.canvas
    const device = this.renderer?.computeDevice
    if (!source || !device) return
    const frame = `${source}/${size}`
    if (frame === this.completedFrame || frame === this.pendingFrame) return
    this.pendingFrame = frame
    void device.queue
      .onSubmittedWorkDone()
      .then(
        () => {
          if (
            this.renderer?.computeDevice !== device ||
            this.pendingFrame !== frame ||
            this.canvas.dataset.frameSource !== source ||
            this.canvas.dataset.renderSize !== size ||
            this.canvas.clientWidth !== clientWidth ||
            this.canvas.clientHeight !== clientHeight
          )
            return
          this.completedFrame = frame
          this.update({ frameSource: source })
        },
        error => {
          if (this.renderer?.computeDevice === device) {
            this.reportFailure(errorMessage(error))
            this.update({ surfaceFailed: true })
          }
        },
      )
      .finally(() => {
        if (this.pendingFrame === frame) this.pendingFrame = undefined
      })
  }

  private readonly deviceChanged = () => {
    if (!this.renderer || this.lifecycle.signal.aborted) return
    const device = this.renderer.computeDevice
    if (!device) {
      this.resume = this.current?.job ?? this.resume
      if (!this.resume && this.shown) this.resume = this.newJob(this.shown.source, this.shown.region)
      this.shown = null
      this.current?.controller.abort()
      this.current = undefined
      this.releaseWorld()
      this.wasRendered = false
      this.completedFrame = this.pendingFrame = undefined
      this.displayedMap = ''
      this.update({
        ready: false,
        frameSource: undefined,
        surfaceFailed: false,
        worldSettled: false,
        mapName: '',
        shownRegion: null,
        shaderActive: false,
        shaderPartial: false,
        planetarySamples: undefined,
        comparability: [],
        lastRunId: this.lastRunId,
        busy: Boolean(this.resume),
        status: 'Recovering the Earth surface…',
        error: '',
      })
      return
    }
    this.prepareWorld(device)
    this.mapStatus()
    if (this.resume) {
      const job = this.resume
      this.resume = undefined
      void this.run(job)
    }
  }

  private async startRenderer() {
    if (this.creating) return
    this.creating = true
    this.surfaceError = undefined
    try {
      this.renderer?.destroy()
      this.renderer = undefined
      delete this.canvas.dataset.scoreName
      delete this.canvas.dataset.source
      delete this.canvas.dataset.frameSource
      const instance = await SurfaceRenderer.create(
        this.canvas,
        (selection, score) => {
          const inspection = selection && {
            latitude: selection.latitude,
            longitude: selection.longitude,
            elevation: selection.elevation ?? null,
            score,
          }
          this.update({ inspection })
        },
        error => {
          this.reportFailure(error.message)
          this.update({ surfaceFailed: true })
          if (!this.renderer?.computeDevice) this.update({ busy: false })
        },
        this.mapStatus,
        {
          signal: this.lifecycle.signal,
          acquireDevice: this.shared.acquireDevice,
          solar: {
            createScene: SolarScene.create,
            assetUrl: this.assets.url,
            loadTerrain: this.shared.acquireTerrain,
            onSourcePick: (body, point) => this.reportSourcePick(body, point),
          },
          assets: this.assets.url,
          loadTerrain: this.shared.acquireTerrain,
          onDevice: device => this.prepareWorld(device),
          initialView: this.initialView,
        },
      )
      if (this.lifecycle.signal.aborted) {
        instance.destroy()
        return
      }
      this.renderer = instance
      instance.focusSolarBody(this.focusBody)
      instance.setProjection(this.projection)
      for (const [body, point] of this.sourcePoints) instance.setSourcePoint(body, point)
      this.deviceChanged()
    } catch (error) {
      this.releaseWorld()
      if (!this.lifecycle.signal.aborted) {
        this.surfaceError = new Error(errorMessage(error))
        this.failWaitingRun(this.surfaceError)
        console.error('Could not initialize WebGPU surface:', error)
        this.reportFailure(errorMessage(error))
        this.update({ busy: false, surfaceFailed: true })
      }
    } finally {
      this.creating = false
    }
  }

  private async run(job: Job) {
    const controller = new AbortController()
    const { signal } = controller
    const attempt = { controller, job }
    const instance = this.renderer
    const device = instance?.computeDevice
    this.update({ shaderSource: job.source, lastRunId: job.runId, shaderDiagnostics: [] })
    if (!instance || !device) {
      this.resume = job
      if (this.surfaceError) this.failWaitingRun(this.surfaceError)
      else this.update({ busy: true, error: '', status: 'Waiting for WebGPU…' })
      return
    }
    this.resume = undefined
    this.current = attempt
    this.failed = undefined
    this.update({ busy: true, error: '' })
    let settlement: RunSettlement = { ...job, status: 'cancelled' }
    try {
      const entry = this.prepareWorld(device)
      const calls = (await analyzeShader?.(job.source, signal)) ?? []
      signal.throwIfAborted()
      const points = await this.resolveShaderPoints(calls, signal)
      signal.throwIfAborted()
      await raceAbort(entry.loading, signal).catch(error => {
        signal.throwIfAborted()
        throw new Error(`Could not load the Earth dataset. ${errorMessage(error)}`)
      })
      signal.throwIfAborted()
      const config = instance.scoreBankConfig
      if (!config) throw new Error('WebGPU is still initializing. Try again shortly.')
      startStartupSpan('first-score', 'prepare')
      this.update({ status: 'Scoring the Earth grid…' })
      const lease = await entry.acquireScore(job.source, config, signal, points, job.region)
      if (signal.aborted) {
        lease.release()
        signal.throwIfAborted()
      }
      instance.setSharedComputedScores(lease, {
        name: 'WGSL score map',
        description: 'Earth cells scored with the WGSL query.',
      })
      this.mapStatus()
      endStartupSpan('first-score')
      const partial = Boolean(points?.samples.some(point => point.partial))
      this.shown = { ...job, distribution: lease.data.distribution, partial }
      const dataset = this.assets.scoreDataset
      const { layout, peaks } = lease.data.computed
      this.update({
        shaderActive: true,
        shaderPartial: partial,
        shownRegion: job.region,
        planetarySamples: points?.samples,
        comparability: usedVariableComparisons(
          job.source,
          calls.map(call => call.body),
        ),
        status: '',
        exportSnapshot: dataset ? { ...job, dataset, points, sites: topScoreSites(layout, peaks, peaks.length) } : null,
      })
      settlement = { ...job, status: 'ok', partial }
    } catch (error) {
      if (!signal.aborted) settlement = this.reportRunError(job, error)
    } finally {
      if (this.current === attempt) {
        this.current = undefined
        this.update({ busy: false })
        this.settle(settlement)
      }
      controller.abort()
    }
  }

  private failWaitingRun(error: Error) {
    const job = this.resume
    if (!job) return
    this.resume = undefined
    this.failed = job
    this.settle(this.reportRunError(job, error))
  }

  private reportRunError(job: Job, error: unknown): RunSettlement {
    const diagnostics: ScoreShaderError['diagnostics'] =
      error instanceof ScoreShaderError
        ? error.diagnostics
        : [{ line: 0, column: 0, length: 0, severity: 'error', message: errorMessage(error) }]
    if (error instanceof PointFetchError) {
      this.failed = job
      this.reportFailure('Could not resolve a planetary point in the query.')
    }
    this.update({ shaderDiagnostics: diagnostics, status: '' })
    const failure =
      error instanceof PointFetchError ? 'sample' : error instanceof ScoreShaderError ? 'shader' : 'engine'
    return { ...job, status: 'error', failure, diagnostics }
  }

  readPoint(reference: Reference, signal: AbortSignal): Promise<SampleResult> {
    const active = AbortSignal.any([signal, this.lifecycle.signal])
    return this.shared.readPoint(reference, active).catch(error => {
      active.throwIfAborted()
      throw new Error(friendlyApiError(error))
    })
  }

  async freezePoint(reference: Reference, signal: AbortSignal) {
    const sample = await this.readPoint(reference, signal)
    signal.throwIfAborted()
    return {
      code: freezePlanetaryShaderPoint({
        ...canonicalPoint(reference),
        measurements: sample.measurements,
        partial: sample.partial,
      }),
      partial: sample.partial,
    }
  }

  focus(body: SolarFocus) {
    this.focusBody = body
    if (body !== 'earth') this.projection = 'globe'
    this.renderer?.focusSolarBody(body)
  }

  focusLocation(body: 'earth' | 'moon' | 'mars', latitude: number, longitude: number) {
    if (!coordinatesValid(latitude, longitude)) return
    this.focusBody = body
    if (body !== 'earth') this.projection = 'globe'
    this.renderer?.focusLocation(body, latitude, longitude)
  }

  setProjection(value: 'globe' | 'plane') {
    this.projection = value
    this.renderer?.setProjection(value)
  }

  pickSourceAt(x: number, y: number) {
    return this.renderer?.pickSourceAt(x, y)
  }
  topSites(limit: number): TopSites | null {
    const sites = this.renderer?.topScoreSites(limit)
    return sites && this.shown
      ? { runId: this.shown.runId, source: this.shown.source, region: this.shown.region, sites }
      : null
  }
  runStatus(): RunStatus {
    return { source: this.current?.job.source ?? this.resume?.source ?? null, lastRunId: this.lastRunId }
  }

  shownResult() {
    return this.shown
  }

  scoreAt(latitude: number, longitude: number) {
    return this.renderer?.scoreAt(latitude, longitude) ?? Promise.resolve(null)
  }

  async readCellAt(latitude: number, longitude: number, signal?: AbortSignal): Promise<CellReading | null> {
    const world = this.world
    if (!world) throw new Error('The Earth dataset is still loading. Try again shortly.')
    const earth = await raceAbort(world.loading, signal)
    const located = earth.layout.addressAt(longitude, latitude)
    if (!located) return null
    const [values] = await earth.readCells([located.address], signal)
    return values ? { center: located.center, values } : null
  }
  private newJob(source: string, region: GeographicRegion | null): Job {
    return { source, region, runId: ++this.lastRunId }
  }

  runShader(source: string, region: GeographicRegion | null = null) {
    this.cancelShader()
    const job = this.newJob(source, region)
    void this.run(job)
    return job.runId
  }

  cancelShader() {
    if (this.failed) {
      this.failed = undefined
      this.update({ error: '' })
    }
    const job = this.current?.job ?? this.resume
    if (!job) return false
    this.current?.controller.abort()
    this.current = undefined
    this.resume = undefined
    this.update({ busy: false, status: '' })
    this.settle({ ...job, status: 'cancelled' })
    return true
  }

  retry() {
    if (!this.renderer?.computeDevice) {
      this.surfaceError = undefined
      const previous = this.failed ?? this.shown
      if (!this.resume && previous) this.runShader(previous.source, previous.region)
      this.wasRendered = false
      this.completedFrame = this.pendingFrame = undefined
      this.update({
        ready: false,
        frameSource: undefined,
        surfaceFailed: false,
        worldSettled: false,
        mapName: '',
        error: '',
        status: 'Preparing the Earth surface…',
      })
      void this.startRenderer()
    } else if (this.failed) {
      this.runShader(this.failed.source, this.failed.region)
    } else {
      this.update({ error: '' })
      this.renderer.retrySolarTerrain()
      this.prepareWorld(this.renderer.computeDevice)
    }
  }
}
