# Assistant tools contract

The integrated chatbot and the local MCP server consume one provider-independent catalogue:
`ASSISTANT_TOOLS` in `src/assistant/tools/contract.ts`. It defines JSON inputs and outputs,
effects, availability, errors, limits, and the `AssistantToolHost` interface. This task supplies
the contract and pure helpers; it does not implement the workspace adapter, chat UI, model proxy,
MCP server, or missing GPU capabilities.

## Catalogue

| Tool                     | Effect  | Availability       | Purpose                                                         |
| ------------------------ | ------- | ------------------ | --------------------------------------------------------------- |
| `get_wgsl_reference`     | read    | v1                 | Compact reference generated from WGSL field metadata.           |
| `read_shader_files`      | read    | v1                 | List files or read selected sources and content versions.       |
| `edit_shader`            | project | v1                 | Apply exact patches atomically against a known version.         |
| `create_shader`          | project | v1                 | Create and open an independent shader or a score helper.        |
| `run_shader`             | run     | v1                 | Await a preview run, returning diagnostics or a summary.        |
| `get_score_summary`      | read    | v1                 | Read the last successful result without recomputing.            |
| `rank_regions`           | read    | needs-top-sites    | Read ranked peaks, with coordinates rather than place names.    |
| `inspect_cell`           | read    | needs-read-cells   | Read selected Earth measurements and an optional preview score. |
| `sample_planetary_point` | read    | v1                 | Sample Moon/Mars fields and obtain an exact WGSL expression.    |
| `focus_body`             | view    | v1                 | Focus a body in a specified or active preview.                  |
| `set_projection`         | view    | v1                 | Switch globe/plane, focusing Earth for the plane.               |
| `place_reference_point`  | view    | v1                 | Mark a Moon/Mars point without editing the shader.              |
| `compare_region`         | read    | needs-region-stats | Summarize an approximate Earth bounding box.                    |
| `cancel_run`             | run     | v1                 | Cancel an active run, reporting whether one existed.            |

`v1` identifies the first host implementation, not an already connected runtime. The three
staged tools must return `NOT_AVAILABLE` while their optional host methods are absent.
Do not fabricate rankings, cell measurements, or region statistics to fill those gaps.

## Requests and results

Each example packages a tool name, its input, and an illustrative successful `ToolResult`.
These are fixtures, not measurements from a live GPU run; they are independent examples rather
than one execution transcript. The reference response shows an excerpt; the actual tool returns
the complete `buildWgslReference()` text. Staged success examples describe their eventual output,
and remain unavailable in the current engine. Tests validate these exact requests.

### get_wgsl_reference

```json
{
  "name": "get_wgsl_reference",
  "input": {},
  "result": {
    "ok": true,
    "data": {
      "reference": "fn score(cell: EarthCell) -> f32: return 0..1, or NO_SCORE to omit a cell. Built-ins: NO_DATA, NO_SCORE, has_data(x), moon_point(lat, lon), mars_point(lat, lon)."
    }
  }
}
```

### read_shader_files

```json
{
  "name": "read_shader_files",
  "input": { "fileIds": ["score"] },
  "result": {
    "ok": true,
    "data": {
      "files": [
        {
          "id": "score",
          "name": "score.wgsl",
          "version": "87b6bbf7",
          "source": "fn score(cell: EarthCell) -> f32 { return 0.0; }",
          "truncated": false
        }
      ]
    }
  }
}
```

With `{}` as input, return metadata instead of source:
`{ files: [{ id, name, kind, closed, lineCount, version }] }`. Include closed files.
`example-*` IDs have kind `example` and remain editable. With `fileIds`, allow 1–5 IDs;
an unknown ID returns `FILE_NOT_FOUND` with `details.fileId`.

### edit_shader

```json
{
  "name": "edit_shader",
  "input": {
    "fileId": "assistant-jezero",
    "baseVersion": "87b6bbf7",
    "edits": [{ "oldText": "return 0.0;", "newText": "return 1.0;" }]
  },
  "result": {
    "ok": true,
    "data": {
      "fileId": "assistant-jezero",
      "version": "f2608cfe",
      "lineCount": 1,
      "changedLines": { "start": 1, "end": 1 }
    }
  }
}
```

