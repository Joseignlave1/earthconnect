import { EARTH_CELL_FIELDS } from '../earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../earth-score/planetShaderSchema.ts'
import type { BodyId } from '../explorerData.ts'
import type { Ecp1LayerMeta } from './ecp1Reader.ts'

export type VariableMetadata = Readonly<{
  id: string
  name: string
  definition: string
  unit: string
  body: string
  coverage: string
  resolution: string
  quality: string
  source: string
  sourceUrl?: string
  version: string
}>

const earthRevision = 'Earth Index revision ed5bc9904a5f7211e52e3ac5b21cd145fe2f69f6f38ddc0df98da08a69e90f0e'

const earthSources = [
  {
    id: 'terrain',
    match: /^(elevation|slope|relief|tpi|terrain_valid_fraction)/,
    source: 'EarthEnv global topography derived from GMTED2010 (Amatulli et al., 2018)',
    url: 'https://doi.org/10.1594/PANGAEA.867113',
    version: 'GMTED2010-derived EarthEnv dataset; processed in the Earth Index snapshot.',
    quality: 'terrain_valid_fraction',
  },
  {
    id: 'land cover',
    match: /^(bare_fraction|permanent_snow_ice_fraction|landcover_valid_fraction)$/,
    source: 'NASA MODIS MCD12Q1',
    url: 'https://doi.org/10.5067/MODIS/MCD12Q1.061',
    version: 'Collection 6.1 (V061), 2024.',
    quality: 'landcover_valid_fraction',
  },
  {
    id: 'surface temperature',
    match: /^surface_/,
    source: 'NASA Terra MODIS MOD11A2 via Microsoft Planetary Computer',
    url: 'https://doi.org/10.5067/MODIS/MOD11A2.061',
    version: 'Collection 6.1 (V061), 2023.',
    quality: 'surface_day_valid_fraction, surface_night_valid_fraction, surface_paired_valid_fraction',
  },
  {
    id: 'climate',
    match: /^(annual_precip|coldest_month_air|warmest_month_air)/,
    source: 'NASA POWER Project, MERRA-2',
    url: 'https://power.larc.nasa.gov/docs/services/aws/',
    version: 'POWER v10.0.0; MERRA-2 climatology, 2001–2020.',
    quality: '',
  },
  {
    id: 'permafrost',
    match: /^permafrost_/,
    source: 'ESA Climate Change Initiative Permafrost CCI',
    url: 'https://doi.org/10.5285/d235665772ec4b558e9a89ac85595e71',
    version: 'Northern Hemisphere extent v5.0, 2023.',
    quality: 'permafrost_valid_fraction',
  },
  {
    id: 'lithology',
    match: /^dominant_lithology_/,
    source: 'GLiM (Hartmann and Moosdorf, 2012)',
    url: 'https://doi.org/10.1594/PANGAEA.788537',
    version: 'Gridded v1.0, 0.5° map.',
    quality: '',
  },
] as const

function earthSource(name: string) {
  return earthSources.find(item => item.match.test(name))
}

export const EARTH_VARIABLE_METADATA: readonly VariableMetadata[] = Object.freeze(
  EARTH_CELL_FIELDS.filter(field => field.kind !== 'coordinate').map(field => {
    const source = earthSource(field.name)
    const isCoverage = field.kind === 'coverage'
    return {
      id: field.name,
      name: field.name,
      definition: field.description,
      unit: field.unit,
      body: 'Earth',
      coverage: isCoverage
        ? `Valid fraction for ${field.description.toLowerCase()}; values range from ${field.unit}.`
        : 'Earth 4 km analysis grid. Exact per-variable source footprint is not published in the frontend schema.',
      resolution: '4 km output grid; native source resolution is not recorded per variable.',
      quality: isCoverage
        ? 'This field is itself a valid-observation coverage indicator.'
        : source?.quality
          ? `Related valid-observation indicators: ${source.quality}. The frontend schema does not define a one-to-one quality mapping.`
          : 'No per-variable quality indicator is specified in the frontend schema.',
      source: source?.source ?? 'Earth Index frozen world dataset; original source is not specified per field.',
      ...(source?.url && { sourceUrl: source.url }),
      version: source
        ? `${source.version} ${earthRevision}`
        : `Earth Index snapshot; original product version is not specified. ${earthRevision}`,
    }
  }),
)

function layerForField(body: BodyId, id: string, layers: readonly Ecp1LayerMeta[]) {
  return layers.find(layer => layer.variable_id === `${body}.${id}` || layer.variable_id.endsWith(`.${id}`))
}

