import cristianPortrait from './assets/crew/cristian.webp'
import diegoLaptop from './assets/crew/diego-laptop.webp'
import diegoPortrait from './assets/crew/diego.webp'
import joaquinPortrait from './assets/crew/joaquin.webp'
import cristianMask from './assets/crew/masks/cristian-mask.png'
import diegoMask from './assets/crew/masks/diego-mask.png'
import joaquinMask from './assets/crew/masks/joaquin-mask.png'
import micaelaMask from './assets/crew/masks/micaela-mask.png'
import nachoMask from './assets/crew/masks/nacho-mask.png'
import royMask from './assets/crew/masks/roy-mask.png'
import micaelaPortrait from './assets/crew/micaela.webp'
import nachoPortrait from './assets/crew/nacho.webp'
import royPortrait from './assets/crew/roy.webp'

/** Perseverance landing site in Jezero Crater, Mars. */
export const HERO_MARS_SITE = {
  name: 'Jezero Crater',
  latitude: 18.4447,
  longitude: 77.4508,
} as const

/** Apollo 11 landing site at Tranquility Base, Moon. */
export const HERO_MOON_SITE = {
  name: 'Tranquility Base',
  latitude: 0.674,
  longitude: 23.473,
} as const

/**
 * Self-contained Apollo 11 Tranquility Base analogue shader for the bottom
 * Moon -> Earth mirror vista (and the Atlas Tranquility Base preset).
 * Peaks in the Sonoran/Mojave Desert (~32.9°N, 114.7°W), ~137° across Earth
 * from Jezero Crater's Namib peak so the closing vista naturally faces the
 * opposite hemisphere of Earth.
 */
export const HERO_MOON_SCORE_SHADER = /* wgsl */ `// Apollo 11 · Tranquility Base (exposed bare plains)
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 || cell.landcover_valid_fraction < 0.9 ||
      !has_data(cell.slope_mean_deg) || !has_data(cell.relief_5km_m) ||
      !has_data(cell.bare_fraction)) {
    return NO_SCORE;
  }
  let slope_err = (cell.slope_mean_deg - 1.4) / 1.5;
  let relief_err = (cell.relief_5km_m - 65.0) / 85.0;
  let terrain = exp(-0.5 * (slope_err * slope_err + relief_err * relief_err));
  return terrain * smoothstep(0.2, 0.8, cell.bare_fraction);
}`

/**
 * Self-contained Jezero Crater terrain analogue shader that runs directly on
 * the resident WebGPU EarthScore dataset without needing an external API call.
 * Matches gently rolling arid basin floors enclosed by rugged regional relief.
 */
export const HERO_BRIDGE_SCORE_SHADER = /* wgsl */ `// Jezero Crater arid basin analogue (local WebGPU hero query)
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 ||
      cell.landcover_valid_fraction < 0.9 ||
      !has_data(cell.relief_5km_m) ||
      !has_data(cell.relief_21km_m) ||
      !has_data(cell.tpi_21km_m) ||
      !has_data(cell.annual_precip_mm) ||
      !has_data(cell.bare_fraction)) {
    return NO_SCORE;
  }

  let local_relief = (cell.relief_5km_m - 95.0) / 110.0;
  let regional_relief = (cell.relief_21km_m - 420.0) / 360.0;
  let basin_position = (cell.tpi_21km_m + 115.0) / 145.0;
  let aridity = max(0.0, cell.annual_precip_mm - 180.0) / 260.0;
  let terrain = exp(-0.5 * (
    local_relief * local_relief +
    regional_relief * regional_relief +
    basin_position * basin_position +
    aridity * aridity
  ) * 0.55);
  return terrain * smoothstep(0.15, 0.78, cell.bare_fraction);
}`

export function formatCoord(lat: number, lon: number, decimals = 2) {
  const ns = lat >= 0 ? 'N' : 'S'
  const ew = lon >= 0 ? 'E' : 'W'
  return `${Math.abs(lat).toFixed(decimals)}°${ns}, ${Math.abs(lon).toFixed(decimals)}°${ew}`
}

export type SiteId = 'jezero' | 'apollo' | 'tycho'