The host first compares `baseVersion` with `sourceVersion(currentSource)` and returns
`VERSION_CONFLICT` with `details.currentVersion` if they differ. Then it calls `applyEdits`
and writes only on success. Version checking and writing must form one synchronous operation
on the latest project state; never yield between them. A successful patch does not explicitly
run the shader; use `run_shader` to await evaluation. The existing editor's automatic previews
remain an integration concern for task 2.

Patches match exact case, spaces, and newline bytes. Each match must occur exactly once,
including overlapping occurrences. Later patches see earlier replacements; all patches succeed
or none are written. Hashes are standard 32-bit FNV-1a over UTF-8, eight lowercase hex characters,
with no newline normalization. They are content versions, not cryptographic identifiers.
`changedLines` is the smallest enclosing range of the net changes in the final text, 1-based.
A deletion anchors to the next surviving line, including an empty trailing line. No net change
returns 1–1. Helpers count LF, CRLF, and CR without modifying the text.

### create_shader

```json
{
  "name": "create_shader",
  "input": {
    "name": "jezero.wgsl",
    "source": "fn score(cell: EarthCell) -> f32 { return 0.0; }"
  },
  "result": {
    "ok": true,
    "data": { "fileId": "assistant-jezero", "name": "jezero.wgsl", "version": "87b6bbf7" }
  }
}
```

Names follow `^[A-Za-z0-9._-]+\.wgsl$`, at most 64 characters; duplicates ignoring case
return `NAME_TAKEN`. Validation supplies `kind: "shader"` when absent. An independent shader
gets its own preview; a helper is included with `score.wgsl`. The host supplies omitted `source`:
`DEFAULT_SCORE_SHADER` for a shader, empty text for a helper. Preserve an explicit empty source.
This conditional default cannot be represented by the chosen JSON Schema subset.

### delete_shader

```json
{
  "name": "delete_shader",
  "input": { "fileId": "assistant-jezero" },
  "result": {
    "ok": true,
    "data": { "fileId": "assistant-jezero", "name": "jezero.wgsl" }
  }
}
```

Permanently removes a custom `.wgsl` shader or helper file from the project and cancels any
active run on its preview. Built-in files (`score.wgsl` and bundled examples) cannot be deleted
and return `INVALID_ARGUMENTS`. Deleting a user-owned file waits for user approval.

### run_shader

```json
{
  "name": "run_shader",
  "input": { "fileId": "assistant-jezero" },
  "result": {
    "ok": true,
    "data": {
      "fileId": "assistant-jezero",
      "status": "ok",
      "diagnostics": [],
      "summary": {
        "fileId": "assistant-jezero",
        "sourceVersion": "f2608cfe",
        "validCells": 31881940,
        "best": 0.998,
        "quantiles": { "p50": 0.041, "p90": 0.431, "p99": 0.877, "p999": 0.971 },
        "cellsAtLeast": { "0.5": 2200000, "0.8": 620000, "0.9": 180000 }
      },
      "partialPlanetaryData": false
    }
  }
}
```

Run exactly `selectShaderModule(files, fileId)`: `score` and helpers share a module;
independent shaders and built-in examples run alone. An occupied preview returns `BUSY`,
without cancelling the user's run. Timeout is 120,000 ms; cancellation must settle the waiting
caller and prevent publishing stale output. Preserve the shared GPU's `world.publish` queue.

Compilation/runtime failures are successful tool deliveries with `status: "compile_error"`
or `"runtime_error"`, `summary: null`, and diagnostics. Operational failures (missing file,
loading engine, occupied preview, timeout, cancellation, sampling failure) use `ok: false`.
Map diagnostic positions with `assembleShaderProject`/`findShaderLocation` to the original file.
Return at most 20 diagnostics, errors first, with `{ fileId, fileName, line, column, severity,
message, lineText }`; lines/columns are 1-based and `lineText` is at most 200 characters.
Engine-level diagnostics without a source location should anchor to line/column 1 of the
requested file and explain the engine failure. `partialPlanetaryData` reports incomplete samples.

