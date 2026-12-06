import type { EarthScore, ScoreChunk } from '../earth-score/index.ts'
import { GRID_COLS, GRID_ROWS, parseSiteKey, PIXELS_PER_SITE, type ScoreLayout } from '../earth-score/layout.ts'
import { SCORE_MAX } from '../earth-score/scoring.ts'
import { MISSING, SIZE } from './world-grid.ts'

export const tileCells = PIXELS_PER_SITE
export const scoreMipCount = Math.floor(Math.log2(SIZE)) + 1
export const maxBatchLayers = 64

/** The highest-scoring cell of one half MODIS tile: a global address and its quantized score code. */
export type ScorePeak = Readonly<{ address: number; code: number }>
export type ScoreSite = Readonly<{ latitude: number; longitude: number; score: number }>

/**
 * Decode the per-half-tile peak words published by the score map pass, highest score first.
 * A tile address needs 17 bits, so the GPU keeps one word per half tile: the score code + 1
 * in the high 16 bits and 65535 minus the low 16 pixel bits below, with zero for an empty half.
 * Half order is address order, so ties keep the lowest address, as the single best peak did.
 */
export function decodeScorePeaks(words: Uint32Array): ScorePeak[] {
  const peaks: ScorePeak[] = []
  for (const [half, word] of words.entries()) {
    if (!word) continue
    peaks.push({
      address: (half >>> 1) * tileCells + (half % 2) * 65536 + 65535 - (word & 65535),
      code: (word >>> 16) - 1,
    })
  }
  return peaks.sort((a, b) => b.code - a.code || a.address - b.address)
}

/**
 * Centers of up to `limit` ranked peaks. These are regional maxima (one per half MODIS tile),
 * not the globally highest cells; peaks outside the valid sinusoidal grid are skipped.
 */
export function topScoreSites(
  layout: Pick<ScoreLayout, 'locate'>,
  peaks: readonly ScorePeak[],
  limit: number,
): ScoreSite[] {
  const sites: ScoreSite[] = []
  for (const { address, code } of peaks) {
    if (sites.length >= limit) break
    const center = layout.locate(address)?.center
    if (center) sites.push({ latitude: center.latitude, longitude: center.longitude, score: code / SCORE_MAX })
  }
  return sites
}

export type ScoreBatch = {
  chunk: ScoreChunk
  chunkTile: number
  firstSite: number
  bank: number
  layer: number
  layers: number
}

export function computedScoreLayout(earth: Pick<EarthScore, 'chunks' | 'layout'>, bankSize: number, bankCount: number) {
  const { layout, chunks } = earth
  if (
    layout.tileSize !== SIZE ||
    layout.rows !== layout.sites.length * tileCells ||
    !layout.rows ||
    layout.sites.length > bankSize * bankCount
  ) {
    throw new Error('Earth Score does not match the lab’s native score grid.')
  }
  const lookup = new Uint16Array(GRID_COLS * GRID_ROWS).fill(MISSING)
  layout.sites.forEach((site, index) => {
    const { h, v } = parseSiteKey(site)
    lookup[v * GRID_COLS + h] = index
  })
  const batches: ScoreBatch[] = []
  let nextSite = 0
  for (const chunk of chunks) {
    const tiles = chunk.rows / tileCells
    if (
      chunk.firstAddress !== nextSite * tileCells ||
      !Number.isInteger(tiles) ||
      tiles < 1 ||
      chunk.scores.size < chunk.rows * 4
    )
      throw new Error('Invalid Earth Score chunk layout.')
    for (let chunkTile = 0; chunkTile < tiles; ) {
      const layer = nextSite % bankSize
      const layers = Math.min(tiles - chunkTile, bankSize - layer, maxBatchLayers)
      batches.push({ chunk, chunkTile, firstSite: nextSite, bank: Math.floor(nextSite / bankSize), layer, layers })
      nextSite += layers
      chunkTile += layers
    }
  }
  if (nextSite !== layout.sites.length) throw new Error('Incomplete Earth Score chunk layout.')
  const bytesPerTile = Array.from({ length: scoreMipCount }, (_, lod) => (SIZE >> lod) ** 2 * 2).reduce(
    (total, bytes) => total + bytes,
    0,
  )
  return { lookup, batches, bytes: bytesPerTile * layout.sites.length }
}
