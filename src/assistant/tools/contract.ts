import { EARTH_CELL_FIELDS, type GeographicRegion } from '../../earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../../earth-score/planetShaderSchema.ts'
import type { TextEdit } from './patch.ts'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
type SchemaAnnotations = Readonly<{ description?: string; default?: JsonValue }>
export type JsonSchemaObject = SchemaAnnotations &
  Readonly<{
    type: 'object'
    properties: Readonly<Record<string, JsonSchema>>
    required?: readonly string[]
    additionalProperties: false
  }>
export type JsonSchema =
  | JsonSchemaObject
  | (SchemaAnnotations &
      Readonly<{
        type: 'string'
        enum?: readonly string[]
        minLength?: number
        maxLength?: number
        pattern?: string
      }>)
  | (SchemaAnnotations &
      Readonly<{ type: 'number' | 'integer'; enum?: readonly number[]; minimum?: number; maximum?: number }>)
  | (SchemaAnnotations & Readonly<{ type: 'boolean'; enum?: readonly boolean[] }>)
  | (SchemaAnnotations & Readonly<{ type: 'array'; items: JsonSchema; minItems?: number; maxItems?: number }>)

export type ToolEffect = 'read' | 'project' | 'view' | 'run'
export type ToolAvailability = 'v1' | 'needs-top-sites' | 'needs-read-cells' | 'needs-region-stats'
export type ToolDefinition = Readonly<{
  name: ToolName
  title: string
  description: string
  inputSchema: JsonSchemaObject
  effect: ToolEffect
  availability: ToolAvailability
}>

export const TOOL_ERROR_CODES = [
  'INVALID_ARGUMENTS',
  'FILE_NOT_FOUND',
  'NAME_TAKEN',
  'VERSION_CONFLICT',
  'PATCH_NOT_FOUND',
  'PATCH_AMBIGUOUS',
  'NO_RESULT',
  'NOT_AVAILABLE',
  'ENGINE_NOT_READY',
  'BUSY',
  'TIMEOUT',
  'CANCELLED',
  'SAMPLE_FAILED',
  'INTERNAL',
] as const
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number]
export type ToolError = Readonly<{
  code: ToolErrorCode
  message: string
  details?: Record<string, string | number | boolean | null>
}>
export type ToolResult<T> = { ok: true; data: T } | { ok: false; error: ToolError }

export const TOOL_LIMITS = {
  maxFilesPerRead: 5,
  maxSourceChars: 20_000,
  maxEditsPerCall: 20,
  maxOldTextChars: 4_000,
  maxNewTextChars: 8_000,
  maxFileNameChars: 64,
  maxDiagnostics: 20,
  maxRankLimit: 50,
  maxRegionSpanDeg: 30,
  maxResultChars: 8_000,
  runTimeoutMs: 120_000,
} as const

export type PlanetaryBody = 'moon' | 'mars'
export type FocusBody = 'earth' | PlanetaryBody
export type Projection = 'globe' | 'plane'
export type FileKind = 'shader' | 'helper'
export type Coordinates = { latitude: number; longitude: number }
export type ChangedLines = { start: number; end: number }
export type RegionBounds = { south: number; west: number; north: number; east: number }
export type Truncation = { truncated?: true }
export type FileInfo = {
  id: string
  name: string
  kind: FileKind | 'example'
  closed: boolean
  lineCount: number
  version: string
}
export type FileSource = { id: string; name: string; version: string; source: string; truncated: boolean }
type RunScope = { runId: number; region: GeographicRegion | null }
export type ScoreSummary = Partial<RunScope> & {
  fileId: string
  sourceVersion: string
  validCells: number
  best: number
  quantiles: { p50: number; p90: number; p99: number; p999: number }
  cellsAtLeast: { '0.5': number; '0.8': number; '0.9': number }
}
export type ToolDiagnostic = {
  fileId: string
  fileName: string
  line: number
  column: number
  severity: 'error' | 'warning' | 'info'
  message: string
  lineText: string
}
export type RunOutcome = Truncation & {
  fileId: string
  diagnostics: ToolDiagnostic[]
  partialPlanetaryData: boolean
} & ({ status: 'ok'; summary: ScoreSummary } | { status: 'compile_error' | 'runtime_error'; summary: null })
export type ScoredSite = Coordinates & { score: number }
export type InspectedCell = Coordinates & {
  center: Coordinates | null
  score: number | null
  fields: Record<string, number | null>
}
export type SampledPoint = Coordinates &
  Truncation & {
    body: PlanetaryBody
    partial: boolean
    wgslCall: string
    measurements: { field: string; value: number | null; unit: string }[]
  }