export type SiteConfig = {
  id: SiteId
  label: string
  body: 'Mars' | 'Moon'
  lat: number
  lon: number
  question: string
  subline: string
}

export const SITES: readonly SiteConfig[] = [
  {
    id: 'jezero',
    label: HERO_MARS_SITE.name,
    body: 'Mars',
    lat: HERO_MARS_SITE.latitude,
    lon: HERO_MARS_SITE.longitude,
    question: 'Where on Earth feels like Jezero Crater?',
    subline: 'Gently rolling basin floor inside rugged regional relief.',
  },
  {
    id: 'apollo',
    label: 'Tranquility Base',
    body: 'Moon',
    lat: HERO_MOON_SITE.latitude,
    lon: HERO_MOON_SITE.longitude,
    question: 'Which plains resemble Tranquility Base?',
    subline: 'Low-slope mare plains around the Apollo 11 ellipse.',
  },
  {
    id: 'tycho',
    label: 'Tycho North Rim',
    body: 'Moon',
    lat: -41.9,
    lon: -11.2,
    question: "Which ridges rise like Tycho's north rim?",
    subline: 'Steep highland crater wall rising sharply over 21 km.',
  },
]

export type SiteShaderRule = {
  name: string
  description: string
  filename: string
  source: string
}

export function buildSiteShader(
  site: SiteId,
  opts: {
    jezeroBasin: boolean
    jezeroArid: boolean
    apolloBare: boolean
    tychoProminence: boolean
  },
): SiteShaderRule {
  if (site === 'jezero') return buildJezeroShader(opts.jezeroBasin, opts.jezeroArid)
  if (site === 'apollo') return buildApolloShader(opts.apolloBare)
  return buildTychoShader(opts.tychoProminence)
}

function buildJezeroShader(basin: boolean, arid: boolean): SiteShaderRule {
  if (basin && arid) {
    return {
      name: 'Jezero Crater · Arid basin',
      description: 'Gently rolling arid basin floor enclosed by rugged 21 km relief',
      filename: 'jezero-basin.wgsl',
      source: HERO_BRIDGE_SCORE_SHADER,
    }
  }
  if (!basin && arid) {
    return {
      name: 'Jezero Crater · 5 km arid ground',
      description: 'Local 5 km relief and dry bare surface without regional basin constraint',
      filename: 'jezero-local.wgsl',
      source: `// Jezero Crater — nearby 5 km ground only (dry & bare)
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 || cell.landcover_valid_fraction < 0.9 ||
      !has_data(cell.relief_5km_m) || !has_data(cell.annual_precip_mm) ||
      !has_data(cell.bare_fraction)) {
    return NO_SCORE;
  }
  let local_relief = (cell.relief_5km_m - 95.0) / 110.0;
  let aridity = max(0.0, cell.annual_precip_mm - 180.0) / 260.0;
  let terrain = exp(-0.5 * (local_relief * local_relief + aridity * aridity));
  return terrain * smoothstep(0.15, 0.78, cell.bare_fraction);
}`,
    }
  }
  if (basin && !arid) {
    return {
      name: 'Jezero Crater · Basin shape (any climate)',
      description: '5 km floor inside a 21 km regional basin regardless of rainfall or cover',
      filename: 'jezero-terrain.wgsl',
      source: `// Jezero Crater — 5 km floor & 21 km basin shape (any climate)
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 || !has_data(cell.relief_5km_m) ||
      !has_data(cell.relief_21km_m) || !has_data(cell.tpi_21km_m)) {
    return NO_SCORE;
  }
  let difference = vec3f(
    (cell.relief_5km_m - 95.0) / 110.0,
    (cell.relief_21km_m - 420.0) / 360.0,
    (cell.tpi_21km_m + 115.0) / 145.0,
  );
  return exp(-0.5 * dot(difference, difference) * 0.65);
}`,
    }
  }
  return {
    name: 'Jezero Crater · 5 km relief (any climate)',
    description: 'Local 5 km rolling terrain anywhere on Earth',
    filename: 'jezero-local-any.wgsl',
    source: `// Jezero Crater — nearby 5 km ground only (any climate)
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 || !has_data(cell.relief_5km_m)) {
    return NO_SCORE;
  }
  let local_relief = (cell.relief_5km_m - 95.0) / 110.0;
  return exp(-0.5 * local_relief * local_relief);
}`,
  }
}