### get_score_summary

```json
{
  "name": "get_score_summary",
  "input": { "fileId": "assistant-jezero" },
  "result": {
    "ok": true,
    "data": {
      "fileId": "assistant-jezero",
      "sourceVersion": "f2608cfe",
      "validCells": 31881940,
      "best": 0.998,
      "quantiles": { "p50": 0.041, "p90": 0.431, "p99": 0.877, "p999": 0.971 },
      "cellsAtLeast": { "0.5": 2200000, "0.8": 620000, "0.9": 180000 }
    }
  }
}
```

No recomputation; return `NO_RESULT` before a successful run. `sourceVersion` captures the
requested file content at dispatch, not its latest edit. Compute quantiles over all valid scores,
including zeros: `ScoreDistribution.quantile(-1, fraction)` uses a cutoff below zero;
`quantile(0, fraction)` would exclude zero scores. Counts use `valid` and inclusive `atLeast`.
For an empty distribution use the engine's best value 0 and zero quantiles/counts.

### rank_regions

```json
{
  "name": "rank_regions",
  "input": { "fileId": "assistant-jezero", "limit": 3 },
  "result": {
    "ok": true,
    "data": {
      "fileId": "assistant-jezero",
      "sites": [
        { "rank": 1, "latitude": -26.28, "longitude": 15.55, "score": 0.998 },
        { "rank": 2, "latitude": 30.4, "longitude": 58.2, "score": 0.991 },
        { "rank": 3, "latitude": 35.1, "longitude": -116.2, "score": 0.983 }
      ]
    }
  }
}
```

`limit` is an integer 1–50, default 10. Rank the 920 half-region peaks by score and locate
their centers through `layout.locate(address).center`; these are regional maxima rather than
the exact globally highest N cells. No place names are returned. Any geographical names inferred
by the model must be labelled approximate. Return `NOT_AVAILABLE` until top-sites exists;
`NO_RESULT` applies when that capability exists but the file has no result.

### inspect_cell

```json
{
  "name": "inspect_cell",
  "input": {
    "latitude": -26.28,
    "longitude": 15.55,
    "fields": ["slope_mean_deg", "terrain_valid_fraction"],
    "fileId": "assistant-jezero"
  },
  "result": {
    "ok": true,
    "data": {
      "latitude": -26.28,
      "longitude": 15.55,
      "center": { "latitude": -26.277, "longitude": 15.559 },
      "score": 0.998,
      "fields": { "slope_mean_deg": 2.431, "terrain_valid_fraction": 0.9987 }
    }
  }
}
```

Use `layout.addressAt(longitude, latitude)`; note its longitude-first parameter order.
Return requested coordinates and a nullable cell center. Omitted `fields` selects all measurement
and coverage fields; coordinate fields are excluded from this list. An explicit empty list means
no measurement fields. Unknown names return `INVALID_ARGUMENTS` with `details.field` and path.
Without `fileId` or a score, `score` is null; outside the grid the center is null and requested
measurements are null. `readCell` supplies measurements; the host adapter associates any requested
file score with the correct preview snapshot. `NOT_AVAILABLE` applies until read-cells exists.

### sample_planetary_point

```json
{
  "name": "sample_planetary_point",
  "input": {
    "body": "mars",
    "latitude": 18.4447,
    "longitude": 77.4508,
    "fields": ["terrain.slope_1km_deg"]
  },
  "result": {
    "ok": true,
    "data": {
      "body": "mars",
      "latitude": 18.445,
      "longitude": 77.451,
      "partial": false,
      "wgslCall": "mars_point(18.444700241088867, 77.45079803466797)",
      "measurements": [{ "field": "terrain.slope_1km_deg", "value": 2.431, "unit": "degrees" }]
    }
  }
}
```

