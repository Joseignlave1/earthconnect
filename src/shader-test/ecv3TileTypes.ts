import {
  decodeEcv3Albedo,
  decodeEcv3Bitmap,
  decodeEcv3DualAlbedo,
  decodeEcv3DualBitmaps,
  ecv3TileKey,
  isEcv3GrayscaleAlbedo,
  isEcv3RieszResidual,
  unpackEcv3RieszParams,
  type DecodedHeight10,
  type Ecv3Pack,
  type Ecv3Template,
  type Ecv3TileEntry,
} from './ecv3.ts'
import type { Av1OpaqueAlbedoDecoder, Ecv3DecodeRequest } from './ecv3Decoders.ts'
import type { TilePageDirty, TileVec3 } from './virtual-tiles.ts'

export type DecodedAlbedo = {
  kind: 'albedo'
  image: ImageBitmap | VideoFrame
  alphaImage?: ImageBitmap | VideoFrame
  grayscale: boolean
  fallback?: () => Promise<{ bitmap: ImageBitmap; alphaBitmap?: ImageBitmap }>
}
export type DecodedHeight = { kind: 'height'; image: DecodedHeight10 | ImageBitmap }
export type DecodedRiesz = {
  kind: 'riesz'
  image: ImageBitmap | VideoFrame
  fallback?: () => Promise<ImageBitmap>
}
export type DecodedTile = DecodedAlbedo | DecodedHeight | DecodedRiesz

export function closeDecodedTile(tile: DecodedTile) {
  if ('close' in tile.image) tile.image.close()
  if (tile.kind === 'albedo') tile.alphaImage?.close()
}

export async function decodeEcv3RieszTile(
  tpl: Ecv3Template,
  bytes: Uint8Array,
  decoder: Av1OpaqueAlbedoDecoder | null,
  request: Ecv3DecodeRequest,
): Promise<DecodedRiesz | null> {
  const decoded = await decodeEcv3Albedo(tpl, bytes, decoder, request)
  if (!decoded) return null
  return 'frame' in decoded
    ? {
        kind: 'riesz',
        image: decoded.frame,
        fallback: () => decodeEcv3Bitmap(tpl, bytes),
      }
    : { kind: 'riesz', image: decoded.bitmap }
}

/** Ensure every Riesz residual tile in `queue` has its missing ancestors demanded with higher priority. */
export function expandEcv3RieszAncestors<B extends string>(
  bodies: Record<B, Ecv3BodyState>,
  normalSlots: readonly (Ecv3TileSlot<B> | null)[],
  frameCounter: number,
  demand: Set<string>,
  queue: Ecv3TileJob<B>[],
) {
  if (queue.length === 0) return
  const queuedByKey = new Map<string, Ecv3TileJob<B>>()
  for (const job of queue) queuedByKey.set(`${job.body}:${job.key}`, job)
  const initialLen = queue.length
  let added = false
  for (let i = 0; i < initialLen; i++) {
    const child = queue[i]
    if (child.kind !== 1 || child.level <= 0) continue
    const state = bodies[child.body]
    let entry = state.index.get(child.key)
    let curLevel = child.level
    let curTx = child.tx
    let curTy = child.ty
    let depth = 0
    while (entry && isEcv3RieszResidual(entry) && curLevel > 0) {
      curLevel--
      curTx >>= 1
      curTy >>= 1
      depth++
      const pKey = ecv3TileKey(1, curLevel, curTx, curTy)
      const pEntry = state.index.get(pKey)
      if (!pEntry) break
      const demandId = `${child.body}:${pKey}`
      demand.add(demandId)
      const residentSlot = state.residentNormal.get(pKey)
      if (residentSlot !== undefined) {
        const slot = normalSlots[residentSlot]
        if (slot) slot.lastUsed = frameCounter
        break
      }
      const targetPriority = child.priority - 0.01 * depth
      const existing = queuedByKey.get(demandId)
      if (existing) {
        if (targetPriority < existing.priority) existing.priority = targetPriority
      } else {
        const ancestorJob: Ecv3TileJob<B> = {
          body: child.body,
          kind: 1,
          key: pKey,
          level: curLevel,
          tx: curTx,
          ty: curTy,
          priority: targetPriority,
        }
        queue.push(ancestorJob)
        queuedByKey.set(demandId, ancestorJob)
        added = true
      }
      entry = pEntry
    }
  }
  if (added) queue.sort((a, b) => a.priority - b.priority)
}

