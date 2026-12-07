import { wgslTokens } from '../earth-score/wgslLex.ts'

/**
 * GLiM v1.0 first-level class codes used by dominant_lithology_code.
 * Labels and IDs follow Classnames.txt from Hartmann & Moosdorf (2012),
 * DOI: 10.1594/PANGAEA.788537.
 */
export const LITHOLOGY_CATEGORIES = [
  { code: 1, label: 'Unconsolidated sediments', shortCode: 'su' },
  { code: 2, label: 'Basic volcanic rocks', shortCode: 'vb' },
  { code: 3, label: 'Siliciclastic sedimentary rocks', shortCode: 'ss' },
  { code: 4, label: 'Basic plutonic rocks', shortCode: 'pb' },
  { code: 5, label: 'Mixed sedimentary rocks', shortCode: 'sm' },
  { code: 6, label: 'Carbonate sedimentary rocks', shortCode: 'sc' },
  { code: 7, label: 'Acid volcanic rocks', shortCode: 'va' },
  { code: 8, label: 'Metamorphic rocks', shortCode: 'mt' },
  { code: 9, label: 'Acid plutonic rocks', shortCode: 'pa' },
  { code: 10, label: 'Intermediate volcanic rocks', shortCode: 'vi' },
  { code: 11, label: 'Water bodies', shortCode: 'wb' },
  { code: 12, label: 'Pyroclastics', shortCode: 'py' },
  { code: 13, label: 'Intermediate plutonic rocks', shortCode: 'pi' },
  { code: 14, label: 'Evaporites', shortCode: 'ev' },
  { code: 16, label: 'Ice and glaciers', shortCode: 'ig' },
] as const

// GLiM v1.0 class 15 is ND (no data), and -9999 is the source nodata value.
// Both are excluded from selectors; Earth Index also marks both as missing.

export function buildLithologyGuard(source: string, code: number): { insertOffset: number; text: string } | null {
  if (!LITHOLOGY_CATEGORIES.some(category => category.code === code)) return null
  const tokens = [...wgslTokens(source)]
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text !== 'fn' || tokens[i + 1]?.text !== 'score' || tokens[i + 2]?.text !== '(') continue
    const param = tokens[i + 3]
    if (!param?.identifier || tokens[i + 4]?.text !== ':' || tokens[i + 5]?.text !== 'EarthCell') continue
    const close = tokens[i + 6]?.text === ',' ? i + 7 : i + 6
    if (![')', '-', '>', 'f32', '{'].every((text, j) => tokens[close + j]?.text === text)) continue
    const field = `${param.text}.dominant_lithology_code`
    return {
      insertOffset: tokens[close + 4].offset + 1,
      text: `\n  if (!has_data(${field}) || ${field} != ${code}.0) { return NO_SCORE; }\n`,
    }
  }
  return null
}
