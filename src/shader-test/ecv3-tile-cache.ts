import {
  Av1Height10Decoder,
  decodeEcv3Bitmap,
  ECV3_FLAG_DUAL_OBU,
  ecv3DualAlphaTemplateId,
  Ecv3ChunkCache,
  isEcv3RieszTile,
  loadEcv3PackIndex,
  unpackEcv3HeightBounds,
  type Ecv3Pack,
  type Ecv3TileEntry,
  type Ecv3Template,
} from './ecv3.ts'
import { Av1OpaqueAlbedoDecoder } from './ecv3Decoders.ts'
import { recordEcv3BackoffRetry, recordEcv3PackIndex, recordEcv3TileResult } from './ecv3NetProfiler.ts'
import { Ecv3TileGpuPool } from './ecv3TileGpuPool.ts'
import { Ecv3TileScheduler, type Ecv3TileLoupe, type Ecv3ViewCamera } from './ecv3TileScheduler.ts'
import {
  buildEcv3RieszUploadOpts,
  closeDecodedTile,
  createEcv3BodyStates,
  decodeEcv3AlbedoTile,
  decodeEcv3RieszTile,
  expandEcv3RieszAncestors,
  isWaitingOnEcv3RieszParent,
  makeEcv3FallbackDecoder,
  type DecodedTile,
  type Ecv3BodyState,
  type Ecv3TileCacheConfig,
  type Ecv3TileJob,
  type Ecv3TileSlot,
} from './ecv3TileTypes.ts'
import { getGpuWorkScheduler, type GpuWorkBatch, type GpuWorkScheduler } from './gpuWorkScheduler.ts'
import { createTileSampler, toPackHandle, VIRTUAL_TILE_SIZE } from './virtual-tiles.ts'

export type { Ecv3TileLoupe } from './ecv3TileScheduler.ts'
export type { Ecv3BodyState } from './ecv3TileTypes.ts'

export const ECV3_CDN_BASE = 'https://earth-connect-assets.pages.dev'
const MAX_CONCURRENT_ECV3_DECODES = 4
const MAX_CONCURRENT_NETWORK_JOBS = 20
const MAX_READY_UPLOADS = 24

type ReadyUpload<B extends string> = { job: Ecv3TileJob<B>; entry: Ecv3TileEntry; tile: DecodedTile }
type QueuedDecode<B extends string> = {
  job: Ecv3TileJob<B>
  entry: Ecv3TileEntry
  tpl: Ecv3Template
  alphaTpl?: Ecv3Template
  obuBytes: Uint8Array
  ramHit: boolean
  netMs: number
}

const FAILURE_RETRY_DELAYS_MS = [1500, 3000, 6000] as const

/**
 * Shared ECV3 virtual tile streaming engine for Earth and planetary (Moon/Mars) caches:
 * lazy regional pack index loading, 64 KiB aligned chunk caching, settled full-depth zoom-cone
 * prefetching, WebCodecs 10-bit AV1 DEM -> GPU normal derivation, smooth per-slot crossfades,
 * paced rAF uploads, and coalesced stacked rgba8uint page-table flushes.
 */
export abstract class Ecv3TileCacheBase<B extends string> {
  protected readonly baseCols: number
  protected readonly baseRows: number
  protected readonly levelCount: number
  protected readonly bodyIds: readonly B[]
  protected readonly bodies: Record<B, Ecv3BodyState>
  protected readonly controller = new AbortController()
  protected readonly gpuPool: Ecv3TileGpuPool<B>
  private readonly scheduler: Ecv3TileScheduler<B>
  protected readonly albedoSlots: (Ecv3TileSlot<B> | null)[]
  protected readonly normalSlots: (Ecv3TileSlot<B> | null)[]
  private readonly albedoDecoder = new Av1OpaqueAlbedoDecoder()
  private useVideoAlbedo: boolean
  protected readonly height10Decoder = new Av1Height10Decoder(VIRTUAL_TILE_SIZE)
  protected readonly chunkCache = new Ecv3ChunkCache()
  private readonly heightNormalParams = { spanM: 0, relief: 0, radiusMeters: 0, cols: 0, rows: 0, ty: 0 }
  protected activeDemand = new Set<string>()
  protected pendingQueue: Ecv3TileJob<B>[] = []
  private pendingDecodes: QueuedDecode<B>[] = []
  private readyUploads: ReadyUpload<B>[] = []
  private readonly workScheduler: GpuWorkScheduler
  private readonly unregisterWork: () => void
  private activeDecodes = 0
  private activeNetworkJobs = 0
  protected _revision = 0
  protected pausedForFlight = false
  protected destroyed = false
  protected packsAttached = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryStep = 0
  private readonly tileListeners = new Set<() => void>()
  private readonly textureListeners = new Set<() => void>()