The future host uses the shared cached `readPoint` from `earthWorkspaceResources`. Use
`canonicalPoint` then `formatPointCall` on the exact canonical coordinates; round only the
display numbers. Do not reconstruct `wgslCall` from the rounded coordinates. At a pole the
canonical longitude is zero; +180 canonicalizes to -180. All inputs are finite, latitude
[-90, 90] and east-positive longitude [-180, 180], in degrees.

`fields` uses body-specific `group.field` names from `PLANET_SHADER_FIELD_GROUPS`. Omitted
fields means all; an empty list means none. The JSON Schema lists the union of names, and
`validateToolInput` additionally rejects fields unavailable on the chosen body. Missing or
unusable measurements become null; preserve unit, partial status, and the exact WGSL call.
This contract does not implement transport or change the engine's existing quality/unit checks.

### focus_body

```json
{
  "name": "focus_body",
  "input": { "body": "mars", "fileId": "assistant-jezero" },
  "result": { "ok": true, "data": { "body": "mars" } }
}
```

Omit `fileId` to operate on the active preview. Focusing Moon or Mars switches to globe.

### set_projection

```json
{
  "name": "set_projection",
  "input": { "projection": "plane", "fileId": "assistant-jezero" },
  "result": { "ok": true, "data": { "projection": "plane", "body": "earth" } }
}
```

Omit `fileId` for the active preview. A plane always focuses Earth first.

### place_reference_point

```json
{
  "name": "place_reference_point",
  "input": { "body": "mars", "latitude": 18.4447, "longitude": 77.4508, "fileId": "assistant-jezero" },
  "result": {
    "ok": true,
    "data": {
      "body": "mars",
      "latitude": 18.445,
      "longitude": 77.451,
      "wgslCall": "mars_point(18.444700241088867, 77.45079803466797)"
    }
  }
}
```

Marking a point does not edit the source or run a shader. Use the returned call in a subsequent
`edit_shader` request. Omit `fileId` for the active preview.

### compare_region

```json
{
  "name": "compare_region",
  "input": {
    "name": "Atacama",
    "bounds": { "south": -27, "west": -71, "north": -22, "east": -67 },
    "fileId": "assistant-jezero",
    "fields": ["slope_mean_deg"]
  },
  "result": {
    "ok": true,
    "data": {
      "name": "Atacama",
      "bounds": { "south": -27, "west": -71, "north": -22, "east": -67 },
      "cells": 137000,
      "scoredCells": 131000,
      "score": { "best": 0.931, "p50": 0.302, "p90": 0.811 },
      "bestSite": { "latitude": -24.62, "longitude": -69.12, "score": 0.931 },
      "fields": { "slope_mean_deg": { "p10": 1.231, "p50": 4.321, "p90": 10.12 } }
    }
  }
}
```

The name (at most 64 characters) is echoed; it does not perform geocoding. The model supplies
and discloses an approximate box. Require `south < north`, `west < east`, both spans ≤30°,
and geographic ranges. No antimeridian crossing in v1. Omitted fields uses shader fields when
the host can detect them, otherwise all measurement/coverage fields. Field percentiles use null
for missing evidence. `score` and `bestSite` are null when there are no scored cells. Return
`NOT_AVAILABLE` until region statistics exists; otherwise `NO_RESULT` when appropriate.

### cancel_run

```json
{
  "name": "cancel_run",
  "input": { "fileId": "assistant-jezero" },
  "result": { "ok": true, "data": { "cancelled": false } }
}
```

`cancelled: false` means no run was active. Cancellation should settle any waiting `run_shader`
call with `CANCELLED` rather than leaving its promise pending.

## Error recovery

Every error uses `{ ok: false, error: { code, message, details? } }`; messages are English and
tell the caller how to recover. Details contain only JSON primitives.

