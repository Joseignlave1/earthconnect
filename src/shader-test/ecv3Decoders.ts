import { VIRTUAL_TILE_SIZE } from './virtual-tiles.ts'

export {
  AlbedoTileCompositor,
  HeightToNormalEncoder,
  warmAlbedoCompositePipeline,
  warmHeightPipelines,
  type HeightNormalParams,
} from './ecv3GpuEncoders.ts'
export { RieszToNormalEncoder, warmRieszPipelines, type RieszNormalParams } from './ecv3RieszEncoder.ts'

export type DecodedHeight10 = {
  yPlane: Uint8Array<ArrayBuffer>
  bytesPerRow: number
  maxVal: number
  width?: number
  height?: number
}

function height10Plane(
  buffer: ArrayBuffer,
  { stride, offset }: PlaneLayout,
  width: number,
  height: number,
  format: string,
): DecodedHeight10 {
  const maxVal = format === 'P010' ? 65472 : 1023
  const rowBytes = width * 2
  if (stride >= rowBytes && stride % 256 === 0 && offset + stride * height <= buffer.byteLength) {
    // Zero-copy view over the decoded buffer when stride is already 256B-aligned.
    return { yPlane: new Uint8Array(buffer, offset, stride * height), bytesPerRow: stride, maxVal, width, height }
  }
  const alignedStride = Math.ceil(rowBytes / 256) * 256
  const owned = new Uint8Array(alignedStride * height)
  const src = new Uint8Array(buffer)
  for (let y = 0; y < height; y++) {
    owned.set(src.subarray(offset + y * stride, offset + y * stride + rowBytes), y * alignedStride)
  }
  return { yPlane: owned, bytesPerRow: alignedStride, maxVal, width, height }
}

const MAX_AV1_BATCH = 4

function defaultHeight10PoolSize() {
  return 2
}

type Height10QueueJob = {
  obuBytes: Uint8Array
  signal: AbortSignal
  priority: number
  isStale?: () => boolean
  resolve: (decoded: DecodedHeight10 | null) => void
}

type InFlightHeight10 = {
  job: Height10QueueJob
  settled: boolean
  copyTask: Promise<void> | null
}

function canCopyVideoFrame(frame: VideoFrame) {
  return (
    typeof frame.format === 'string' &&
    frame.format.includes('10') &&
    typeof frame.allocationSize === 'function' &&
    typeof frame.copyTo === 'function'
  )
}

class SingleAv1Height10Decoder {
  private decoder: VideoDecoder | null = null
  private supported: boolean | null = null
  private inFlight = new Map<number, InFlightHeight10>()
  private inFlightOrder: InFlightHeight10[] = []
  private ts = 1
  private destroyed = false
  busy = false
  private readonly tileSize: number

  constructor(tileSize = VIRTUAL_TILE_SIZE) {
    this.tileSize = tileSize
  }