  readonly slotFadeBuffer: GPUBuffer
  readonly sampler: GPUSampler

  protected constructor(device: GPUDevice, cfg: Ecv3TileCacheConfig<B>) {
    // Software WebGPU adapters can reject or lose the device during VideoFrame copies.
    this.useVideoAlbedo = !device.adapterInfo?.isFallbackAdapter
    this.baseCols = cfg.baseCols
    this.baseRows = cfg.baseRows
    this.levelCount = cfg.levelCount
    this.bodyIds = cfg.bodies
    this.albedoSlots = Array(cfg.slotCapacity).fill(null)
    this.normalSlots = Array(cfg.slotCapacity).fill(null)
    this.gpuPool = new Ecv3TileGpuPool(device, cfg, this.albedoSlots, this.normalSlots, state =>
      this.maxPaintLevel(state),
    )
    this.slotFadeBuffer = this.gpuPool.slotFadeBuffer
    this.sampler = createTileSampler(device, `${cfg.labelPrefix} ECV3 virtual tile sampler`)

    const bodies = createEcv3BodyStates(cfg, body => this.gpuPool.createPageTable(body))
    this.bodies = bodies
    this.workScheduler = getGpuWorkScheduler(device)
    this.unregisterWork = this.workScheduler.register({
      hasWork: () => !this.destroyed && !this.pausedForFlight && this.hasUploadableReadyTile(),
      runUnit: batch => this.drainNextReadyUpload(batch),
      onBatchComplete: () => this.finishUploadBatch(),
    })
    this.scheduler = new Ecv3TileScheduler(cfg, bodies, [this.albedoSlots, this.normalSlots], this.chunkCache, {
      hasPack: (body, packId) => this.hasPack(body, packId),
      packIdForTile: (level, tx, ty) => this.packIdForTile(level, tx, ty),
      ensurePackLoaded: (body, packId) => this.ensurePackLoaded(body, packId),
      ensureGpuPool: () => this.ensureGpuPool(),
      flushPageTables: () => this.flushPageTables(),
      replaceViewQueue: (demand, queue) => this.replaceViewQueue(demand, queue),
      clearViewQueue: () => {
        this.pendingQueue.length = 0
        this.activeDemand.clear()
        this.pruneStaleReadyUploads()
      },
      isInactive: () => this.destroyed || this.pausedForFlight,
      notifyTileReady: () => this.notifyTileReady(),
    })
  }

  protected abstract hasPack(body: B, packId: number): boolean
  protected acceptsTile?: (body: B, packId: number, key: number) => boolean
  protected abstract packIdForTile(level: number, tx: number, ty: number): number
  protected abstract packUrl(body: B, packId: number): string
  protected abstract demParams(body: B): { relief: number; radiusMeters: number }
  protected abstract maxPaintLevel(state: Ecv3BodyState): number

  get poolTexture(): GPUTexture {
    return this.gpuPool.poolTexture
  }
  set poolTexture(texture: GPUTexture) {
    this.gpuPool.poolTexture = texture
  }

  protected get poolAllocated() {
    return this.gpuPool.allocated
  }

  get revision() {
    return this._revision
  }

