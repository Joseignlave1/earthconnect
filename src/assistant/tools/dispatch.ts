import { raceAbort } from '../../earth-score/abort.ts'
import { DEFAULT_SCORE_SHADER, EARTH_CELL_FIELDS } from '../../earth-score/custom-shader.ts'
import { canonicalPoint } from '../../earth-score/planetaryCoordinates.ts'
import { formatPointCall } from '../../workspace/planetaryPointCache.ts'
import { TOOL_LIMITS } from './contract.ts'
import type {
  AssistantToolHost,
  Coordinates,
  ScoreSummary,
  ToolDiagnostic,
  ToolError,
  ToolErrorCode,
  ToolInput,
  ToolName,
  ToolOutput,
  ToolResult,
} from './contract.ts'
import { limitResult, roundCoordinate, roundMeasurement, roundScore } from './format.ts'
import { applyEdits, sourceVersion } from './patch.ts'
import { validateToolInput } from './validate.ts'
import { buildWgslReference } from './wgslReference.ts'

/** An operational failure with a fixed contract code; hosts throw it, dispatch converts it. */
export class ToolFailure extends Error {
  readonly code: ToolErrorCode
  readonly details?: ToolError['details']

  constructor(code: ToolErrorCode, message: string, details?: ToolError['details']) {
    super(message)
    this.name = 'ToolFailure'
    this.code = code
    this.details = details
  }
}

const allEarthFields = EARTH_CELL_FIELDS.filter(field => field.kind !== 'coordinate').map(field => field.name)
const severityRank = { error: 0, warning: 1, info: 2 } as const
const maxLineText = 200

type Context = { host: AssistantToolHost; signal: AbortSignal }
type Handlers = { [N in ToolName]: (input: ToolInput<N>, context: Context) => ToolOutput<N> | Promise<ToolOutput<N>> }

export function countLines(source: string) {
  return 1 + (source.match(/\r\n|\r|\n/g)?.length ?? 0)
}

function coordinate(value: number) {
  return roundCoordinate(value) ?? 0
}

function coordinates({ latitude, longitude }: Coordinates): Coordinates {
  return { latitude: coordinate(latitude), longitude: coordinate(longitude) }
}

function score(value: number) {
  return roundScore(value) ?? 0
}

function measurement(value: number | null | undefined) {
  return value === null || value === undefined ? null : roundMeasurement(value)
}

function requireFile({ host }: Context, fileId: string) {
  const file = host.readFile(fileId)
  if (!file) {
    throw new ToolFailure(
      'FILE_NOT_FOUND',
      `File ${fileId} was not found. Call read_shader_files to list the current file IDs.`,
      { fileId },
    )
  }
  return file
}

function requireOptionalFile(context: Context, fileId: string | undefined) {
  if (fileId !== undefined) requireFile(context, fileId)
}

function notAvailable(message: string): never {
  throw new ToolFailure('NOT_AVAILABLE', message)
}

function summary(value: ScoreSummary): ScoreSummary {
  const { p50, p90, p99, p999 } = value.quantiles
  return {
    ...value,
    best: score(value.best),
    quantiles: { p50: score(p50), p90: score(p90), p99: score(p99), p999: score(p999) },
  }
}

/** Errors first, at most 20, 1-based positions, and line text capped at 200 characters. */
export function limitDiagnostics(diagnostics: readonly ToolDiagnostic[]) {
  const sorted = [...diagnostics].sort((a, b) => severityRank[a.severity] - severityRank[b.severity])
  return {
    diagnostics: sorted.slice(0, TOOL_LIMITS.maxDiagnostics).map(diagnostic => ({
      ...diagnostic,
      line: Math.max(1, Math.trunc(diagnostic.line)),
      column: Math.max(1, Math.trunc(diagnostic.column)),
      lineText: diagnostic.lineText.slice(0, maxLineText),
    })),
    truncated: sorted.length > TOOL_LIMITS.maxDiagnostics,
  }
}