export function isWaitingOnEcv3RieszParent<B extends string>(
  bodies: Record<B, Ecv3BodyState>,
  item: { job: Ecv3TileJob<B>; entry: Ecv3TileEntry; tile: DecodedTile },
): boolean {
  if (item.tile.kind !== 'riesz' || !isEcv3RieszResidual(item.entry) || item.job.level <= 0) return false
  const state = bodies[item.job.body]
  const pKey = ecv3TileKey(1, item.job.level - 1, item.job.tx >> 1, item.job.ty >> 1)
  return state.index.has(pKey) && !state.residentNormal.has(pKey)
}

export function createEcv3BodyStates<B extends string>(
  cfg: Ecv3TileCacheConfig<B>,
  createPageTable: (
    body: B,
  ) => Pick<
    Ecv3BodyState,
    'pageTexture' | 'pageData' | 'pageAlbedoView' | 'pageNormalView' | 'pageDirty' | 'pagePaintLevel'
  >,
): Record<B, Ecv3BodyState> {
  const bodies = {} as Record<B, Ecv3BodyState>
  for (const body of cfg.bodies) {
    bodies[body] = {
      packs: Array(cfg.packCount).fill(null),
      loadingPacks: new Set(),
      failedPacks: new Set(),
      index: new Map(),
      residentAlbedo: new Map(),
      residentNormal: new Map(),
      inFlight: new Set(),
      ...createPageTable(body),
      viewMaxLevel: cfg.levelCount - 1,
      indexed: false,
      indexRevision: 0,
      lastEye: null,
      lastMpp: Infinity,
    }
  }
  return bodies
}

export function makeEcv3FallbackDecoder(tile: DecodedAlbedo | DecodedRiesz): (() => Promise<DecodedTile>) | null {
  if (tile.kind === 'albedo') {
    const fb = tile.fallback
    if (!fb) return null
    const gs = tile.grayscale
    return async () => {
      const { bitmap: image, alphaBitmap: alphaImage } = await fb()
      return { kind: 'albedo', image, alphaImage, grayscale: gs }
    }
  }
  const fb = tile.fallback
  if (!fb) return null
  return async () => ({ kind: 'riesz', image: await fb() })
}

export function buildEcv3RieszUploadOpts<B extends string>(
  job: Ecv3TileJob<B>,
  entry: Ecv3TileEntry,
  state: Ecv3BodyState,
  cfg: { baseCols: number; baseRows: number; levelCount: number; radiusMeters: number },
) {
  const { scale, nzPower } = unpackEcv3RieszParams(entry.aux)
  const residual = isEcv3RieszResidual(entry) && job.level > 0
  const parentKey = residual ? ecv3TileKey(1, job.level - 1, job.tx >> 1, job.ty >> 1) : null
  const parentNormalSlot = parentKey !== null ? (state.residentNormal.get(parentKey) ?? -1) : -1
  const hasParent = residual && parentNormalSlot >= 0
  return {
    scale,
    nzPower: hasParent ? nzPower : 0,
    radiusMeters: cfg.radiusMeters,
    cols: cfg.baseCols << job.level,
    rows: cfg.baseRows << job.level,
    tx: job.tx,
    ty: job.ty,
    hasParent,
    body: job.body,
    key: job.key,
    parentKey,
    parentNormalSlot,
    isNonLeaf: job.level < cfg.levelCount - 1,
  }
}