  subscribe(onTileReady: () => void, onTexturesChanged: () => void) {
    this.tileListeners.add(onTileReady)
    this.textureListeners.add(onTexturesChanged)
    return () => {
      this.tileListeners.delete(onTileReady)
      this.textureListeners.delete(onTexturesChanged)
    }
  }

  protected notifyTileReady() {
    for (const listener of this.tileListeners) listener()
  }

  attachPacks() {
    if (this.packsAttached || this.destroyed) return
    this.packsAttached = true
  }

  /** Preallocate the physical GPU tile pool and page tables during loading to avoid first-zoom hitches. */
  preallocateGpuPool() {
    this.ensureGpuPool()
  }

  /** Pause queued and in-flight tile decodes/uploads while flying so camera flights stay stutter-free. */
  pauseForFlight() {
    this.pausedForFlight = true
    this.clearFailureRetry()
    this.pendingQueue.length = 0
    this.activeDemand.clear()
    this.clearReadyUploads()
    this.chunkCache.cancelQueued()
    this.scheduler.resetView()
  }

  private clearFailureRetry() {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private scheduleFailureRetry() {
    if (
      this.destroyed ||
      this.pausedForFlight ||
      this.retryTimer !== null ||
      this.retryStep >= FAILURE_RETRY_DELAYS_MS.length
    ) {
      return
    }
    const delay = FAILURE_RETRY_DELAYS_MS[this.retryStep++]
    recordEcv3BackoffRetry()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.destroyed || this.pausedForFlight) return
      this.scheduler.invalidateView()
      this.notifyTileReady()
    }, delay)
  }

  protected clearReadyUploads() {
    for (const item of this.pendingDecodes) {
      this.bodies[item.job.body].inFlight.delete(item.job.key)
    }
    this.pendingDecodes.length = 0
    for (const item of this.readyUploads) {
      closeDecodedTile(item.tile)
      this.bodies[item.job.body].inFlight.delete(item.job.key)
    }
    this.readyUploads.length = 0
  }

  private pruneDemandQueue<T extends { job: Ecv3TileJob<B> }>(queue: T[], onDrop: (item: T) => void) {
    let write = 0
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i]
      if (this.activeDemand.has(`${item.job.body}:${item.job.key}`)) {
        queue[write++] = item
      } else {
        this.bodies[item.job.body].inFlight.delete(item.job.key)
        onDrop(item)
      }
    }
    queue.length = write
  }

  protected pruneStaleReadyUploads() {
    this.pruneDemandQueue(this.pendingDecodes, item =>
      recordEcv3TileResult({ outcome: 'aborted', ramHit: item.ramHit, netMs: item.netMs, decodeMs: 0 }),
    )
    this.pruneDemandQueue(this.readyUploads, item => closeDecodedTile(item.tile))
  }

  /** Advance per-slot smooth fade-in weights; returns true while any tile is still crossfading. */
  updateFades(now: number): boolean {
    if (!this.gpuPool.hasActiveFades || this.destroyed) return false
    const anyFading = this.gpuPool.updateFades(now)
    this._revision++
    return anyFading
  }

  private ensureGpuPool() {
    if (this.destroyed) return
    this.gpuPool.ensureAllocated(this.bodies, this.workScheduler.batchCapacity, () => {
      for (const listener of this.textureListeners) listener()
    })
  }

  protected ensurePackLoaded(body: B, packId: number) {
    const state = this.bodies[body]
    if (
      this.destroyed ||
      !this.hasPack(body, packId) ||
      state.packs[packId] ||
      state.loadingPacks.has(packId) ||
      state.failedPacks.has(packId)
    ) {
      return
    }
    state.loadingPacks.add(packId)
    void this.loadPackIndex(body, packId, this.controller.signal)
  }

  private async loadPackIndex(body: B, packId: number, signal: AbortSignal) {
    const state = this.bodies[body]
    const startedMs = performance.now()
    try {
      const handle = toPackHandle(this.packUrl(body, packId))
      const loaded = await loadEcv3PackIndex(handle, packId, signal)
      if (!loaded || signal.aborted || this.destroyed) {
        state.loadingPacks.delete(packId)
        if (!signal.aborted && !this.destroyed) {
          state.failedPacks.add(packId)
          recordEcv3PackIndex(false, performance.now() - startedMs)
        }
        return
      }
      state.packs[packId] = loaded.pack
      if (loaded.chunk0) this.chunkCache.seedChunk(`${body}:${packId}`, 0, loaded.chunk0)
      state.loadingPacks.delete(packId)
      for (const [key, entry] of loaded.entries) {
        if (!this.acceptsTile || this.acceptsTile(body, packId, key)) state.index.set(key, entry)
      }
      if (!state.indexed && state.index.size > 0) state.indexed = true
      state.indexRevision++
      this.retryStep = 0
      recordEcv3PackIndex(true, performance.now() - startedMs)
      if (state.index.size > 0) this.notifyTileReady()
    } catch (error) {
      state.loadingPacks.delete(packId)
      if (!signal.aborted && !this.destroyed) {
        recordEcv3PackIndex(false, performance.now() - startedMs)
        if (error instanceof Error && error.message.includes('(404)')) {
          state.failedPacks.add(packId)
        } else {
          this.scheduleFailureRetry()
        }
      }
    }
  }

  releaseView(viewId: unknown) {
    this.scheduler.releaseView(viewId)
  }

  protected updateTileView(
    body: B,
    camera: Ecv3ViewCamera,
    radiusMetres: number,
    mpp: number,
    loupe?: Ecv3TileLoupe | null,
    viewId?: unknown,
  ) {
    this.pausedForFlight = false
    this.scheduler.updateView(body, camera, radiusMetres, mpp, loupe, viewId)
  }

  private replaceViewQueue(demand: Set<string>, queue: Ecv3TileJob<B>[]) {
    expandEcv3RieszAncestors(this.bodies, this.normalSlots, this.scheduler.frameCounter, demand, queue)
    if (demand.size !== this.activeDemand.size || Array.from(demand).some(key => !this.activeDemand.has(key))) {
      this.retryStep = 0
    }
    this.activeDemand = demand
    this.pruneStaleReadyUploads()
    if (queue.length === 0) {
      this.pendingQueue.length = 0
      return
    }
    this.pendingQueue = queue
    this.pumpQueue()
  }

  protected pumpQueue() {
    for (
      let i = 0;
      i < this.pendingQueue.length &&
      (this.activeDecodes + this.pendingDecodes.length < MAX_CONCURRENT_ECV3_DECODES ||
        this.activeNetworkJobs < MAX_CONCURRENT_NETWORK_JOBS) &&
      this.readyUploads.length + this.pendingDecodes.length < MAX_READY_UPLOADS &&
      !this.destroyed;
    ) {
      const job = this.pendingQueue[i]
      const state = this.bodies[job.body]
      const resMap = job.kind === 0 ? state.residentAlbedo : state.residentNormal
      if (resMap.has(job.key) || state.inFlight.has(job.key)) {
        this.pendingQueue.splice(i, 1)
        continue
      }
      const entry = state.index.get(job.key)
      if (!entry) {
        this.pendingQueue.splice(i, 1)
        continue
      }
      const pack = state.packs[entry.packId]
      if (!pack || !pack.templates.has(entry.tplId)) {
        this.pendingQueue.splice(i, 1)
        continue
      }
      const isRamHit = this.chunkCache.hasSlice(`${job.body}:${entry.packId}`, entry.offset, entry.length)
      if (isRamHit && this.activeDecodes + this.pendingDecodes.length >= MAX_CONCURRENT_ECV3_DECODES) {
        i++
        continue
      }
      if (!isRamHit && this.activeNetworkJobs >= MAX_CONCURRENT_NETWORK_JOBS) {
        i++
        continue
      }
      this.pendingQueue.splice(i, 1)
      state.inFlight.add(job.key)
      if (!isRamHit) this.activeNetworkJobs++
      void this.fetchTileBytes(job, entry, pack, !isRamHit)
    }
  }

  private async fetchTileBytes(job: Ecv3TileJob<B>, entry: Ecv3TileEntry, pack: Ecv3Pack, holdsNetworkSlot: boolean) {
    const { signal } = this.controller
    const state = this.bodies[job.body]
    let queuedForDecode = false
    let networkSlotHeld = holdsNetworkSlot
    const releaseNetworkSlot = () => {
      if (!networkSlotHeld) return
      networkSlotHeld = false
      this.activeNetworkJobs--
      this.pumpQueue()
    }
    const startedMs = performance.now()
    const ramHit = !holdsNetworkSlot
    try {
      const tpl = pack.templates.get(entry.tplId)
      if (!tpl) return
      const alphaTpl =
        (entry.flags & ECV3_FLAG_DUAL_OBU) !== 0 ? pack.templates.get(ecv3DualAlphaTemplateId(entry.flags)) : undefined
      if ((entry.flags & ECV3_FLAG_DUAL_OBU) !== 0 && !alphaTpl) return
      const obuBytes = await this.chunkCache.readSlice(
        pack.handle,
        `${job.body}:${entry.packId}`,
        entry.offset,
        entry.length,
        signal,
        job.priority,
      )
      const netMs = performance.now() - startedMs
      releaseNetworkSlot()
      if (signal.aborted || !this.wantsTile(job)) {
        recordEcv3TileResult({ outcome: 'aborted', ramHit, netMs, decodeMs: 0 })
        return
      }
      this.pendingDecodes.push({ job, entry, tpl, alphaTpl, obuBytes, ramHit, netMs })
      queuedForDecode = true
      this.pumpDecodes()
    } catch {
      const elapsedMs = performance.now() - startedMs
      const stillWanted = !signal.aborted && this.wantsTile(job)
      recordEcv3TileResult({ outcome: stillWanted ? 'err' : 'aborted', ramHit, netMs: elapsedMs, decodeMs: 0 })
      // Transient fetch errors degrade to coarser ancestors and auto-retry while stationary.
      if (stillWanted) this.scheduleFailureRetry()
    } finally {
      if (networkSlotHeld) this.activeNetworkJobs--
      if (!queuedForDecode) {
        state.inFlight.delete(job.key)
        this.pumpQueue()
      }
    }
  }

  private pumpDecodes() {
    if (this.destroyed || this.pausedForFlight) return
    if (this.pendingDecodes.length > 1) {
      this.pendingDecodes.sort((a, b) => a.job.priority - b.job.priority)
    }
    while (
      this.activeDecodes < MAX_CONCURRENT_ECV3_DECODES &&
      this.readyUploads.length < MAX_READY_UPLOADS &&
      this.pendingDecodes.length > 0 &&
      !this.destroyed
    ) {
      const item = this.pendingDecodes.shift()
      if (!item) break
      if (!this.wantsTile(item.job)) {
        this.bodies[item.job.body].inFlight.delete(item.job.key)
        recordEcv3TileResult({ outcome: 'aborted', ramHit: item.ramHit, netMs: item.netMs, decodeMs: 0 })
        continue
      }
      this.activeDecodes++
      void this.runDecode(item)
    }
  }

  private async runDecode({ job, entry, tpl, alphaTpl, obuBytes, ramHit, netMs }: QueuedDecode<B>) {
    const { signal } = this.controller
    const state = this.bodies[job.body]
    let tile: DecodedTile | null = null
    let transferredToUpload = false
    const decodeStartMs = performance.now()
    try {
      const isStale = () => signal.aborted || !this.wantsTile(job)
      if (isStale()) {
        recordEcv3TileResult({ outcome: 'aborted', ramHit, netMs, decodeMs: 0 })
        return
      }
      const request = { signal, priority: job.priority, isStale }
      const videoDec = this.useVideoAlbedo ? this.albedoDecoder : null
      if (job.kind === 0) {
        tile = await decodeEcv3AlbedoTile(tpl, alphaTpl, obuBytes, videoDec, request)
      } else if (isEcv3RieszTile(entry)) {
        tile = await decodeEcv3RieszTile(tpl, obuBytes, videoDec, request)
      } else {
        const dec = await this.height10Decoder.decode(obuBytes, signal, job.priority, isStale)
        tile = isStale() ? null : { kind: 'height', image: dec ?? (await decodeEcv3Bitmap(tpl, obuBytes)) }
      }
      const decodeMs = performance.now() - decodeStartMs
      if (!tile || isStale()) {
        recordEcv3TileResult({ outcome: isStale() ? 'aborted' : 'err', ramHit, netMs, decodeMs })
        return
      }
      this.readyUploads.push({ job, entry, tile })
      transferredToUpload = true
      this.retryStep = 0
      recordEcv3TileResult({ outcome: 'ok', ramHit, netMs, decodeMs })
      this.workScheduler.requestDrain()
    } catch {
      const decodeMs = performance.now() - decodeStartMs
      const stillWanted = !signal.aborted && this.wantsTile(job)
      recordEcv3TileResult({ outcome: stillWanted ? 'err' : 'aborted', ramHit, netMs, decodeMs })
      if (stillWanted) this.scheduleFailureRetry()
    } finally {
      if (tile && !transferredToUpload) closeDecodedTile(tile)
      this.activeDecodes--
      if (!transferredToUpload) state.inFlight.delete(job.key)
      this.pumpDecodes()
      this.pumpQueue()
    }
  }

  private wantsTile(job: Ecv3TileJob<B>) {
    return !this.destroyed && !this.pausedForFlight && this.activeDemand.has(`${job.body}:${job.key}`)
  }

  private disableVideoFallback(hasFallback: boolean) {
    if (!hasFallback) return
    this.useVideoAlbedo = false
    this.albedoDecoder.destroy()
  }

  private uploadTileContent(batch: GpuWorkBatch, slotIndex: number, item: ReadyUpload<B>): 'ok' | 'retry' | 'fail' {
    const { job, entry, tile } = item
    if (tile.kind === 'height') {
      const { spanM } = unpackEcv3HeightBounds(entry.aux)
      const { relief, radiusMeters } = this.demParams(job.body)
      Object.assign(this.heightNormalParams, {
        spanM,
        relief,
        radiusMeters,
        cols: this.baseCols << job.level,
        rows: this.baseRows << job.level,
        ty: job.ty,
      })
      this.gpuPool.uploadNormalSlot(batch, slotIndex, tile.image, this.heightNormalParams)
      return 'ok'
    }
    const retryDecode = makeEcv3FallbackDecoder(tile)
    if (!this.useVideoAlbedo && retryDecode) {
      closeDecodedTile(tile)
    } else if (
      tile.kind === 'albedo'
        ? this.gpuPool.uploadAlbedoSlot(batch, slotIndex, tile.image, tile.grayscale, tile.alphaImage)
        : this.gpuPool.uploadRieszNormalSlot(
            batch,
            slotIndex,
            tile.image,
            buildEcv3RieszUploadOpts(job, entry, this.bodies[job.body], {
              baseCols: this.baseCols,
              baseRows: this.baseRows,
              levelCount: this.levelCount,
              radiusMeters: this.demParams(job.body).radiusMeters,
            }),
          )
    ) {
      return 'ok'
    } else {
      this.disableVideoFallback(Boolean(retryDecode))
    }
    if (!retryDecode) return 'fail'
    void this.retryFallbackTile(item, retryDecode)
    return 'retry'
  }

  private uploadDecodedTile(item: ReadyUpload<B>, now: number, batch: GpuWorkBatch): boolean {
    const { job, tile } = item
    const { kind, key, level, tx, ty } = job
    const state = this.bodies[job.body]
    let ownsTile = true
    let retrying = false
    try {
      if (!this.wantsTile(job)) return false
      this.ensureGpuPool()
      if (!this.wantsTile(job)) return false
      this.scheduler.touchParentSlot(job)
      const slotIndex = this.scheduler.selectSlot(kind)
      ownsTile = tile.kind === 'height'
      const status = this.uploadTileContent(batch, slotIndex, item)
      if (status !== 'ok') {
        retrying = status === 'retry'
        return false
      }
      if (kind === 1) {
        const evicted = this.normalSlots[slotIndex]
        if (evicted) this.gpuPool.evictParentGrad(evicted.body, evicted.key)
      }
      this.scheduler.evictSlot(kind, slotIndex)
      const slots = kind === 0 ? this.albedoSlots : this.normalSlots
      const resident = kind === 0 ? state.residentAlbedo : state.residentNormal
      slots[slotIndex] = {
        body: job.body,
        kind,
        key,
        level,
        tx,
        ty,
        lastUsed: this.scheduler.frameCounter,
        readyAt: now,
      }
      resident.set(key, slotIndex)
      this.gpuPool.beginFade(kind, slotIndex)
      if (level <= state.pagePaintLevel) state.pageDirty[kind].add(job)
      state.indexRevision++
      return true
    } catch {
      return false
    } finally {
      if (ownsTile) closeDecodedTile(tile)
      if (!retrying) state.inFlight.delete(key)
    }
  }

  private async retryFallbackTile({ job, entry }: ReadyUpload<B>, decode: () => Promise<DecodedTile>) {
    this.activeDecodes++
    let transferred = false
    try {
      if (!this.wantsTile(job)) return
      const tile = await decode()
      if (!this.wantsTile(job)) {
        closeDecodedTile(tile)
        return
      }
      this.readyUploads.push({ job, entry, tile })
      transferred = true
      this.workScheduler.requestDrain()
    } catch {
      // A rejected fallback leaves the coarser mapping in place.
    } finally {
      if (!transferred) this.bodies[job.body].inFlight.delete(job.key)
      this.activeDecodes--
      this.pumpDecodes()
      this.pumpQueue()
    }
  }

  private hasUploadableReadyTile(): boolean {
    return this.readyUploads.some(item => !isWaitingOnEcv3RieszParent(this.bodies, item))
  }

  /** Upload the highest-priority valid decoded tile via the shared per-device GPU work scheduler. */
  private drainNextReadyUpload(batch: GpuWorkBatch): boolean {
    if (this.destroyed || this.pausedForFlight) {
      this.clearReadyUploads()
      return false
    }
    if (this.readyUploads.length > 1) {
      this.readyUploads.sort((a, b) => a.job.priority - b.job.priority)
    }
    const now = performance.now()
    for (let i = 0; i < this.readyUploads.length; ) {
      const item = this.readyUploads[i]
      if (isWaitingOnEcv3RieszParent(this.bodies, item)) {
        i++
        continue
      }
      this.readyUploads.splice(i, 1)
      if (this.uploadDecodedTile(item, now, batch)) return true
    }
    return false
  }

  private finishUploadBatch() {
    if (this.destroyed) return
    if (this.poolAllocated && this.flushPageTables()) {
      this.notifyTileReady()
    }
    this.pumpDecodes()
    this.pumpQueue()
    if (this.hasUploadableReadyTile()) this.workScheduler.requestDrain()
  }

  protected flushPageTables(): boolean {
    if (!this.poolAllocated || this.destroyed) return false
    const wrote = this.gpuPool.flushPageTables(this.bodies)
    if (wrote) this._revision++
    return wrote
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.clearFailureRetry()
    this.unregisterWork()
    this.scheduler.cancelTimers()
    this.clearReadyUploads()
    this.controller.abort()
    this.chunkCache.clear()
    this.height10Decoder.destroy()
    this.albedoDecoder.destroy()
    this.pendingQueue.length = 0
    this.activeDemand.clear()
    this.tileListeners.clear()
    this.textureListeners.clear()
    for (const body of this.bodyIds) {
      const state = this.bodies[body]
      state.residentAlbedo.clear()
      state.residentNormal.clear()
      state.inFlight.clear()
      state.index.clear()
    }
    this.gpuPool.destroy(this.bodies)
  }
}