async function runShader({ fileId }: ToolInput<'run_shader'>, context: Context): Promise<ToolOutput<'run_shader'>> {
  requireFile(context, fileId)
  const timeout = AbortSignal.timeout(TOOL_LIMITS.runTimeoutMs)
  const signal = AbortSignal.any([context.signal, timeout])
  let outcome: ToolOutput<'run_shader'>
  try {
    outcome = await raceAbort(context.host.runShader(fileId, signal), signal)
  } catch (error) {
    if (timeout.aborted && !context.signal.aborted) {
      context.host.cancelRun(fileId, signal)
      throw new ToolFailure(
        'TIMEOUT',
        `The run exceeded ${TOOL_LIMITS.runTimeoutMs / 1000} seconds and was cancelled. Simplify the shader and retry deliberately.`,
      )
    }
    throw error
  }
  const { diagnostics, truncated } = limitDiagnostics(outcome.diagnostics)
  const base = {
    fileId,
    diagnostics,
    partialPlanetaryData: outcome.partialPlanetaryData,
    ...(truncated && { truncated }),
  }
  return outcome.status === 'ok'
    ? { ...base, status: 'ok', summary: summary(outcome.summary) }
    : { ...base, status: outcome.status, summary: null }
}

const handlers: Handlers = {
  get_wgsl_reference: () => ({ reference: buildWgslReference() }),

  read_shader_files: ({ fileIds }, context) => {
    if (!fileIds) {
      return {
        files: context.host.listFiles().map(({ id, name, kind, closed, source }) => ({
          id,
          name,
          kind,
          closed,
          lineCount: countLines(source),
          version: sourceVersion(source),
        })),
      }
    }
    return {
      files: [...new Set(fileIds)].map(fileId => {
        const { id, name, source } = requireFile(context, fileId)
        const truncated = source.length > TOOL_LIMITS.maxSourceChars
        return {
          id,
          name,
          version: sourceVersion(source),
          source: truncated ? source.slice(0, TOOL_LIMITS.maxSourceChars) : source,
          truncated,
        }
      }),
    }
  },

  // Reading, version checking, and writing stay synchronous so no other edit can interleave.
  edit_shader: ({ fileId, baseVersion, edits }, context) => {
    const { source } = requireFile(context, fileId)
    const currentVersion = sourceVersion(source)
    if (currentVersion !== baseVersion) {
      throw new ToolFailure(
        'VERSION_CONFLICT',
        `The file changed since version ${baseVersion}. Read it again and rebase the edits on version ${currentVersion}.`,
        { currentVersion },
      )
    }
    const patched = applyEdits(source, edits)
    if (!patched.ok) throw new ToolFailure(patched.error.code, patched.error.message, patched.error.details)
    context.host.writeFile(fileId, patched.source)
    return {
      fileId,
      version: sourceVersion(patched.source),
      lineCount: countLines(patched.source),
      changedLines: patched.changedLines,
    }
  },

  create_shader: ({ name, kind = 'shader', source }, { host }) => {
    const taken = host.listFiles().find(file => file.name.toLowerCase() === name.toLowerCase())
    if (taken) {
      throw new ToolFailure('NAME_TAKEN', `${taken.name} already exists. Choose another .wgsl name.`, { name })
    }
    const text = source ?? (kind === 'shader' ? DEFAULT_SCORE_SHADER : '')
    const { id } = host.createFile(name, kind, text)
    return { fileId: id, name, version: sourceVersion(text) }
  },

  delete_shader: ({ fileId }, context) => {
    if (!context.host.deleteFile) notAvailable('File deletion is not available in this workspace.')
    const file = requireFile(context, fileId)
    if (!context.host.deleteFile(fileId)) {
      throw new ToolFailure(
        'INVALID_ARGUMENTS',
        `Built-in file ${file.name} cannot be deleted. Only custom shader or helper files can be deleted.`,
        { fileId },
      )
    }
    return { fileId, name: file.name }
  },

  run_shader: runShader,

  get_score_summary: ({ fileId }, context) => {
    requireFile(context, fileId)
    const last = context.host.lastSummary(fileId)
    if (!last) throw new ToolFailure('NO_RESULT', `${fileId} has no successful run yet. Call run_shader first.`)
    return summary(last)
  },

  rank_regions: ({ fileId, limit = 10 }, context) => {
    if (!context.host.topSites) {
      notAvailable(
        'Top sites are not exposed by this engine. Explain this limitation and use the score summary instead.',
      )
    }
    requireFile(context, fileId)
    const ranking = context.host.topSites(fileId, limit)
    if (!ranking) throw new ToolFailure('NO_RESULT', `${fileId} has no successful run yet. Call run_shader first.`)
    const { sites, ...scope } = Array.isArray(ranking) ? { sites: ranking } : ranking
    return {
      fileId,
      ...scope,
      sites: sites
        .slice(0, limit)
        .map((site, index) => ({ rank: index + 1, ...coordinates(site), score: score(site.score) })),
    }
  },

  inspect_cell: async ({ latitude, longitude, fields = allEarthFields, fileId }, context) => {
    if (!context.host.readCell) {
      notAvailable(
        'Earth cell measurements are not exposed by this engine. Explain this limitation without inventing values.',
      )
    }
    requireOptionalFile(context, fileId)
    const cell = await raceAbort(
      context.host.readCell(latitude, longitude, fields, fileId, context.signal),
      context.signal,
    )
    return {
      latitude: coordinate(latitude),
      longitude: coordinate(longitude),
      center: cell.center && coordinates(cell.center),
      score: cell.score === null ? null : score(cell.score),
      fields: Object.fromEntries(fields.map(field => [field, measurement(cell.fields[field])])),
    }
  },

  sample_planetary_point: async ({ body, latitude, longitude, fields }, { host, signal }) => {
    const sample = await raceAbort(host.samplePoint(body, latitude, longitude, signal), signal)
    const wanted = fields && new Set(fields)
    return {
      ...sample,
      latitude: coordinate(sample.latitude),
      longitude: coordinate(sample.longitude),
      measurements: sample.measurements
        .filter(item => !wanted || wanted.has(item.field))
        .map(item => ({ ...item, value: measurement(item.value) })),
    }
  },

  focus_body: ({ body, fileId }, context) => {
    requireOptionalFile(context, fileId)
    context.host.focus(body, fileId)
    return { body }
  },

  set_projection: ({ projection, fileId }, context) => {
    requireOptionalFile(context, fileId)
    return { projection, body: context.host.setProjection(projection, fileId) }
  },

  place_reference_point: ({ body, latitude, longitude, fileId }, context) => {
    requireOptionalFile(context, fileId)
    context.host.placeReferencePoint(body, latitude, longitude, fileId)
    return {
      body,
      latitude: coordinate(latitude),
      longitude: coordinate(longitude),
      wgslCall: formatPointCall(canonicalPoint({ body, latitude, longitude })),
    }
  },

  compare_region: async ({ name, bounds, fileId, fields = allEarthFields }, context) => {
    if (!context.host.regionStats) {
      notAvailable(
        'Region statistics are not exposed by this engine. Explain this limitation without inventing values.',
      )
    }
    requireFile(context, fileId)
    const stats = await raceAbort(context.host.regionStats(fileId, bounds, fields), context.signal)
    return {
      ...stats,
      name,
      score: stats.score && { best: score(stats.score.best), p50: score(stats.score.p50), p90: score(stats.score.p90) },
      bestSite: stats.bestSite && { ...coordinates(stats.bestSite), score: score(stats.bestSite.score) },
      fields: Object.fromEntries(
        Object.entries(stats.fields).map(([field, { p10, p50, p90 }]) => [
          field,
          { p10: measurement(p10), p50: measurement(p50), p90: measurement(p90) },
        ]),
      ),
    }
  },

  cancel_run: ({ fileId }, context) => {
    requireFile(context, fileId)
    return { cancelled: context.host.cancelRun(fileId) }
  },
}