function buildApolloShader(bare: boolean): SiteShaderRule {
  if (bare) {
    return {
      name: 'Tranquility Base · Exposed plains',
      description: 'Flat 1 km slope and gentle 5 km relief on bare exposed ground',
      filename: 'apollo-11.wgsl',
      source: HERO_MOON_SCORE_SHADER,
    }
  }
  return {
    name: 'Tranquility Base · Terrain only',
    description: 'Flat 1 km slope and gentle 5 km relief across any land cover',
    filename: 'apollo-11-terrain.wgsl',
    source: `// Apollo 11 · Tranquility Base (any ground cover)
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 ||
      !has_data(cell.slope_mean_deg) || !has_data(cell.relief_5km_m)) {
    return NO_SCORE;
  }
  let slope_err = (cell.slope_mean_deg - 1.4) / 1.5;
  let relief_err = (cell.relief_5km_m - 65.0) / 85.0;
  return exp(-0.5 * (slope_err * slope_err + relief_err * relief_err));
}`,
  }
}

function buildTychoShader(prominence: boolean): SiteShaderRule {
  if (prominence) {
    return {
      name: 'Tycho North Rim · High-prominence ridges',
      description: 'Steep slopes rising prominently above surrounding 21 km relief',
      filename: 'tycho.wgsl',
      source: `// Tycho North Rim — steep ridges standing above 21 km surroundings
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 || !has_data(cell.slope_mean_deg) ||
      !has_data(cell.relief_21km_m) || !has_data(cell.tpi_21km_m)) {
    return NO_SCORE;
  }
  let difference = vec3f(
    (cell.slope_mean_deg - 16.5) / 5.5,
    (cell.relief_21km_m - 2100.0) / 800.0,
    (cell.tpi_21km_m - 480.0) / 240.0,
  );
  return exp(-0.5 * dot(difference, difference) / 3.0);
}`,
    }
  }

  return {
    name: 'Tycho North Rim · Steepness only',
    description: 'High 1 km slope matching Tycho crater wall steepness',
    filename: 'tycho-slope.wgsl',
    source: `// Tycho North Rim — 1 km slope steepness only
fn score(cell: EarthCell) -> f32 {
  if (cell.terrain_valid_fraction < 0.9 || !has_data(cell.slope_mean_deg)) {
    return NO_SCORE;
  }
  let slope_err = (cell.slope_mean_deg - 16.5) / 5.0;
  return exp(-0.5 * slope_err * slope_err);
}`,
  }
}

const RICKROLL_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'

/** Universidad Católica del Uruguay — Sede Central (Av. 8 de Octubre 2738, Montevideo). */
export const UCU_MAIN_BUILDING = {
  lat: -34.8887,
  lon: -56.159,
  mapsUrl:
    'https://www.google.com/maps/search/?api=1&query=Universidad+Cat%C3%B3lica+del+Uruguay+Sede+Central%2C+Av.+8+de+Octubre+2738%2C+Montevideo',
} as const

export type CrewPortraitWarp = {
  /** 2D pull direction in image UV space pointing toward the vanishing tail tip. */
  pullDir: readonly [number, number]
  /** 2D upper-body rotation pivot in image UV space. */
  pivot: readonly [number, number]
}

export type TeamMember = {
  id: string
  name: string
  role: string
  bio: string
  lat: number
  lon: number
  portrait: string
  mask: string
  warp: CrewPortraitWarp
  /** Optional standalone floating prop image positioned outside the main portrait frame. */
  floatingProp?: {
    src: string
    alt: string
  }
  portraitAlt: string
  socials: readonly { label: string; href: string }[]
}

const LINKEDIN_RICKROLL = { label: 'LinkedIn', href: RICKROLL_URL } as const
const TWITTER_EASTER_EGG = { label: 'Twitter', href: RICKROLL_URL } as const

/**
 * Six equal team credits (alphabetical, author last).
 */
