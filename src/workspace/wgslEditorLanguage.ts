import * as monaco from 'monaco-editor'
import type { CompletionItem, Hover, Position, Range } from 'vscode-languageserver-types'
import { registerSharedWgslAnalyzer } from './planetaryShaderAnalysis'
import { assembleShaderProject, findShaderLocation } from './shaderProject'
import {
  completionReceiver,
  formatCompletionField,
  formatHoverField,
  hoverReceiver,
  parseShaderFieldDocumentation,
  shaderFieldHelp,
  shaderFieldsForReceiver,
  WGSL_BUILTIN_DOCUMENTATION,
} from './shaderDocumentation'
import type { WgslDiagnostic, WgslEditorState } from './wgslEditorSession'
import { startWgslLanguageServer } from './wgslLanguageServer'
import { wgslKeywords as keywords, wgslLanguageId as language, wgslTypes as types } from './wgslTheme'

const analyzerOwner = 'wgsl-analyzer'
const gpuOwner = 'webgpu'
const builtins = WGSL_BUILTIN_DOCUMENTATION
function virtualSource(prelude: string, code: string) {
  return prelude ? code + '\n' + prelude : code
}

function editorRange(range: Range, firstLine = 1) {
  return new monaco.Range(
    range.start.line + 2 - firstLine,
    range.start.character + 1,
    range.end.line + 2 - firstLine,
    range.end.character + 1,
  )
}

