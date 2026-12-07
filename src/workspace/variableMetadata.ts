import { SCORE_SHADER_FIELDS } from '../earth-score/custom-shader.ts'
import { PLANET_SHADER_FIELD_GROUPS } from '../earth-score/planetShaderSchema.ts'
import type { BodyId } from '../explorerData.ts'
import type { Ecp1LayerMeta, Ecp1Projection } from './ecp1Reader.ts'

type VariableSource = Readonly<{
  name: string
  url?: string
  coverage: string
  resolution: string
  quality: string
  notes: string
}>

export type VariableMetadata = Readonly<{
  id: string
  name: string
  definition: string
  unit: string
  method?: string
  sources: readonly VariableSource[]
}>

// This association describes one audited score manifest. A new release must establish its own lineage.
const documentedManifest = '3e4e6014af8cc4a1d70db6a283df7d319262ac47f5ebac0ddeae1ec2dcaa1d05'
const documentedRevision = 'ed5bc9904a5f7211e52e3ac5b21cd145fe2f69f6f38ddc0df98da08a69e90f0e'

const earthSources = [
  {
    match: /^(elevation|slope|relief|tpi|terrain_valid_fraction)/,
    name: 'EarthEnv topography derived from GMTED2010 (Amatulli et al., 2018)',
    url: 'https://doi.org/10.1594/PANGAEA.867113',
    coverage: 'Terrestrial terrain with gaps, including in Antarctica.',
    resolution: 'Nominal 1 km source layers.',
    quality:
      'terrain_valid_fraction records valid terrain support. Neighborhood statistics require 90% valid neighbors and 50% valid subcells in final aggregation.',
    notes: 'Static GMTED2010-derived layers combine observations from different dates.',
  },
  {
    match: /^(bare_fraction|permanent_snow_ice_fraction|landcover_valid_fraction)$/,
    name: 'NASA MODIS land cover (MCD12Q1)',
    url: 'https://doi.org/10.5067/MODIS/MCD12Q1.061',
    coverage: 'Accepted IGBP land-cover classes 1–17.',
    resolution: 'Nominal 500 m source pixels.',
    quality:
      'QC codes 0 and 2 accepted. Class fractions use accepted area. landcover_valid_fraction measures full-cell support.',
    notes: 'Collection 6.1, 2024 annual classification.',
  },
  {
    match: /^surface_/,
    name: 'NASA Terra MODIS land surface temperature (MOD11A2) via Microsoft Planetary Computer',
    url: 'https://doi.org/10.5067/MODIS/MOD11A2.061',
    coverage: 'Clear-sky observations. Day, night and paired valid fractions measure accepted area-days.',
    resolution: 'Nominal 1 km source pixels in 8-day composites.',
    quality:
      'QC byte zero and raw LST ≥7500. Each composite needs ≥50% supported area. Annual values require ≥12 composites across all four quarters. The catalog includes 44 of 46 expected starts.',
    notes: 'Collection 6.1, 2023. Low and high are extrema of accepted nighttime and daytime composite means.',
  },
  {
    match: /^(annual_precip|coldest_month_air|warmest_month_air)/,
    name: 'NASA POWER / MERRA-2',
    url: 'https://power.larc.nasa.gov/docs/services/aws/',
    coverage: 'Resampled monthly and annual climatology.',
    resolution: '0.5° latitude × 0.625° longitude source grid.',
    quality:
      'Requires complete monthly values and ≥99.9% spatial support. Adjacent output cells can share a climate estimate.',
    notes: 'POWER v10.0.0, 2001–2020 climatology.',
  },
  {
    match: /^permafrost_/,
    name: 'ESA CCI Permafrost',
    url: 'https://doi.org/10.5285/d235665772ec4b558e9a89ac85595e71',
    coverage: 'Northern Hemisphere product domain.',
    resolution: '0.01° modeled source grid.',
    quality: 'PFR above 100% and outside-domain pixels are unsupported. See permafrost_valid_fraction.',
    notes: 'Northern Hemisphere extent v5.0, 2023. PFR models ground state.',
  },
  {
    match: /^dominant_lithology_/,
    name: 'GLiM (Hartmann and Moosdorf, 2012)',
    url: 'https://doi.org/10.1594/PANGAEA.788537',
    coverage: 'Global regional lithology classes.',
    resolution: '0.5° categorical source grid.',
    quality: 'Nearest source category. Codes −9999 and 15 mean missing.',
    notes: 'Global Lithological Map Database, gridded v1.0.',
  },
] as const