export const TEAM_MEMBERS: readonly TeamMember[] = [
  {
    id: 'diego',
    name: 'Diego',
    role: 'Assistant Contracts & Documentation',
    bio: 'Designed the assistant tool contract, coordinated the task roadmap, and led the Space Apps pitch and technical documentation. Still trying to rescue the laptop before spaghettification.',
    lat: UCU_MAIN_BUILDING.lat,
    lon: UCU_MAIN_BUILDING.lon,
    portrait: diegoPortrait,
    mask: diegoMask,
    warp: { pullDir: [0.78, 0.62], pivot: [0.54, 0.44] },
    floatingProp: {
      src: diegoLaptop,
      alt: 'Floating silver laptop drifting just out of reach',
    },
    portraitAlt:
      'Stylized astronaut in a Z-2 spacesuit lunging for a floating laptop while spaghettifying into the black hole',
    socials: [{ label: 'GitHub', href: 'https://github.com/drenaldin' }, LINKEDIN_RICKROLL, TWITTER_EASTER_EGG],
  },
  {
    id: 'joaquin',
    name: 'Joaquín',
    role: 'Assistant Runtime & Chat Workspace',
    bio: 'Built the in-editor AI assistant, tool-calling loop, workspace host hooks, and Responses API proxy, plus the Space Apps submission docs. Heroically bracing both space boots against empty vacuum.',
    lat: UCU_MAIN_BUILDING.lat,
    lon: UCU_MAIN_BUILDING.lon,
    portrait: joaquinPortrait,
    mask: joaquinMask,
    warp: { pullDir: [0.86, 0.51], pivot: [0.42, 0.42] },
    portraitAlt:
      'Stylized chunky astronaut in a Mark III spacesuit bracing both hands against empty space while spaghettifying',
    socials: [{ label: 'GitHub', href: 'https://github.com/joaquin-arzuaga' }, LINKEDIN_RICKROLL, TWITTER_EASTER_EGG],
  },
  {
    id: 'micaela',
    name: 'Micaela',
    role: 'Shader UX & Data Reference',
    bio: 'Built the WGSL field documentation, geology filter selector, planetary metadata catalog, and Earth-to-Moon/Mars comparability checks. Hanging on to absolutely nothing by one EVA glove.',
    lat: UCU_MAIN_BUILDING.lat,
    lon: UCU_MAIN_BUILDING.lon,
    portrait: micaelaPortrait,
    mask: micaelaMask,
    warp: { pullDir: [0.76, 0.65], pivot: [0.4, 0.4] },
    portraitAlt:
      'Stylized astronaut in a Gemini spacesuit pinching empty space above her helmet while her legs spaghettify',
    socials: [{ label: 'GitHub', href: 'https://github.com/micaelacrocco' }, LINKEDIN_RICKROLL, TWITTER_EASTER_EGG],
  },
  {
    id: 'nacho',
    name: 'Nacho',
    role: 'Frontend & Technical Pitch',
    bio: 'Bootstrapped the Earth Connect repository and Space Apps demo frontend, and delivered the technical pitch that earned a Special Mention. Tumbling sideways into the event horizon at orbital velocity.',
    lat: UCU_MAIN_BUILDING.lat,
    lon: UCU_MAIN_BUILDING.lon,
    portrait: nachoPortrait,
    mask: nachoMask,
    warp: { pullDir: [-0.998, 0.055], pivot: [0.6, 0.48] },
    portraitAlt:
      'Stylized astronaut in an orange ACES suit tumbling sideways with spiral eyes while spaghettifying into the void',
    socials: [
      { label: 'GitHub', href: 'https://github.com/Joseignlave1' },
      { label: 'LinkedIn', href: 'https://www.linkedin.com/in/jose-ignacio-lavecchia-suarez/' },
      TWITTER_EASTER_EGG,
    ],
  },
  {
    id: 'roy',
    name: 'Roy',
    role: 'Analysis Tools & Workspace UX',
    bio: 'Built the point inspection panel, comparative terrain charts, geographic search bounds, and reproducible CSV/JSON exports, and closed the Space Apps pitch. Has made peace with the curvature of spacetime.',
    lat: UCU_MAIN_BUILDING.lat,
    lon: UCU_MAIN_BUILDING.lon,
    portrait: royPortrait,
    mask: royMask,
    warp: { pullDir: [0.77, 0.64], pivot: [0.46, 0.38] },
    portraitAlt:
      'Stylized astronaut in a silver Mercury suit shrugging serenely while spaghettifying into the black hole',
    socials: [
      { label: 'GitHub', href: 'https://github.com/royarispe' },
      { label: 'LinkedIn', href: 'https://www.linkedin.com/in/royarispe' },
      TWITTER_EASTER_EGG,
    ],
  },
  {
    id: 'cristian',
    name: 'Cristian',
    role: 'Tech Lead · Rendering & Compute',
    bio: 'Architected the WebGPU scoring engine, planetary terrain and dataset pipelines, Monaco WGSL workbench, and 3D hero—and stitched the whole platform together. Currently losing a fight with a gravitational singularity.',
    lat: UCU_MAIN_BUILDING.lat,
    lon: UCU_MAIN_BUILDING.lon,
    portrait: cristianPortrait,
    mask: cristianMask,
    warp: { pullDir: [0.79, 0.61], pivot: [0.48, 0.42] },
    portraitAlt:
      'Stylized astronaut in an EMU spacesuit clutching his gold-visored helmet in mock panic while spaghettifying',
    socials: [
      { label: 'GitHub', href: 'https://github.com/CrisRPia' },
      { label: 'LinkedIn', href: 'https://www.linkedin.com/in/cristian-maria-rodr%C3%ADguez-piastri-844718348/' },
      TWITTER_EASTER_EGG,
    ],
  },
]