export async function decodeEcv3AlbedoTile(
  tpl: Ecv3Template,
  alphaTpl: Ecv3Template | undefined,
  bytes: Uint8Array,
  decoder: Av1OpaqueAlbedoDecoder | null,
  request: Ecv3DecodeRequest,
): Promise<DecodedAlbedo | null> {
  if (alphaTpl) {
    const dual = await decodeEcv3DualAlbedo(tpl, alphaTpl, bytes, decoder, request)
    if (!dual) return null
    return 'frame' in dual
      ? {
          kind: 'albedo',
          image: dual.frame,
          alphaImage: dual.alphaFrame,
          grayscale: false,
          fallback: () => decodeEcv3DualBitmaps(tpl, alphaTpl, bytes),
        }
      : { kind: 'albedo', image: dual.bitmap, alphaImage: dual.alphaBitmap, grayscale: false }
  }
  const albedo = await decodeEcv3Albedo(tpl, bytes, decoder, request)
  if (!albedo) return null
  const grayscale = isEcv3GrayscaleAlbedo(tpl)
  return 'frame' in albedo
    ? {
        kind: 'albedo',
        image: albedo.frame,
        grayscale,
        fallback: async () => ({ bitmap: await decodeEcv3Bitmap(tpl, bytes) }),
      }
    : { kind: 'albedo', image: albedo.bitmap, grayscale }
}

export type Ecv3TileLoupe = { lon: number; lat: number; zoom: number }
export type Ecv3RayHit = { lon: number; lat: number; cosIncidence: number }
export type Ecv3ViewCamera = {
  eye: TileVec3
  right: TileVec3
  up: TileVec3
  back: TileVec3
  aspect: number
  intersect: (eye: TileVec3, right: TileVec3, up: TileVec3, back: TileVec3, sx: number, sy: number) => Ecv3RayHit | null
  morph: number
  planetary: boolean
}
export type Ecv3ViewMotion = {
  dx: number
  dy: number
  dz: number
  panSpeed: number
  zoomRatio: number
  moved: boolean
  prevMpp: number
}
export type Ecv3ViewRay = { lon: number; lat: number; effectiveMpp: number; priority: number }
export type Ecv3ViewDemand<B extends string> = {
  body: B
  camera: Ecv3ViewCamera
  state: Ecv3BodyState
  normalBias: number
  mpp: number
  l0TexelM: number
  entryThreshold: number
  selectionThreshold: number
  albedo: Map<number, Ecv3TileJob<B>>
  normal: Map<number, Ecv3TileJob<B>>
  onscreenMissing: number
  maxLevel: number
}
export type Ecv3ViewSampling = {
  halo: number
  priorityBias: number
  includeParent?: boolean
  primary?: boolean
  prewarm?: boolean
}
export type Ecv3TileTarget = { level: number; tx: number; ty: number; primary: boolean }
export type Ecv3ZoomCone<B extends string> = {
  body: B
  u: number
  v: number
  startLevel: number
  prefetchLoaded: boolean
  pendingPacks: Set<number>
}
export type Ecv3ViewAdmission<B extends string> = {
  zoomSuppressing: boolean
  frame: number
  nextDemand: Set<string>
  nextQueue: Ecv3TileJob<B>[]
}

export type Ecv3ViewSnapshot<B extends string> = {
  body: B
  eye: [number, number, number]
  back: [number, number, number]
  right: [number, number, number]
  aspect: number
  morph: number
  mpp: number
  loupeLon: number
  loupeLat: number
  loupeZoom: number
  indexRevision: number
  coneSettled: boolean
}