/** The display name is added by compare_region, rather than by the engine. */
export type RegionStats = {
  bounds: RegionBounds
  cells: number
  scoredCells: number
  score: { best: number; p50: number; p90: number } | null
  bestSite: ScoredSite | null
  fields: Record<string, { p10: number | null; p50: number | null; p90: number | null }>
}

export type ToolInputMap = {
  get_wgsl_reference: Record<string, never>
  read_shader_files: { fileIds?: string[] }
  edit_shader: { fileId: string; baseVersion: string; edits: TextEdit[] }
  create_shader: { name: string; kind?: FileKind; source?: string }
  delete_shader: { fileId: string }
  run_shader: { fileId: string }
  get_score_summary: { fileId: string }
  rank_regions: { fileId: string; limit?: number }
  inspect_cell: Coordinates & { fields?: string[]; fileId?: string }
  sample_planetary_point: Coordinates & { body: PlanetaryBody; fields?: string[] }
  focus_body: { body: FocusBody; fileId?: string }
  set_projection: { projection: Projection; fileId?: string }
  place_reference_point: Coordinates & { body: PlanetaryBody; fileId?: string }
  compare_region: { name: string; bounds: RegionBounds; fileId: string; fields?: string[] }
  cancel_run: { fileId: string }
}
export type ToolOutputMap = {
  get_wgsl_reference: { reference: string }
  read_shader_files: Truncation & ({ files: FileInfo[] } | { files: FileSource[] })
  edit_shader: { fileId: string; version: string; lineCount: number; changedLines: ChangedLines }
  create_shader: { fileId: string; name: string; version: string }
  delete_shader: { fileId: string; name: string }
  run_shader: RunOutcome
  get_score_summary: ScoreSummary
  rank_regions: Truncation & Partial<RunScope> & { fileId: string; sites: (ScoredSite & { rank: number })[] }
  inspect_cell: InspectedCell
  sample_planetary_point: SampledPoint
  focus_body: { body: FocusBody }
  set_projection: { projection: Projection; body: FocusBody }
  place_reference_point: Coordinates & { body: PlanetaryBody; wgslCall: string }
  compare_region: RegionStats & { name: string }
  cancel_run: { cancelled: boolean }
}
export type ToolName = keyof ToolInputMap
export type ToolInput<N extends ToolName> = ToolInputMap[N]
export type ToolOutput<N extends ToolName> = ToolOutputMap[N]

/**
 * Types only: `dispatchTool` validates, checks files and versions, rounds, and limits results;
 * a host only adapts the workspace. Throw `ToolFailure` for operational errors with a fixed code.
 */
export interface AssistantToolHost {
  listFiles(): { id: string; name: string; kind: FileKind | 'example'; closed: boolean; source: string }[]
  readFile(fileId: string): { id: string; name: string; source: string } | undefined
  writeFile(fileId: string, source: string): void
  createFile(name: string, kind: FileKind, source: string): { id: string }
  deleteFile?(fileId: string): boolean
  openFile(fileId: string): void
  runShader(fileId: string, signal: AbortSignal): Promise<RunOutcome>
  /** A timeout supplies the signal of the request it intends to cancel. */
  cancelRun(fileId: string, requestSignal?: AbortSignal): boolean
  lastSummary(fileId: string): ScoreSummary | undefined
  topSites?(fileId: string, limit: number): ScoredSite[] | (RunScope & { sites: ScoredSite[] }) | undefined
  /** With fileId, score is that file's preview score at the cell; otherwise null. */
  readCell?(
    latitude: number,
    longitude: number,
    fields: string[],
    fileId: string | undefined,
    signal: AbortSignal,
  ): Promise<InspectedCell>
  regionStats?(fileId: string, bounds: RegionBounds, fields: string[]): Promise<RegionStats>
  samplePoint(body: PlanetaryBody, latitude: number, longitude: number, signal: AbortSignal): Promise<SampledPoint>
  focus(body: FocusBody, fileId?: string): void
  focusLocation?(body: FocusBody, latitude: number, longitude: number, fileId?: string): void
  /** Returns the body shown after the change; plane always focuses Earth. */
  setProjection(projection: Projection, fileId?: string): FocusBody
  placeReferencePoint(body: PlanetaryBody, latitude: number, longitude: number, fileId?: string): void
}