export type CopilotExample = {
  id: string
  label: string
  /** Shader file the assistant touches, shown above the diff trace. */
  file: string
  prompt: string
  steps: readonly { call: string; detail: string }[]
  snippet: readonly { added?: boolean; code: string }[]
}

export const COPILOT_EXAMPLES: readonly CopilotExample[] = [
  {
    id: 'elevation',
    label: 'Filter by elevation',
    file: 'jezero-basin.wgsl',
    prompt: "Keep Jezero's arid basin shape, but exclude plateaus above 2,500 m.",
    steps: [
      { call: 'edit_shader("jezero-basin.wgsl")', detail: 'Added elevation cap before basin scoring' },
      { call: 'rank_regions(limit: 3)', detail: 'Namib Escarpment · Lut Basin · Mojave Basin' },
    ],
    snippet: [
      { code: 'if (!has_data(cell.elevation_m)) { return NO_SCORE; }' },
      { added: true, code: 'if (cell.elevation_m > 2500.0) { return NO_SCORE; }' },
      { code: 'let local_relief = (cell.relief_5km_m - 95.0) / 110.0;' },
    ],
  },
  {
    id: 'compare',
    label: 'Sample another site',
    file: 'shackleton.wgsl',
    prompt: 'Build a comparison for Shackleton Crater rim on the lunar south pole.',
    steps: [
      { call: 'sample_planetary_point("moon", -89.54, 0.0)', detail: 'Fetched LRO 1 km slope & 21 km rim prominence' },
      { call: 'create_shader("shackleton.wgsl")', detail: 'Compiled live · 31.8M Earth cells scored' },
    ],
    snippet: [
      { added: true, code: 'let rim = moon_point(-89.54, 0.0);' },
      { added: true, code: 'let slope_err = (cell.slope_mean_deg - rim.terrain.slope_1km_deg) / 4.5;' },
      { code: 'return exp(-0.5 * slope_err * slope_err);' },
    ],
  },
  {
    id: 'explain',
    label: 'Inspect top match',
    file: 'jezero-basin.wgsl',
    prompt: 'Why did southern Namibia outscore the Atacama on this rule?',
    steps: [
      { call: 'inspect_cell(-26.28, 15.55)', detail: '5 km relief 98 m · 21 km basin 435 m · 62 mm/yr' },
      { call: 'inspect_cell(-23.86, -69.13)', detail: 'Atacama: higher regional relief (890 m) penalized basin match' },
    ],
    snippet: [
      { code: '// Namib Escarpment: score 0.99 · TPI -118 m · bare 0.94' },
      { code: '// Atacama Foothills: score 0.81 · TPI -240 m · bare 0.98' },
    ],
  },
]