function hoverContents(hover: Hover): monaco.IMarkdownString[] {
  const entries = Array.isArray(hover.contents) ? hover.contents : [hover.contents]
  return entries.map(entry => {
    if (typeof entry === 'string') return { value: entry }
    if ('language' in entry) return { value: '\x60\x60\x60' + entry.language + '\n' + entry.value + '\n\x60\x60\x60' }
    if (entry.kind === 'plaintext') return { value: entry.value.replace(/[\\`*_[\]{}<>]/g, '\\$&') }
    return { value: entry.value }
  })
}

function editorSuggestion(
  item: CompletionItem,
  defaultRange: monaco.IRange,
  firstLine: number,
  lineCount: number,
): monaco.languages.CompletionItem {
  const edit = item.textEdit
  const localRange = (range: Range) => {
    const local = editorRange(range, firstLine)
    return local.startLineNumber >= 1 && local.endLineNumber <= lineCount ? local : undefined
  }
  const insert = edit && 'insert' in edit ? localRange(edit.insert) : undefined
  const replace = edit && 'replace' in edit ? localRange(edit.replace) : undefined
  const range = edit && ('range' in edit ? localRange(edit.range) : insert && replace && { insert, replace })
  const kinds = monaco.languages.CompletionItemKind
  const kindsByProtocol: Partial<Record<number, monaco.languages.CompletionItemKind>> = {
    2: kinds.Method,
    3: kinds.Function,
    5: kinds.Field,
    6: kinds.Variable,
    7: kinds.Class,
    14: kinds.Keyword,
    21: kinds.Constant,
    22: kinds.Struct,
    25: kinds.TypeParameter,
  }
  return {
    label: item.label,
    kind: kindsByProtocol[item.kind ?? 0] ?? kinds.Text,
    insertText: edit?.newText ?? item.insertText ?? item.label,
    range: range ?? defaultRange,
    detail: item.detail,
    documentation:
      typeof item.documentation === 'string'
        ? item.documentation
        : item.documentation && { value: item.documentation.value },
    filterText: item.filterText,
    sortText: item.sortText,
  }
}

function fieldSuggestions(prelude: string, source: string, receiver: string | undefined, range: monaco.IRange) {
  const kind = monaco.languages.CompletionItemKind
  const allFields = parseShaderFieldDocumentation(prelude)
  const contextual = receiver ? shaderFieldsForReceiver(prelude, source, receiver) : []
  const candidates = contextual.length ? contextual : allFields
  const names = [...new Set(candidates.map(field => field.name))]
  return names.map(name => {
    const help = formatCompletionField(shaderFieldHelp(prelude, source, name, receiver))
    return {
      label: name,
      insertText: name,
      kind: kind.Field,
      range,
      detail: help?.detail,
      documentation: help?.documentation,
    }
  })
}

function fallbackSuggestions(
  model: monaco.editor.ITextModel,
  position: monaco.Position,
  range: monaco.IRange,
  prelude: string,
  source: string,
) {
  const before = model.getValue().slice(0, model.getOffsetAt(position))
  const receiver = completionReceiver(before)
  if (receiver || /\.\s*\w*$/.test(before)) return fieldSuggestions(prelude, source, receiver, range)
  const kind = monaco.languages.CompletionItemKind
  return [
    ...keywords.map(name => ({ label: name, insertText: name, kind: kind.Keyword, range })),
    ...types.map(name => ({ label: name, insertText: name, kind: kind.Class, range })),
    ...Object.entries(builtins).map(([name, doc]) => ({
      label: name,
      insertText: name,
      kind: name === 'NO_SCORE' || name === 'NO_DATA' ? kind.Constant : kind.Function,
      range,
      documentation: doc,
    })),
  ]
}

// The upstream server can return no hover information. Keep common shader
// functions, declarations and EarthCell field documentation available locally.
function localHover(model: monaco.editor.ITextModel, position: monaco.Position, program: string) {
  const token = model.getWordAtPosition(position)
  if (!token) return null
  const name = token.word
  const before = model
    .getValue()
    .slice(0, model.getOffsetAt(new monaco.Position(position.lineNumber, token.startColumn)))
  const receiver = hoverReceiver(before)
  if (receiver) {
    const help = formatHoverField(shaderFieldHelp(program, program, name, receiver))
    if (help) return { contents: help.map(value => ({ value })) }
  }
  if (Object.hasOwn(builtins, name)) return { contents: [{ value: builtins[name] }] }
  if (!/^[a-zA-Z_]\w*$/.test(name)) return null
  const declaration = program.match(new RegExp('\\b(?:let|const|var|fn|struct)\\s+' + name + '\\b[^;{\\n]*'))
  return declaration ? { contents: [{ value: '\x60\x60\x60wgsl\n' + declaration[0].trim() + '\n\x60\x60\x60' }] } : null
}

const severity = {
  error: monaco.MarkerSeverity.Error,
  warning: monaco.MarkerSeverity.Warning,
  info: monaco.MarkerSeverity.Info,
}

function setGpuMarkers(model: monaco.editor.ITextModel, diagnostics: readonly WgslDiagnostic[] = []) {
  monaco.editor.setModelMarkers(
    model,
    gpuOwner,
    diagnostics.map(item => ({
      ...model.validateRange(
        item.line > 0
          ? new monaco.Range(item.line, item.column, item.line, item.column + Math.max(1, item.length ?? 1))
          : new monaco.Range(1, 1, 1, model.getLineMaxColumn(1)),
      ),
      message: item.message,
      severity: severity[item.severity],
      source: 'WebGPU',
    })),
  )
}

function lspPosition(position: monaco.Position, firstLine: number): Position {
  return { line: position.lineNumber + firstLine - 2, character: position.column - 1 }
}

type Program = ReturnType<typeof assembleShaderProject>
type Server = Awaited<ReturnType<typeof startWgslLanguageServer>>
type PublishDiagnostics = NonNullable<Parameters<typeof startWgslLanguageServer>[1]>

export function clearWgslMarkers(model: monaco.editor.ITextModel) {
  monaco.editor.setModelMarkers(model, analyzerOwner, [])
  monaco.editor.setModelMarkers(model, gpuOwner, [])
}

export class WgslEditorLanguage {
  private readonly controller = new AbortController()
  private server: Server | undefined
  private unregisterAnalyzer: (() => void) | undefined
  private startupTimer: number | undefined
  private program = assembleShaderProject([])
  private virtualProgram = ''
  private sentSource = ''
  private sentProgram = this.program

  constructor(
    private readonly panel: HTMLDivElement,
    private readonly getProps: () => WgslEditorState,
    private readonly modelIds: ReadonlyMap<monaco.editor.ITextModel, string>,
    private readonly models: ReadonlyMap<string, { model: monaco.editor.ITextModel }>,
    private readonly assemble: (fileId: string) => Program,
  ) {}

  configure(resources: monaco.IDisposable[]) {
    resources.push(
      monaco.languages.registerCompletionItemProvider(language, {
        triggerCharacters: ['.'],
        provideCompletionItems: async (model, position, _context, token) => {
          const snapshot = this.program
          const prelude = this.getProps().prelude
          const fileId = this.modelIds.get(model)
          if (!fileId) return null
          const segment = snapshot.segments.find(part => part.fileId === fileId)
          const word = model.getWordUntilPosition(position)
          const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
          const before = model.getValue().slice(0, model.getOffsetAt(position))
          const receiver = completionReceiver(before)
          const isFieldCompletion = Boolean(receiver || /\.\s*\w*$/.test(before))
          if (this.server && segment) {
            const text = this.virtualProgram
            const result = await this.server.complete(lspPosition(position, segment.startLine)).catch(() => null)
            if (token.isCancellationRequested || snapshot !== this.program || text !== this.virtualProgram) return null
            const entries = Array.isArray(result) ? result : result?.items
            if (entries?.length)
              return {
                suggestions: entries.map(item => {
                  const suggestion = editorSuggestion(item, range, segment.startLine, segment.lineCount)
                  if (!isFieldCompletion) return suggestion
                  const documentation = typeof suggestion.documentation === 'string'
                    ? suggestion.documentation
                    : suggestion.documentation?.value ?? ''
                  const help = formatCompletionField(
                    shaderFieldHelp(prelude, text, item.label, receiver, documentation),
                  )
                  return help
                    ? {
                        ...suggestion,
                        detail: help.detail,
                        documentation: help.documentation,
                      }
                    : suggestion
                }),
                incomplete: !Array.isArray(result) && result?.isIncomplete,
              }
          }
          return {
            suggestions: fallbackSuggestions(model, position, range, prelude, this.virtualProgram),
          }
        },
      }),
    )
    resources.push(
      monaco.languages.registerHoverProvider(language, {
        provideHover: async (model, position, token) => {
          const snapshot = this.program
          const prelude = this.getProps().prelude
          const fileId = this.modelIds.get(model)
          if (!fileId) return null
          const segment = snapshot.segments.find(part => part.fileId === fileId)
          if (this.server && segment) {
            const text = this.virtualProgram
            const result = await this.server.hover(lspPosition(position, segment.startLine)).catch(() => null)
            if (token.isCancellationRequested || snapshot !== this.program || text !== this.virtualProgram) return null
            if (result) {
              const range = result.range && model.validateRange(editorRange(result.range, segment.startLine))
              const fieldToken = model.getWordAtPosition(position)
              if (fieldToken) {
                const before = model
                  .getValue()
                  .slice(0, model.getOffsetAt(new monaco.Position(position.lineNumber, fieldToken.startColumn)))
                const receiver = hoverReceiver(before)
                const help = receiver
                  ? formatHoverField(shaderFieldHelp(prelude, text, fieldToken.word, receiver))
                  : undefined
                if (help) return { contents: [...hoverContents(result), ...help.map(value => ({ value }))], range }
              }
              return { contents: hoverContents(result), range }
            }
          }
          return localHover(
            model,
            position,
            segment ? this.virtualProgram : virtualSource(this.getProps().prelude, this.assemble(fileId).source),
          )
        },
      }),
    )
  }

  sync() {
    const next = this.assemble(this.getProps().activeFileId)
    if (
      next.source !== this.program.source ||
      next.segments.length !== this.program.segments.length ||
      next.segments.some(
        (segment, index) =>
          segment.fileId !== this.program.segments[index].fileId ||
          segment.lineCount !== this.program.segments[index].lineCount,
      )
    ) {
      this.program = next
    }
    this.virtualProgram = virtualSource(this.getProps().prelude, this.program.source)
    if (!this.server || (this.sentSource === this.virtualProgram && this.sentProgram === this.program)) return
    this.sentSource = this.virtualProgram
    this.sentProgram = this.program
    this.clearAnalyzerMarkers()
    this.server.change(this.virtualProgram)
  }

  updateMarkers() {
    const entries = this.getProps().diagnostics ?? []
    const defaultFile = this.getProps().activeFileId
    for (const [id, { model }] of this.models) {
      setGpuMarkers(
        model,
        entries.filter(item => (item.fileId ?? defaultFile) === id),
      )
    }
  }

  private clearAnalyzerMarkers() {
    for (const { model } of this.models.values()) monaco.editor.setModelMarkers(model, analyzerOwner, [])
  }

  private fallback = () => {
    if (this.controller.signal.aborted) return
    this.unregisterAnalyzer?.()
    this.unregisterAnalyzer = undefined
    this.server?.dispose()
    this.server = undefined
    this.panel.dataset.languageService = 'local'
    this.clearAnalyzerMarkers()
  }

  private publishDiagnostics: PublishDiagnostics = ({ diagnostics: entries }) => {
    if (this.controller.signal.aborted) return
    const markers = new Map<string, monaco.editor.IMarkerData[]>()
    for (const item of entries) {
      const location = findShaderLocation(this.sentProgram.segments, item.range.start.line + 1)
      const model = location && this.models.get(location.fileId)?.model
      if (!model) continue
      const firstLine = item.range.start.line + 2 - location.line
      const list = markers.get(location.fileId) ?? []
      list.push({
        ...model.validateRange(editorRange(item.range, firstLine)),
        message: typeof item.message === 'string' ? item.message : item.message.value,
        severity:
          item.severity === 2
            ? monaco.MarkerSeverity.Warning
            : item.severity === 3
              ? monaco.MarkerSeverity.Info
              : item.severity === 4
                ? monaco.MarkerSeverity.Hint
                : monaco.MarkerSeverity.Error,
        source: item.source ?? 'wgsl-analyzer',
      })
      markers.set(location.fileId, list)
    }
    for (const [id, { model }] of this.models)
      monaco.editor.setModelMarkers(model, analyzerOwner, markers.get(id) ?? [])
  }

  start() {
    if (!globalThis.crossOriginIsolated) {
      this.panel.dataset.languageService = 'local'
      return
    }
    this.panel.dataset.languageService = 'starting'
    this.startupTimer = window.setTimeout(() => {
      this.fallback()
      this.controller.abort()
    }, 15_000)
    void startWgslLanguageServer(
      () => {
        this.sentProgram = this.program
        this.sentSource = this.virtualProgram
        return this.virtualProgram
      },
      this.publishDiagnostics,
      this.fallback,
      this.controller.signal,
    )
      .then(ready => {
        if (this.controller.signal.aborted) return
        this.server = ready
        this.unregisterAnalyzer = registerSharedWgslAnalyzer(ready.syntaxTreeFor)
        this.panel.dataset.languageService = 'wgsl-analyzer'
        this.sync()
        this.getProps().onAnalyzerReady?.()
      })
      .catch(this.fallback)
      .finally(() => window.clearTimeout(this.startupTimer))
  }

  dispose() {
    this.unregisterAnalyzer?.()
    this.unregisterAnalyzer = undefined
    this.controller.abort()
    window.clearTimeout(this.startupTimer)
  }
}
