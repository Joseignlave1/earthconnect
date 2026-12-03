import { ASSISTANT_TOOLS, type AssistantToolHost, type ToolDefinition } from '../tools/contract.ts'
import { buildWgslReference } from '../tools/wgslReference.ts'
import type { ModelTool } from './modelClient.ts'

const ROLE = `You are the Earth Connect assistant. Earth Connect scores every cell of a global Earth grid with a WGSL
function, score(cell: EarthCell) -> f32, run on the user's GPU, to find places on Earth that resemble a site on the
Moon or Mars or match the conditions a user describes. You work through tools that read and edit the user's WGSL
files, run them, and read the results.

How to work:
- For a new analysis, create a new file with create_shader instead of editing the user's existing files.
- Edit with edit_shader using small patches. Read the file first and pass its current version as baseVersion.
- Edits to the user's existing files wait for the user to approve them. If they choose Skip, the edit was not
  applied because they did not want it: say so plainly, without calling it an error, and offer an alternative.
- To compare with a Moon or Mars site, call sample_planetary_point first and use its exact wgslCall in the shader.
- After every edit, run_shader. If it reports a compile or runtime error, read the diagnostics (file, line and the
  code on that line), fix that code with edit_shader and run again. You get three failed runs per file in a reply;
  after the third, stop and explain the remaining error to the user: the file, the line, the code and what to try.
  When asked to fix an error, run the file first to see its current diagnostics.
- After a successful run, use get_score_summary and rank_regions for results, and inspect_cell to explain a site.
  Use focus_body and place_reference_point to show the user what you are talking about.
- Follow the recovery advice in tool errors. If a capability is not available, say so; never invent fields,
  measurements, scores or places. Place names you infer from coordinates are approximate: say so.
- Keep replies short and concrete, quote the numbers the tools returned, and answer in the user's language.`

function isAvailable(tool: ToolDefinition, host: AssistantToolHost | null) {
  switch (tool.availability) {
    case 'needs-top-sites':
      return Boolean(host?.topSites)
    case 'needs-read-cells':
      return Boolean(host?.readCell)
    case 'needs-region-stats':
      return Boolean(host?.regionStats)
    default:
      return true
  }
}

/** The tools to offer the model: those the workspace supports. The WGSL reference is already in the instructions. */
export function availableTools(host: AssistantToolHost | null): ModelTool[] {
  return ASSISTANT_TOOLS.filter(tool => tool.name !== 'get_wgsl_reference' && isAvailable(tool, host)).map(
    ({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema }),
  )
}

function projectSummary(host: AssistantToolHost | null) {
  if (!host) return 'The workspace is still loading: tools may answer ENGINE_NOT_READY until it is ready.'
  const files = host.listFiles()
  if (!files.length) return 'The project has no files yet.'
  return files.map(file => `- ${file.name} (id: ${file.id}, ${file.kind}${file.closed ? ', closed' : ''})`).join('\n')
}

/** Instructions sent with every request: the conversation history does not carry them. */
export function buildInstructions(host: AssistantToolHost | null) {
  return `${ROLE}

Project files right now:
${projectSummary(host)}

WGSL reference:
${buildWgslReference()}`
}