| Code                | Model action                                                                          |
| ------------------- | ------------------------------------------------------------------------------------- |
| `INVALID_ARGUMENTS` | Fix the field at `details.path`; inspect `details.field` for an unknown measurement.  |
| `FILE_NOT_FOUND`    | List files again and choose the current ID (`details.fileId`).                        |
| `NAME_TAKEN`        | Choose another `.wgsl` name, ignoring case when comparing existing names.             |
| `VERSION_CONFLICT`  | Read the file again and rebase patches on `details.currentVersion`.                   |
| `PATCH_NOT_FOUND`   | Reread and copy the exact text; `details.editIndex` is zero-based.                    |
| `PATCH_AMBIGUOUS`   | Include more context; inspect `editIndex` and `occurrences`.                          |
| `NO_RESULT`         | Run the relevant shader successfully before requesting results.                       |
| `NOT_AVAILABLE`     | Explain the missing engine capability; do not invent evidence or retry in a loop.     |
| `ENGINE_NOT_READY`  | Wait for WebGPU/data loading to complete before retrying.                             |
| `BUSY`              | Wait for that preview, or explicitly cancel it before a new run.                      |
| `TIMEOUT`           | Explain the 120-second limit; simplify the shader and retry deliberately.             |
| `CANCELLED`         | Stop awaiting that run; start again only when needed.                                 |
| `SAMPLE_FAILED`     | Explain the planetary source failure and retry when the service is available.         |
| `INTERNAL`          | Follow the message; request a smaller response for size errors or report the failure. |

For example, a staged tool currently returns
`{ "ok": false, "error": { "code": "NOT_AVAILABLE", "message": "Top sites are not exposed by this engine. Explain this limitation and use the score summary instead." } }`.

## Complete workflows

### Find Jezero analogues from scratch

1. `get_wgsl_reference({})` to learn the actual field names and missing-data rules.
2. `sample_planetary_point({body:"mars", latitude:18.4447, longitude:77.4508})`; use its
   exact `wgslCall` and note any partial data.
3. `create_shader({name:"jezero-analogue.wgsl", source:"fn score(cell: EarthCell) -> f32 { return NO_SCORE; }"})`;
   retain its ID and version.
4. `edit_shader({fileId, baseVersion, edits:[{oldText:"return NO_SCORE;", newText:...}]})`;
   insert a WGSL comparison using `has_data` on both the sampled terrain and Earth measurements.
5. `run_shader({fileId})`; retain the summary and resolve diagnostics first if necessary.
6. `rank_regions({fileId, limit:10})` when top-sites is available; label any inferred place names approximate.
7. `inspect_cell({latitude, longitude, fileId, fields:["slope_mean_deg","relief_5km_m"]})`
   at a returned peak to explain the comparison when read-cells is available.

The workspace host supports steps 6–7; a host without `topSites`/`readCell` returns `NOT_AVAILABLE`. Explain that limitation and use the real summary;
do not claim to have inspected specific Earth measurements.

### Fix a shader that does not compile

1. `run_shader({fileId})` returns `status:"compile_error"` and original file/line diagnostics.
2. `read_shader_files({fileIds:[diagnostic.fileId]})` to read the exact text and latest version.
3. `edit_shader({fileId:diagnostic.fileId, baseVersion:version, edits:[...]})` targeting that source.
4. `run_shader({fileId})` returns `status:"ok"` after the fix, or fresh diagnostics.

Limit repair cycles to **three attempts**. After three unsuccessful fixes, explain the actual
error and show the relevant source to the user. Reread after a version conflict, never overwrite
the whole file to avoid patch matching.

### Explain why one site scores better than another

1. `rank_regions({fileId, limit:3})` obtains real candidate coordinates when available.
2. `inspect_cell({latitude:-26.28, longitude:15.55, fileId, fields:["relief_5km_m","tpi_21km_m","annual_precip_mm"]})`
   supplies score and evidence for the approximate southern Namibia location.
3. `compare_region({name:"Atacama", bounds:{south:-27,west:-71,north:-22,east:-67}, fileId,
   fields:["relief_5km_m","tpi_21km_m","annual_precip_mm"]})` supplies regional statistics
   for a disclosed approximate box, rather than an exact administrative region.
