import { freezePlanetaryShaderPoint, type PlanetaryShaderData } from '../earth-score/planetShaderSchema.ts'
import type { ScoreSite } from '../shader-test/computed-score-layout.ts'
import type { ScoreDataset } from './workspaceAssets.ts'

export type ResultsExportSnapshot = Readonly<{
  source: string
  dataset: ScoreDataset
  sites: readonly ScoreSite[]
  points?: PlanetaryShaderData
}>

export type ResultsExportFormat = 'csv' | 'json'

function replaySource(source: string, points?: PlanetaryShaderData) {
  if (!points?.calls.length) return source
  const frozen = points.samples.map(freezePlanetaryShaderPoint)
  const calls = [...points.calls].sort((a, b) => a.offset - b.offset)
  const parts: string[] = []
  let cursor = 0
  for (const { offset, length, slot } of calls) {
    parts.push(source.slice(cursor, offset), frozen[slot])
    cursor = offset + length
  }
  parts.push(source.slice(cursor))
  return parts.join('')
}

export function serializeResults(snapshot: ResultsExportSnapshot, format: ResultsExportFormat) {
  const results = snapshot.sites.map(({ latitude, longitude, score }, index) => ({
    rank: index + 1,
    latitude,
    longitude,
    score,
  }))
  if (format === 'csv') {
    const rows = results.map(({ rank, latitude, longitude, score }) => `${rank},${latitude},${longitude},${score}`)
    return ['rank,latitude,longitude,score', ...rows, ''].join('\r\n')
  }

  const { dataset, source, points } = snapshot
  const planetaryReferences =
    points?.samples.map(({ body, latitude, longitude, partial }) => ({
      body,
      latitude,
      longitude,
      partial: partial === true,
    })) ?? []
  return (
    JSON.stringify(
      {
        schemaVersion: 1,
        dataset,
        ranking: 'regional-peaks',
        results,
        wgsl: source,
        replayWgsl: replaySource(source, points),
        planetaryReferences,
      },
      null,
      2,
    ) + '\n'
  )
}

export function downloadResults(snapshot: ResultsExportSnapshot, format: ResultsExportFormat, fileId: string) {
  const type = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8'
  const blob = new Blob([serializeResults(snapshot, format)], { type })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `terra-${fileId.replace(/[^a-zA-Z0-9_-]/g, '-')}-results.${format}`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