export function earthVariableMetadata(scoreDatasetSha256?: string): VariableMetadata[] {
  const known = scoreDatasetSha256 === documentedManifest
  return SCORE_SHADER_FIELDS.map(field => {
    const source = known && earthSources.find(family => family.match.test(field.name))
    const elevation = field.name === 'elevation_median_m'
    return {
      id: field.name,
      name: field.name,
      unit: field.unit,
      definition: elevation ? 'Terrain elevation (historical median field name)' : field.description,
      method: source
        ? elevation
          ? 'The final 4 km cell value is an average of source elevations. The source filename and TIFF description disagree about median versus maximum.'
          : undefined
        : 'Unknown upstream provenance for this score dataset.',
      sources: source
        ? [
            {
              name: source.name,
              url: source.url,
              coverage: source.coverage,
              resolution: source.resolution + ' Nominal 4 × 4 km output cells.',
              quality: source.quality,
              notes: source.notes + ' Earth Index revision ' + documentedRevision,
            },
          ]
        : [],
    }
  })
}

function projectionName(projection: Ecp1Projection) {
  switch (projection.kind) {
    case 'geographic':
      return 'Geographic'
    case 'polar':
      return projection.north ? 'North polar' : 'South polar'
    case 'orthographic':
      return `Orthographic centered at ${projection.latitude}°, ${projection.longitude}°`
    case 'plate_carree':
      return 'Plate carrée'
  }
}

function describeLayer(layer: Ecp1LayerMeta): VariableSource {
  const [west, south, east, north] = layer.extent
  const unit = layer.projection.kind === 'geographic' ? 'degrees' : 'm'
  const dx = Number(((east - west) / layer.width).toPrecision(6))
  const dy = Number(((north - south) / layer.height).toPrecision(6))
  return {
    name: `${layer.label} (${layer.source_id})`,
    url: /^https?:\/\//i.test(layer.source_url) ? layer.source_url : undefined,
    coverage: `${projectionName(layer.projection)} bounds (${west}, ${south}) to (${east}, ${north}) ${unit}. Raster ${layer.width} × ${layer.height} pixels.`,
    resolution: `Packed grid spacing ${layer.pixel_spacing} ${layer.pixel_spacing_unit}. Raster x/y spacing ${dx} × ${dy} ${unit}.`,
    quality: layer.quality_flags.map(flag => flag.replaceAll('_', ' ')).join(', ') || 'No quality flags listed.',
    notes: layer.notes || 'No product notes supplied.',
  }
}

function planetaryInputs(body: BodyId, group: string, id: string) {
  if (id === 'surface_temperature_range') {
    const prefix = body === 'moon' ? 'surface' : 'modeled_surface_temperature'
    return {
      ids: [prefix + '_min', prefix + '_max'],
      method: 'Maximum minus minimum. Both source extrema must be available.',
    }
  }
  if (group === 'terrain' && id !== 'elevation') {
    const window = id.endsWith('21km') ? 21 : 5
    const method =
      id === 'slope_1km'
        ? 'Slope from a 3 × 3 DEM stencil on a 1 km sample grid.'
        : `${window} km analysis window on a 1 km sample grid. Requires a valid center and at least 90% valid samples.`
    return { ids: ['elevation'], method }
  }
  return { ids: [id], method: undefined }
}

/** Only call after the selected pack has loaded, including when its directory really is empty. */
export function planetaryVariableMetadata(body: BodyId, layers: readonly Ecp1LayerMeta[]): VariableMetadata[] {
  return PLANET_SHADER_FIELD_GROUPS[body].flatMap(group =>
    group.fields.map(field => {
      const inputs = planetaryInputs(body, group.group, field.id)
      const sources = inputs.ids.flatMap(id =>
        layers.filter(layer => layer.variable_id === `${body}.${id}`).map(describeLayer),
      )
      return {
        id: `${body}.${field.id}`,
        name: `${group.group}.${field.name}`,
        unit: field.unit,
        definition: field.description,
        method: inputs.method,
        sources,
      }
    }),
  )
}