  private ensureDecoder(): VideoDecoder | null {
    if (this.destroyed || this.supported === false) return null
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      this.supported = false
      return null
    }
    if (!this.decoder || this.decoder.state === 'closed') {
      try {
        const vd = new VideoDecoder({
          output: frame => this.handleOutput(frame),
          error: () => {
            if (this.decoder === vd) this.decoder = null
            this.failAllInFlight()
          },
        })
        vd.configure({
          codec: 'av01.0.04M.10',
          codedWidth: this.tileSize,
          codedHeight: this.tileSize,
          // Hardware AV1 decoders reject monochrome YUV400 10-bit; prefer-software routes directly to
          // Chromium's libdav1d where batch-fed keyframes engage native frame-level multithreading.
          hardwareAcceleration: 'prefer-software',
        })
        this.decoder = vd
        this.supported = true
      } catch {
        this.supported = false
        return null
      }
    }
    return this.decoder
  }

  private takeInFlightForFrame(frame: VideoFrame): InFlightHeight10 | null {
    const ts = frame.timestamp
    if (typeof ts === 'number') {
      const matched = this.inFlight.get(ts)
      if (matched) {
        this.inFlight.delete(ts)
        return matched
      }
    }
    for (const entry of this.inFlightOrder) {
      if (!entry.settled && !entry.copyTask) return entry
    }
    return null
  }

  private handleOutput(frame: VideoFrame) {
    const entry = this.takeInFlightForFrame(frame)
    if (!entry || this.destroyed || entry.job.signal.aborted || !canCopyVideoFrame(frame)) {
      frame.close()
      if (entry && !entry.settled) {
        entry.settled = true
        entry.job.resolve(null)
      }
      return
    }
    // Start copyTo immediately while libdav1d decodes the rest of the batch so early tiles
    // reach GPU upload without waiting for the batch flush to complete.
    entry.copyTask = this.copyAndSettle(entry, frame)
  }

  private async copyAndSettle(entry: InFlightHeight10, frame: VideoFrame) {
    let decoded: DecodedHeight10 | null = null
    try {
      const format = frame.format ?? ''
      const width = Math.min(this.tileSize, frame.displayWidth || this.tileSize)
      const height = Math.min(this.tileSize, frame.displayHeight || this.tileSize)
      const buf = new ArrayBuffer(frame.allocationSize())
      const layout = await frame.copyTo(buf)
      if (!this.destroyed && !entry.job.signal.aborted && layout.length > 0 && width > 0 && height > 0) {
        decoded = height10Plane(buf, layout[0], width, height, format)
      }
    } catch {
      // Fall back to 8-bit AVIF decode on transient copyTo error.
    } finally {
      frame.close()
      if (!entry.settled) {
        entry.settled = true
        entry.job.resolve(decoded)
      }
    }
  }

  private failAllInFlight() {
    this.inFlight.clear()
    for (const entry of this.inFlightOrder) {
      if (!entry.settled) {
        entry.settled = true
        entry.job.resolve(null)
      }
    }
    this.inFlightOrder.length = 0
  }

  async decodeBatch(jobs: Height10QueueJob[]) {
    this.busy = true
    const vd = this.ensureDecoder()
    if (!vd) {
      for (const job of jobs) job.resolve(null)
      this.busy = false
      return
    }
    const entries: InFlightHeight10[] = []
    this.inFlight.clear()
    this.inFlightOrder = entries
    try {
      for (const job of jobs) {
        if (this.destroyed || job.signal.aborted || job.isStale?.()) {
          job.resolve(null)
          continue
        }
        const ts = this.ts++
        const entry: InFlightHeight10 = { job, settled: false, copyTask: null }
        entries.push(entry)
        this.inFlight.set(ts, entry)
        vd.decode(new EncodedVideoChunk({ type: 'key', timestamp: ts, data: job.obuBytes }))
      }
      if (entries.length > 0) {
        // One coalesced flush per batch lets libdav1d frame-thread the entire burst while still
        // guaranteeing zero-output chunks never hang waiting for a frame.
        await vd.flush()
      }
    } catch {
      if (this.decoder === vd) this.decoder = null
    } finally {
      const copyTasks = entries.map(e => e.copyTask).filter((t): t is Promise<void> => t !== null)
      if (copyTasks.length > 0) await Promise.all(copyTasks)
      this.failAllInFlight()
      this.busy = false
    }
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.failAllInFlight()
    if (this.decoder && this.decoder.state !== 'closed') {
      try {
        this.decoder.close()
      } catch {
        // ignore close errors on shutdown
      }
    }
    this.decoder = null
  }
}

/**
 * Priority-batched pool of WebCodecs `VideoDecoder('av01.0.04M.10')` streams.
 * Coalesces concurrent 10-bit elevation keyframes by viewport priority, drops stale panned-away
 * tiles before decoding, and batch-feeds `libdav1d` so frame-level multithreading overlaps
 * decoding with streaming `VideoFrame.copyTo()`.
 */
export class Av1Height10Decoder {
  private readonly workers: SingleAv1Height10Decoder[]
  private readonly pending: Height10QueueJob[] = []
  private dispatchQueued = false
  private destroyed = false

  constructor(tileSize = VIRTUAL_TILE_SIZE, poolSize = defaultHeight10PoolSize()) {
    const count = Math.max(1, poolSize)
    this.workers = Array.from({ length: count }, () => new SingleAv1Height10Decoder(tileSize))
  }

  decode(
    obuBytes: Uint8Array,
    signal: AbortSignal,
    priority = 0,
    isStale?: () => boolean,
  ): Promise<DecodedHeight10 | null> {
    if (this.destroyed || signal.aborted || isStale?.()) return Promise.resolve(null)
    return new Promise(resolve => {
      this.pending.push({ obuBytes, signal, priority, isStale, resolve })
      if (!this.dispatchQueued) {
        this.dispatchQueued = true
        queueMicrotask(() => {
          this.dispatchQueued = false
          this.dispatch()
        })
      }
    })
  }

  private prunePending() {
    let write = 0
    for (let i = 0; i < this.pending.length; i++) {
      const job = this.pending[i]
      if (this.destroyed || job.signal.aborted || job.isStale?.()) {
        job.resolve(null)
      } else {
        this.pending[write++] = job
      }
    }
    this.pending.length = write
  }