function failure(error: unknown, name: string, signal: AbortSignal): ToolResult<never> {
  if (error instanceof ToolFailure) {
    return {
      ok: false,
      error: { code: error.code, message: error.message, ...(error.details && { details: error.details }) },
    }
  }
  if (signal.aborted) {
    return {
      ok: false,
      error: { code: 'CANCELLED', message: `${name} was cancelled. Start it again only when needed.` },
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    ok: false,
    error: {
      code: 'INTERNAL',
      message: `${name} failed in the workspace: ${message}. Report this failure to the user.`,
    },
  }
}

/**
 * Validate a raw tool call, run it against the host, and return a JSON result within the
 * response budget. Never throws: every failure becomes a ToolResult error.
 */
export async function dispatchTool<N extends ToolName>(
  host: AssistantToolHost,
  name: N,
  input: unknown,
  signal?: AbortSignal,
): Promise<ToolResult<ToolOutput<N>>>
export async function dispatchTool(
  host: AssistantToolHost,
  name: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<ToolResult<unknown>>
export async function dispatchTool(
  host: AssistantToolHost,
  name: string,
  input: unknown,
  signal = new AbortController().signal,
): Promise<ToolResult<unknown>> {
  const checked = validateToolInput(name, input)
  if (!checked.ok) return checked
  try {
    signal.throwIfAborted()
    const handler = handlers[name as ToolName] as (input: unknown, context: Context) => unknown
    return limitResult(await handler(checked.value, { host, signal }))
  } catch (error) {
    return failure(error, name, signal)
  }
}