4. Explain the formula's penalties using those measured fields, distinguish a single cell from
   region percentiles, and identify missing evidence. Place names and bounds remain approximate.

All three analytical calls depend on staged capabilities. If unavailable, state that this
comparison cannot yet be supported by engine evidence.

## Response budgets and helpers

`roundCoordinate` and `roundScore` return numbers with three decimal places of precision
(JSON omits trailing zeros). `roundMeasurement` uses four significant digits; non-finite numbers,
`NO_DATA`/`PLANET_NO_DATA` and its f32 representation become null. Zero is a real value.
Coordinate/score helpers also return null for non-finite input; normal tool inputs validate
their geographic ranges first. Cell counts remain unchanged integers.

`limitResult(value, maxChars = TOOL_LIMITS.maxResultChars)` returns a `ToolResult`, never mutates
its input, and measures the **complete success envelope** as serialized JSON, at most 8,000
characters by default. It removes array tails, preferring the largest list, and adds
`truncated: true` to the nearest containing object. It preserves scalar values, item order,
and prefixes. Nested lists mark their own object, not an unrelated outer object. An oversized
scalar/object after trimming, a root array without a containing object, or non-JSON data produces
`INTERNAL` with recovery guidance. Empty lists may therefore be returned with `truncated: true`.
Error messages themselves are outside the success budget.

The host must cap each returned file source at 20,000 characters and mark that file's `truncated`
boolean, then apply the overall budget. A file that exceeds the overall budget can be omitted
when the files array is trimmed. Do not patch omitted text; request fewer/smaller files or use
the editor for a source larger than the response budget. This v1 contract has no source paging.
The host also caps diagnostics at 20 (errors first) and each diagnostic line at 200 characters.
Patches allow 1–20 edits, `oldText` of 1–4,000 characters and `newText` of 0–8,000 characters.

`validateToolInput` validates the closed JSON Schema subset, returns a fresh value with schema
defaults, and adds the region/body-specific checks that the subset cannot express. Omitted
optional fields remain omitted unless a schema default exists; explicitly invalid values are
never coerced. Strings use Unicode character counts as JSON Schema does. Inputs must be plain
JSON objects; inherited properties cannot satisfy required arguments. Call it before accessing
the host. No runtime module in this implementation imports `.wgsl?raw` or requires WebGPU.

## Engine gaps

1. **Awaitable runs:** `useEarthWorkspace().runShader(source)` currently returns void; completion
   arrives through React state (`busy`, diagnostics, `shaderActive`). Expose a promise-based
   result from the existing async `run(job)` and settle it on success, failure, cancellation,
   timeout, unmount, and device loss. Do not infer completion from unrelated previews.
2. **Project state:** `projectFiles`, `currentProject`, `updateProject`, `addFile`, preview runs,
   and scene diagnostics belong to `SharedSkyWorkspace`. Task 2 must adapt the current state,
   keep editor buffers synchronized, and persist through `saveShaderProject`.
3. **Score distributions:** `SurfaceRenderer.distribution` is private and published internally
   with `publishScoreInfo`. Expose an immutable per-preview snapshot for `get_score_summary`.
4. **Top sites:** `prepareComputedScores` reads 920 peaks but reduces them to `bestAddress`.
   Return the peaks and map their addresses to centers, preserving stable ordering on ties.
   Until then `topSites?` is absent and `rank_regions` returns `NOT_AVAILABLE`.
5. **Read cells:** `EarthScore.readCells(addresses)` does not exist. Add a small selective GPU
   readback later; do not copy the entire dataset to JavaScript. Until then `readCell?` is absent.
6. **Region statistics:** no existing GPU reduction computes counts, score percentiles, and
   requested field percentiles in bounds. Implement that separately before enabling `regionStats?`.
7. **Concurrency:** preserve `world.publish`, which serializes dispatch and score copying across
   previews sharing a device. Choose `BUSY` for another request on the same occupied preview;
   do not silently cancel it. `cancel_run` remains an explicit separate action.