  private dispatch() {
    this.prunePending()
    if (this.destroyed || this.pending.length === 0) return
    const idle = this.workers.filter(w => !w.busy)
    if (idle.length === 0) return
    if (this.pending.length > 1) {
      this.pending.sort((a, b) => a.priority - b.priority)
    }
    // Split ready bursts across idle decoders so both libdav1d frame-threading and multi-context
    // parallelism stay saturated while keeping high-priority viewport tiles at the front.
    const batchSize = Math.min(MAX_AV1_BATCH, Math.max(1, Math.ceil(this.pending.length / idle.length)))
    for (const worker of idle) {
      if (this.pending.length === 0) break
      const batch = this.pending.splice(0, batchSize)
      void worker.decodeBatch(batch).then(() => {
        if (!this.destroyed && this.pending.length > 0) this.dispatch()
      })
    }
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    for (const job of this.pending) job.resolve(null)
    this.pending.length = 0
    for (const w of this.workers) w.destroy()
  }
}

export type Ecv3DecodeRequest = { signal: AbortSignal; priority: number; isStale: () => boolean }

type AlbedoJob = Ecv3DecodeRequest & {
  bytes: Uint8Array
  resolve: (frame: VideoFrame | null) => void
}

function obsoleteAlbedoJob(job: Ecv3DecodeRequest): boolean {
  return job.signal.aborted || job.isStale()
}

/** A software AV1 stream for opaque still-image keyframes, ordered by viewport priority. */
export class Av1OpaqueAlbedoDecoder {
  private readonly pending: AlbedoJob[] = []
  private readonly inFlight = new Map<number, AlbedoJob>()
  private decoder: VideoDecoder | null = null
  private timestamp = 0
  private draining = false
  private unavailable = false
  private destroyed = false

  private readonly tileSize: number

  constructor(tileSize = VIRTUAL_TILE_SIZE) {
    this.tileSize = tileSize
  }

  decode(bytes: Uint8Array, request: Ecv3DecodeRequest): Promise<VideoFrame | null> {
    if (this.destroyed || this.unavailable || obsoleteAlbedoJob(request)) return Promise.resolve(null)
    return new Promise(resolve => {
      this.pending.push({ ...request, bytes, resolve })
      if (!this.draining) {
        this.draining = true
        queueMicrotask(() => void this.drain())
      }
    })
  }

  private open(): VideoDecoder | null {
    if (this.unavailable) return null
    if (this.decoder && this.decoder.state !== 'closed') return this.decoder
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      this.unavailable = true
      return null
    }
    try {
      const decoder = new VideoDecoder({
        output: frame => {
          if (this.decoder === decoder) this.deliver(frame)
          else frame.close()
        },
        error: error => {
          if (this.decoder !== decoder) return
          this.decoder = null
          if (error.name === 'NotSupportedError') this.unavailable = true
          this.settleInFlight()
        },
      })
      this.decoder = decoder
      decoder.configure({
        codec: 'av01.0.04M.08',
        codedWidth: this.tileSize,
        codedHeight: this.tileSize,
        hardwareAcceleration: 'prefer-software',
        colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'smpte170m', fullRange: true },
      })
      return decoder
    } catch {
      this.unavailable = true
      this.closeDecoder()
      return null
    }
  }

  private deliver(frame: VideoFrame) {
    const job = this.inFlight.get(frame.timestamp)
    this.inFlight.delete(frame.timestamp)
    if (
      !job ||
      this.destroyed ||
      obsoleteAlbedoJob(job) ||
      frame.displayWidth <= 0 ||
      frame.displayHeight <= 0 ||
      frame.displayWidth > this.tileSize ||
      frame.displayHeight > this.tileSize
    ) {
      frame.close()
      job?.resolve(null)
      return
    }
    job.resolve(frame)
  }

  private async drain() {
    while (!this.destroyed && this.pending.length > 0) {
      this.pending.sort((a, b) => a.priority - b.priority)
      await this.decodeBatch(this.pending.splice(0, MAX_AV1_BATCH))
    }
    this.draining = false
  }

  private async decodeBatch(jobs: AlbedoJob[]) {
    const ready = jobs.filter(job => {
      if (!obsoleteAlbedoJob(job)) return true
      job.resolve(null)
      return false
    })
    if (ready.length === 0) return
    const decoder = this.open()
    for (const job of ready) this.inFlight.set(++this.timestamp, job)
    try {
      if (!decoder) return
      for (const [timestamp, job] of this.inFlight) {
        decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp, data: job.bytes }))
      }
      await decoder.flush()
    } catch {
      this.closeDecoder()
    } finally {
      this.settleInFlight()
    }
  }

  private settleInFlight() {
    for (const job of this.inFlight.values()) job.resolve(null)
    this.inFlight.clear()
  }

  private closeDecoder() {
    const decoder = this.decoder
    this.decoder = null
    if (decoder && decoder.state !== 'closed') decoder.close()
  }

  destroy() {
    this.destroyed = true
    for (const job of this.pending.splice(0)) job.resolve(null)
    this.settleInFlight()
    this.closeDecoder()
  }
}