const fileId = { type: 'string', minLength: 1, description: 'Internal file ID from read_shader_files.' } as const
const latitude = { type: 'number', minimum: -90, maximum: 90 } as const
const longitude = { type: 'number', minimum: -180, maximum: 180 } as const
const planetaryBody = { type: 'string', enum: ['moon', 'mars'] } as const
const earthFields = EARTH_CELL_FIELDS.filter(field => field.kind !== 'coordinate').map(field => field.name)
const planetaryFields = [
  ...new Set(
    Object.values(PLANET_SHADER_FIELD_GROUPS).flatMap(groups =>
      groups.flatMap(({ group, fields }) => fields.map(field => `${group}.${field.name}`)),
    ),
  ),
]
const fields = { type: 'array', items: { type: 'string', enum: earthFields } } as const

function object(properties: Readonly<Record<string, JsonSchema>>, required: readonly string[] = []): JsonSchemaObject {
  return { type: 'object', properties, required, additionalProperties: false }
}

export const ASSISTANT_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'get_wgsl_reference',
    title: 'Get WGSL reference',
    description:
      'Read the compact scoring API reference before writing WGSL. It lists the available EarthCell and planetary fields, units, missing-data rules, and built-ins.',
    inputSchema: object({}),
    effect: 'read',
    availability: 'v1',
  },
  {
    name: 'read_shader_files',
    title: 'Read shader files',
    description:
      'List project files and versions, or provide fileIds to read up to five sources. Included example files are editable; reread truncated sources in the editor before attempting patches outside the returned text.',
    inputSchema: object({
      fileIds: { type: 'array', items: fileId, minItems: 1, maxItems: TOOL_LIMITS.maxFilesPerRead },
    }),
    effect: 'read',
    availability: 'v1',
  },
  {
    name: 'edit_shader',
    title: 'Edit shader',
    description:
      'Apply exact, case-sensitive oldText-to-newText patches atomically, in order, using the version from your last read. Each oldText must match exactly once; reread on conflicts. This tool does not run the shader; call run_shader to evaluate it.',
    inputSchema: object(
      {
        fileId,
        baseVersion: { type: 'string', pattern: '^[0-9a-f]{8}$', minLength: 8, maxLength: 8 },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: TOOL_LIMITS.maxEditsPerCall,
          items: object(
            {
              oldText: { type: 'string', minLength: 1, maxLength: TOOL_LIMITS.maxOldTextChars },
              newText: { type: 'string', maxLength: TOOL_LIMITS.maxNewTextChars },
            },
            ['oldText', 'newText'],
          ),
        },
      },
      ['fileId', 'baseVersion', 'edits'],
    ),
    effect: 'project',
    availability: 'v1',
  },
  {
    name: 'create_shader',
    title: 'Create shader',
    description:
      'Create and open a .wgsl file; names are unique ignoring case. A shader is an independent comparison with its own preview; a helper joins the score.wgsl module. Omitted source uses DEFAULT_SCORE_SHADER for shaders and empty text for helpers.',
    inputSchema: object(
      {
        name: { type: 'string', maxLength: TOOL_LIMITS.maxFileNameChars, pattern: '^[A-Za-z0-9._-]+\\.wgsl$' },
        kind: { type: 'string', enum: ['shader', 'helper'], default: 'shader' },
        source: { type: 'string' },
      },
      ['name'],
    ),
    effect: 'project',
    availability: 'v1',
  },
  {
    name: 'delete_shader',
    title: 'Delete shader',
    description:
      'Permanently delete a custom .wgsl shader or helper file from the project. Built-in files (score.wgsl and bundled examples) cannot be deleted. Deleting a user-owned file waits for user approval.',
    inputSchema: object({ fileId }, ['fileId']),
    effect: 'project',
    availability: 'v1',
  },
  {
    name: 'run_shader',
    title: 'Run shader',
    description:
      'Run the file module in its own preview and await diagnostics or a score summary. score.wgsl and helpers run together; other shaders run independently. An occupied preview returns BUSY; diagnostics refer to original files and lines.',
    inputSchema: object({ fileId }, ['fileId']),
    effect: 'run',
    availability: 'v1',
  },
  {
    name: 'get_score_summary',
    title: 'Get score summary',
    description:
      'Read the last successful run summary for a file without running it again. Quantiles include every scored cell, including zeros; sourceVersion identifies the executed file content rather than the current edit.',
    inputSchema: object({ fileId }, ['fileId']),
    effect: 'read',
    availability: 'v1',
  },
  {
    name: 'rank_regions',
    title: 'Rank regions',
    description:
      'Read the highest-scoring regional peaks of the last run, ordered by score. Coordinates have no place names; present any names you infer as approximate. Requires the future top-sites engine capability; otherwise returns NOT_AVAILABLE.',
    inputSchema: object(
      { fileId, limit: { type: 'integer', minimum: 1, maximum: TOOL_LIMITS.maxRankLimit, default: 10 } },
      ['fileId'],
    ),
    effect: 'read',
    availability: 'needs-top-sites',
  },
  {
    name: 'inspect_cell',
    title: 'Inspect Earth cell',
    description:
      'Inspect Earth measurements and coverage at a coordinate, optionally with a file score. Omitted fields selects all measurement and coverage fields; null means missing. Requires the future read-cells capability; otherwise returns NOT_AVAILABLE.',
    inputSchema: object({ latitude, longitude, fields, fileId }, ['latitude', 'longitude']),
    effect: 'read',
    availability: 'needs-read-cells',
  },
  {
    name: 'sample_planetary_point',
    title: 'Sample planetary point',
    description:
      'Sample a Moon or Mars coordinate and return measurements plus an exact WGSL call. fields uses body-specific group.field names; omitted fields selects all. Coordinates are degrees, north/east positive; partial means some sources were incomplete.',
    inputSchema: object(
      {
        body: planetaryBody,
        latitude,
        longitude,
        fields: { type: 'array', items: { type: 'string', enum: planetaryFields } },
      },
      ['body', 'latitude', 'longitude'],
    ),
    effect: 'read',
    availability: 'v1',
  },
  {
    name: 'focus_body',
    title: 'Focus body',
    description:
      'Focus Earth, Moon, or Mars in the specified preview, or the active preview when fileId is omitted. Focusing Moon or Mars switches the projection to globe.',
    inputSchema: object({ body: { type: 'string', enum: ['earth', 'moon', 'mars'] }, fileId }, ['body']),
    effect: 'view',
    availability: 'v1',
  },
  {
    name: 'set_projection',
    title: 'Set projection',
    description:
      'Change the specified or active preview to globe or plane. A flat map exists only for Earth, so requesting plane first focuses Earth; the response reports the resulting body.',
    inputSchema: object({ projection: { type: 'string', enum: ['globe', 'plane'] }, fileId }, ['projection']),
    effect: 'view',
    availability: 'v1',
  },
  {
    name: 'place_reference_point',
    title: 'Place reference point',
    description:
      'Mark a Moon or Mars reference point in the specified or active preview, like a surface click. Return its WGSL expression for a later edit_shader call; selecting the point does not modify the shader or its scores.',
    inputSchema: object({ body: planetaryBody, latitude, longitude, fileId }, ['body', 'latitude', 'longitude']),
    effect: 'view',
    availability: 'v1',
  },
  {
    name: 'compare_region',
    title: 'Compare Earth region',
    description:
      'Summarize an approximate Earth bounding box against a file result; name is only a display label, never a lookup. Supply and disclose approximate bounds, at most 30 degrees per axis without crossing the antimeridian. Requires future region statistics or returns NOT_AVAILABLE.',
    inputSchema: object(
      {
        name: { type: 'string', minLength: 1, maxLength: 64 },
        bounds: object({ south: latitude, west: longitude, north: latitude, east: longitude }, [
          'south',
          'west',
          'north',
          'east',
        ]),
        fileId,
        fields,
      },
      ['name', 'bounds', 'fileId'],
    ),
    effect: 'read',
    availability: 'needs-region-stats',
  },
  {
    name: 'cancel_run',
    title: 'Cancel run',
    description:
      'Cancel a running shader in the specified preview. Returns cancelled: false if no run was active; it does not start another run or change shader source.',
    inputSchema: object({ fileId }, ['fileId']),
    effect: 'run',
    availability: 'v1',
  },
]