Per-file result ownership is explicit: `AssistantToolHost.readCell` receives the optional `fileId`
of `inspect_cell` and returns that file preview's score snapshot, even after a different comparison
has run on the shared GPU. `setProjection` returns the body shown afterwards.

Track the assembled module or all executed file versions internally. Editing a helper can change
the result without changing `score.wgsl`; `ScoreSummary.sourceVersion` alone is therefore not a
complete module cache key. Preserve its public meaning as the requested file's content version.

Plan source reads within the 8,000-character response budget. The 20,000-character per-source
ceiling does not guarantee that source fits in a response; array trimming can omit it entirely.
The adapter must mark partial sources, and reading later parts of large files will need a future
range/paging extension. Regional statistics also remain a separate capability after top-sites
and read-cells are implemented.

The interface's `runShader` is a future adapter contract, not the current React hook's signature.
Adapter operational failures must be converted into the fixed `ToolError` envelope. All
success data crossing chatbot/MCP boundaries must be JSON, never React objects or GPU buffers.

## Consumer policies and adapters

Keep the existing landing-page names: `edit_shader`, `create_shader`, `rank_regions`,
`inspect_cell`, `compare_region`. No delete tool in v1. `effect` gives consumers enough information
to choose confirmation policy. The proposed future chat policy asks before editing existing
user files and allows edits to assistant-created files directly; ownership tracking and any
confirmation UI belong to the consumer. This contract performs no confirmation or dispatch.

Map the catalogue directly for MCP:

```ts
const mcpTools = ASSISTANT_TOOLS.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema,
}))
```

For provider function calling, use the same schema as `parameters`, adding only that provider's
outer wrapper as needed:

```ts
const functions = ASSISTANT_TOOLS.map(({ name, description, inputSchema }) => ({
  name,
  description,
  parameters: inputSchema,
}))
```

Do not duplicate tool definitions in either adapter. Do not enable a provider's stricter schema
mode automatically: optional arguments and the body/bounds semantic checks still belong to this
contract's validator. Use `ToolInput<N>`, `ToolOutput<N>`, `ToolResult<T>`, and `AssistantToolHost`
for typed dispatch in task 2, and share `buildWgslReference()` with the system prompt and tool.

## Workspace host

`dispatchTool(host, name, input, signal?)` in `src/assistant/tools/dispatch.ts` is the single entry
point for both consumers. It validates the input, checks files and versions, applies patches,
enforces the run timeout, rounds numbers, caps diagnostics and sources, applies `limitResult`,
and converts every failure into a `ToolResult` error; it never throws. Hosts throw `ToolFailure`
for operational errors with a fixed code.

`WorkspaceToolHost` (`src/workspace/assistantToolHost.ts`) adapts the shader project and the
mounted previews; `SharedSkyWorkspace` builds it with `useAssistantToolHost` and publishes it
through `getAssistantToolHost()`/`subscribeAssistantToolHost()` in `src/assistant/toolHostStore.ts`.
In development, `globalThis.earthConnectTools.call(name, input)` dispatches against it.

- **Runs** go through the preview's own Run path and await the session's `onRunSettled`
  notification for the exact assembled source. A preview already running that source (the
  automatic preview after an edit) is awaited instead of restarted; a different source is `BUSY`.
  A closed or hidden preview is opened first.
- **Edits** replace the source and refresh the editor models immediately; the editor's undo
  history for that file restarts.
- `rank_regions` and `inspect_cell` are available: `topSites` and `readCell` read the file's
  preview. `compare_region` still returns `NOT_AVAILABLE` until region statistics exist.

## Verification

Run `npm run test:assistant` (contract, dispatch, and host suites), `npm run test:shader`, `npx tsc -b --noEmit`, `npm run lint`,
and `npm run format:check` with Node 24. The assistant suite needs neither downloaded assets nor
GPU/browser access. Shader regression first fetches pinned render assets and can be blocked by
network access independently of this contract. Run formatting checks on changed files when a
checkout contains unrelated formatting differences; do not normalize protected engine files
as part of this contract change.