export function sameEcv3View<B extends string>(
  prev: Ecv3ViewSnapshot<B> | null,
  body: B,
  camera: { eye: TileVec3; back: TileVec3; right: TileVec3; aspect: number; morph: number },
  mpp: number,
  loupe: { lon: number; lat: number; zoom: number } | null | undefined,
  state: { indexRevision: number; coneSettled: boolean },
) {
  if (
    !prev ||
    prev.body !== body ||
    prev.indexRevision !== state.indexRevision ||
    prev.coneSettled !== state.coneSettled
  )
    return false
  const ratio = prev.mpp > 0 ? mpp / prev.mpp : 0
  if (
    Math.abs(ratio - 1) > 1e-4 ||
    Math.abs(camera.aspect - prev.aspect) > 1e-6 ||
    Math.abs(camera.morph - prev.morph) > 1e-6
  )
    return false
  const dEye = Math.hypot(camera.eye[0] - prev.eye[0], camera.eye[1] - prev.eye[1], camera.eye[2] - prev.eye[2])
  if (dEye > 1e-7) return false
  const dOri = Math.max(
    Math.abs(camera.back[0] - prev.back[0]),
    Math.abs(camera.back[1] - prev.back[1]),
    Math.abs(camera.back[2] - prev.back[2]),
    Math.abs(camera.right[0] - prev.right[0]),
    Math.abs(camera.right[1] - prev.right[1]),
    Math.abs(camera.right[2] - prev.right[2]),
  )
  if (dOri > 1e-6) return false
  const lZoom = loupe?.zoom ?? 0
  if (Math.abs(lZoom - prev.loupeZoom) > 1e-6) return false
  if (lZoom > 0 && loupe) {
    if (Math.abs(loupe.lon - prev.loupeLon) > 1e-6 || Math.abs(loupe.lat - prev.loupeLat) > 1e-6) return false
  }
  return true
}

export function writeEcv3ViewSnapshot<B extends string>(
  target: Ecv3ViewSnapshot<B> | null,
  body: B,
  camera: { eye: TileVec3; back: TileVec3; right: TileVec3; aspect: number; morph: number },
  mpp: number,
  loupe: { lon: number; lat: number; zoom: number } | null | undefined,
  state: { indexRevision: number; coneSettled: boolean },
): Ecv3ViewSnapshot<B> {
  const snap: Ecv3ViewSnapshot<B> = target ?? {
    body,
    eye: [0, 0, 0],
    back: [0, 0, 0],
    right: [0, 0, 0],
    aspect: 0,
    morph: 0,
    mpp: 0,
    loupeLon: 0,
    loupeLat: 0,
    loupeZoom: 0,
    indexRevision: -1,
    coneSettled: false,
  }
  snap.body = body
  snap.eye[0] = camera.eye[0]
  snap.eye[1] = camera.eye[1]
  snap.eye[2] = camera.eye[2]
  snap.back[0] = camera.back[0]
  snap.back[1] = camera.back[1]
  snap.back[2] = camera.back[2]
  snap.right[0] = camera.right[0]
  snap.right[1] = camera.right[1]
  snap.right[2] = camera.right[2]
  snap.aspect = camera.aspect
  snap.morph = camera.morph
  snap.mpp = mpp
  snap.loupeLon = loupe?.lon ?? 0
  snap.loupeLat = loupe?.lat ?? 0
  snap.loupeZoom = loupe?.zoom ?? 0
  snap.indexRevision = state.indexRevision
  snap.coneSettled = state.coneSettled
  return snap
}

export type Ecv3TileSlot<B extends string> = {
  body: B
  kind: 0 | 1
  key: number
  level: number
  tx: number
  ty: number
  lastUsed: number
  readyAt: number
}

export type Ecv3TileJob<B extends string> = {
  body: B
  kind: 0 | 1
  key: number
  level: number
  tx: number
  ty: number
  priority: number
}

export type Ecv3BodyState = {
  packs: (Ecv3Pack | null)[]
  loadingPacks: Set<number>
  failedPacks: Set<number>
  index: Map<number, Ecv3TileEntry>
  residentAlbedo: Map<number, number>
  residentNormal: Map<number, number>
  inFlight: Set<number>
  pageData: Uint8Array<ArrayBuffer>
  pageAlbedoView: Uint8Array<ArrayBuffer>
  pageNormalView: Uint8Array<ArrayBuffer>
  pageTexture: GPUTexture
  pageDirty: readonly [TilePageDirty, TilePageDirty]
  pagePaintLevel: number
  viewMaxLevel: number
  indexed: boolean
  indexRevision: number
  lastEye: [number, number, number] | null
  lastMpp: number
}

export type Ecv3TileCacheConfig<B extends string> = {
  bodies: readonly B[]
  baseCols: number
  baseRows: number
  levelCount: number
  packCount: number
  slotCapacity: number
  fadeStride: number
  labelPrefix: string
  storage: 'separate' | 'combined'
}