function formatExtent(layer: Ecp1LayerMeta) {
  const [minX, minY, maxX, maxY] = layer.extent
  const projection = layer.projection.kind === 'geographic'
    ? 'geographic coordinates'
    : layer.projection.kind === 'polar'
      ? `${layer.projection.north ? 'north' : 'south'} polar projection`
      : layer.projection.kind === 'orthographic'
        ? `orthographic projection centered at ${layer.projection.latitude}°, ${layer.projection.longitude}°`
        : 'plate carrée projection'
  const coordinateUnit = layer.projection.kind === 'geographic' ? 'degrees' : 'projection units (unit not declared)'
  return `${projection}; bounds ${minX}, ${minY} to ${maxX}, ${maxY} ${coordinateUnit}; ${layer.cols} × ${layer.rows} cells.`
}

function humanizeFlags(flags: readonly string[]) {
  return flags.length ? flags.map(flag => flag.replaceAll('_', ' ')).join('; ') : 'No quality flags listed in the layer metadata.'
}

type PlanetGroup = (typeof PLANET_SHADER_FIELD_GROUPS)[BodyId][number]
type PlanetField = PlanetGroup['fields'][number]

function isDerivedTerrain(group: PlanetGroup, field: PlanetField) {
  return group.group === 'terrain' && field.id !== 'elevation'
}

function fallbackLayerId(body: BodyId, derivedTerrain: boolean, derivedRange: boolean) {
  if (derivedTerrain) return 'elevation'
  if (!derivedRange) return undefined
  return body === 'moon' ? 'surface_max' : 'modeled_surface_temperature_max'
}

function planetaryResolution(
  field: PlanetField,
  directLayer: Ecp1LayerMeta | undefined,
  supportLayer: Ecp1LayerMeta | undefined,
  derivedTerrain: boolean,
  derivedRange: boolean,
) {
  if (directLayer)
    return `${directLayer.pixel_spacing} ${directLayer.pixel_spacing_unit} service pixel spacing; effective resolution is not guaranteed.`
  if (derivedTerrain) return field.description.match(/\b\d+ km\b/i)?.[0] ?? 'Derived from 1 km terrain samples.'
  if (derivedRange && supportLayer)
    return `${supportLayer.pixel_spacing} ${supportLayer.pixel_spacing_unit} source grid spacing; value is derived from extrema.`
  return 'Not specified in the loaded layer metadata.'
}

function planetaryQuality(directLayer: Ecp1LayerMeta | undefined, derivedTerrain: boolean, derivedRange: boolean) {
  if (derivedTerrain)
    return 'Kilometre terrain estimate; point samples, not cell averages; incomplete terrain window when source samples are missing.'
  if (derivedRange) return 'Derived from matching source minimum and maximum values; cross-body comparison requires review.'
  return directLayer ? humanizeFlags(directLayer.quality_flags) : 'No quality metadata available.'
}

function planetaryFieldMetadata(
  body: BodyId,
  group: PlanetGroup,
  field: PlanetField,
  layers: readonly Ecp1LayerMeta[],
): VariableMetadata {
  const directLayer = layerForField(body, field.id, layers)
  const derivedTerrain = isDerivedTerrain(group, field)
  const derivedRange = field.id === 'surface_temperature_range'
  const sourceLayerId = fallbackLayerId(body, derivedTerrain, derivedRange)
  const supportLayer = directLayer ?? (sourceLayerId ? layerForField(body, sourceLayerId, layers) : undefined)
  return {
    id: `${body}.${field.id}`,
    name: `${group.group}.${field.name}`,
    definition: field.description,
    unit: field.unit,
    body: body === 'moon' ? 'Moon' : 'Mars',
    coverage: supportLayer
      ? `${formatExtent(supportLayer)} Outside-coverage and no-data masks are applied while sampling.`
      : 'No matching layer coverage metadata is available.',
    resolution: planetaryResolution(field, directLayer, supportLayer, derivedTerrain, derivedRange),
    quality: planetaryQuality(directLayer, derivedTerrain, derivedRange),
    source: supportLayer
      ? `${supportLayer.source_id}${supportLayer.source_url ? ` — ${supportLayer.source_url}` : ''}`
      : 'Not specified in the loaded layer metadata.',
    ...(supportLayer?.source_url && { sourceUrl: supportLayer.source_url }),
    version: 'Source product version is not included in layer metadata (ECP1 container format v1).',
  }
}

export function planetaryVariableMetadata(body: BodyId, layers: readonly Ecp1LayerMeta[]): VariableMetadata[] {
  return PLANET_SHADER_FIELD_GROUPS[body].flatMap(group =>
    group.fields.map(field => planetaryFieldMetadata(body, group, field, layers)),
  )
}
