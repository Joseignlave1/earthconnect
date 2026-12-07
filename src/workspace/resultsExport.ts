import { geographicPredicate, type GeographicRegion } from '../earth-score/custom-shader.ts'
import { wgslTokens } from '../earth-score/wgslLex.ts'
import { freezePlanetaryShaderPoint, type PlanetaryShaderData } from '../earth-score/planetShaderSchema.ts'
import type { ScoreSite } from '../shader-test/computed-score-layout.ts'
import type { ScoreDataset } from './workspaceAssets.ts'

export type ResultsExportSnapshot = Readonly<{
  runId: number
  region: GeographicRegion | null
  source: string
  dataset: ScoreDataset
  sites: readonly ScoreSite[]
  points?: PlanetaryShaderData
}>

export type ResultsExportFormat = 'csv' | 'json'

type SourceEdit = { offset: number; length: number; replacement: string }

function replaySource({ source, points, region }: ResultsExportSnapshot) {
  if (!points?.calls.length && !region) return source
  const tokens = [...wgslTokens(source)]
  const names = new Set(tokens.filter(token => token.identifier).map(token => token.text))
  function freshName(base: string) {
    let index = 0
    let name = base
    while (names.has(name)) name = `${base}_${++index}`
    names.add(name)
    return name
  }

  const helpers: string[] = []
  const edits: SourceEdit[] = []
  if (points) {
    const aliases = points.samples.map((sample, index) => {
      const name = freshName(`ec_replay_point_${index}`)
      const type = sample.body === 'moon' ? 'MoonPoint' : 'MarsPoint'
      helpers.push(`fn ${name}() -> ${type} {
  return ${freezePlanetaryShaderPoint(sample)};
}`)
      return name
    })
    for (const { offset, length, slot } of points.calls)
      edits.push({ offset, length, replacement: `${aliases[slot]}()` })
  }

  if (region) {
    const alias = freshName('ec_replay_score')
    // Only the exported entry is masked. Calls in the original module retain their original behavior.
    for (const [index, token] of tokens.entries()) {
      if (token.text === 'score' && tokens[index + 1]?.text === '(') {
        edits.push({ offset: token.offset, length: token.text.length, replacement: alias })
      }
    }
    helpers.push(`fn score(cell: EarthCell) -> f32 {
  let result = ${alias}(cell);
  let inside = ${geographicPredicate(region, 'cell.latitude_deg', 'cell.longitude_deg')};
  return select(NO_SCORE, result, inside);
}`)
  }
  const parts: string[] = []
  let cursor = 0
  for (const { offset, length, replacement } of edits.sort((a, b) => a.offset - b.offset)) {
    parts.push(source.slice(cursor, offset), replacement)
    cursor = offset + length
  }
  return parts.join('') + [source.slice(cursor), ...helpers].join('\n\n')
}

export function exportStatus(
  snapshot: ResultsExportSnapshot | null,
  source: string,
  latestRunId: number,
  busy: boolean,
) {
  if (!snapshot) return ''
  const previous = busy || snapshot.source !== source || snapshot.runId !== latestRunId
  return [snapshot.sites.length === 0 && 'No results', previous && 'Exports last successful run']
    .filter(Boolean)
    .join(' · ')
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
        runId: snapshot.runId,
        region: snapshot.region,
        ranking: 'regional-peaks',
        results,
        wgsl: source,
        replayWgsl: replaySource(snapshot),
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
