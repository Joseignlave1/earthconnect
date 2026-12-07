import {
  getService,
  IContextKeyService,
  IEditorGroupsService,
  IEditorService,
  IQuickInputService,
} from '@codingame/monaco-vscode-api'
import { Codicon } from '@codingame/monaco-vscode-api/vscode/vs/base/common/codicons'
import { KeyCode, KeyMod } from '@codingame/monaco-vscode-api/vscode/vs/base/common/keyCodes'
import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'
import { DisposableStore } from '@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle'
import { isCodeEditor } from '@codingame/monaco-vscode-api/vscode/vs/editor/browser/editorBrowser'
import { Range } from '@codingame/monaco-vscode-api/vscode/vs/editor/common/core/range'
import { MessageController } from '@codingame/monaco-vscode-api/vscode/vs/editor/contrib/message/browser/messageController'
import { MenuId, MenuRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions'
import {
  CommandsRegistry,
  type ICommandHandler,
} from '@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands'
import { ContextKeyExpr } from '@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey'
import {
  KeybindingWeight,
  KeybindingsRegistry,
} from '@codingame/monaco-vscode-api/vscode/vs/platform/keybinding/common/keybindingsRegistry'
import { assistantChatScheme } from './assistantChatEditor'
import { registerFixWithAssistant } from './assistantQuickFix'
import { dataReferenceScheme } from './dataReferenceEditor'
import { buildLithologyGuard, LITHOLOGY_CATEGORIES } from './lithologyCategories'
import { isBuiltInShaderFile, type ShaderFile, type ShaderFileKind } from './shaderProject'
import { getPreviewFileId, shaderPreviewScheme } from './shaderPreviewEditor'
import { getFileId } from './shaderWorkbench'
import { wgslLanguageId } from './wgslTheme'

type ProjectActions = {
  getFiles: () => readonly ShaderFile[]
  getActiveFileId: () => string
  onNewFile: (kind: ShaderFileKind) => void
  onRenameFile: (id: string, name: string) => void
  onDeleteFile: (id: string) => boolean
  onReopenFile: (id: string) => void
  onToggleVim: () => void
  onShowPreview: (id: string) => Promise<void>
  onRevealSource: (id: string) => Promise<void>
  onOpenAssistant: () => Promise<void>
  onOpenDataReference: () => Promise<void>
}

const editorIsWgsl = ContextKeyExpr.equals('resourceLangId', wgslLanguageId)
const editorIsPreview = ContextKeyExpr.equals('resourceScheme', shaderPreviewScheme)
const editorIsAssistant = ContextKeyExpr.equals('resourceScheme', assistantChatScheme)
const editorIsReference = ContextKeyExpr.equals('resourceScheme', dataReferenceScheme)
const editorIsProject = ContextKeyExpr.or(editorIsWgsl, editorIsPreview, editorIsAssistant, editorIsReference)
const vimKey = 'earthWgsl.vimEnabled'
const closedFilesKey = 'earthWgsl.hasClosedFiles'
const deletableFilesKey = 'earthWgsl.hasDeletableFiles'

function wgslFileName(value: string) {
  const name = value.trim()
  return /\.wgsl$/i.test(name) ? name : `${name}.wgsl`
}

function resourceForAction(groups: IEditorGroupsService, resource: unknown, commandContext: unknown) {
  const context = commandContext ?? resource
  const { groupId, editorIndex } = (context ?? {}) as { groupId?: number; editorIndex?: number }
  const group = groupId === undefined ? groups.activeGroup : groups.getGroup(groupId)
  // The toolbar can pass the resource of a previously focused tab.
  if (groupId !== undefined && editorIndex === undefined) return group?.activeEditor?.resource
  if (URI.isUri(resource)) return resource
  return editorIndex === undefined ? group?.activeEditor?.resource : group?.getEditorByIndex(editorIndex)?.resource
}

function registerOpenAssistant(store: DisposableStore, open: () => Promise<void>) {
  const command = { id: 'earthWgsl.openAssistant', title: 'Open Assistant', icon: Codicon.sparkle }
  store.add(CommandsRegistry.registerCommand(command.id, open))
  store.add(
    MenuRegistry.appendMenuItem(MenuId.EditorTitle, {
      command,
      when: ContextKeyExpr.and(editorIsProject, editorIsAssistant.negate()),
      group: 'navigation',
      order: 10,
    }),
  )
  store.add(MenuRegistry.appendMenuItem(MenuId.CommandPalette, { command, group: '2_wgsl' }))
  store.add(
    KeybindingsRegistry.registerKeybindingRule({
      id: command.id,
      primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyI,
      weight: KeybindingWeight.WorkbenchContrib,
    }),
  )
}

function registerOpenDataReference(store: DisposableStore, open: () => Promise<void>) {
  const command = { id: 'earthWgsl.openDataReference', title: 'Open Data Reference', icon: Codicon.book }
  store.add(CommandsRegistry.registerCommand(command.id, open))
  store.add(
    MenuRegistry.appendMenuItem(MenuId.EditorTitle, {
      command,
      when: ContextKeyExpr.and(editorIsProject, editorIsReference.negate()),
      group: 'navigation',
      order: 11,
    }),
  )
  store.add(MenuRegistry.appendMenuItem(MenuId.CommandPalette, { command, group: '2_wgsl' }))
}

function activeShaderEditor(service: IEditorService) {
  const editor = service.activeTextEditorControl
  if (!isCodeEditor(editor)) return
  const model = editor.getModel()
  const fileId = getFileId(service.activeEditor?.resource)
  if (fileId && model?.getLanguageId() === wgslLanguageId && fileId === getFileId(model.uri)) return { editor, model }
}

function registerLithologyFilter(store: DisposableStore, quickInput: IQuickInputService) {
  const command = { id: 'earthWgsl.insertLithologyFilter', title: 'Earth Connect: Insert Geology (Lithology) Filter…' }
  store.add(
    CommandsRegistry.registerCommand(command.id, async accessor => {
      const service = accessor.get(IEditorService)
      const active = activeShaderEditor(service)
      if (!active) return
      const picked = await quickInput.pick(
        LITHOLOGY_CATEGORIES.map(({ code, label, shortCode }) => ({
          code,
          label,
          description: `${shortCode} · ${code}`,
        })),
        { title: command.title, placeHolder: 'Select a lithology to keep in the score' },
      )
      if (!picked) return
      const current = activeShaderEditor(service)
      if (current?.editor !== active.editor || current.model !== active.model) return
      const { editor, model } = current
      const guard = buildLithologyGuard(model.getValue(), picked.code)
      if (!guard) {
        MessageController.get(editor)?.showMessage(
          'This file needs a score function that takes an EarthCell and returns f32 to insert a lithology filter.',
          editor.getPosition() ?? model.getPositionAt(0),
        )
        return
      }
      const range = Range.fromPositions(model.getPositionAt(guard.insertOffset))
      editor.pushUndoStop()
      editor.executeEdits(command.id, [{ range, text: guard.text }])
      editor.pushUndoStop()
    }),
  )
  for (const menu of [MenuId.CommandPalette, MenuId.EditorTitle, MenuId.EditorContext]) {
    store.add(MenuRegistry.appendMenuItem(menu, { command, when: editorIsWgsl, group: '2_wgsl', order: 7 }))
  }
}

function createDeleteFileHandler(project: ProjectActions, quickInput: IQuickInputService): ICommandHandler {
  return async (accessor, resource, commandContext) => {
    const actionResource = resourceForAction(accessor.get(IEditorGroupsService), resource, commandContext)
    const directId = getFileId(actionResource) ?? getPreviewFileId(actionResource)
    const deletable = project.getFiles().filter(file => !isBuiltInShaderFile(file.id))
    if (!deletable.length) return
    let target = directId ? deletable.find(file => file.id === directId) : undefined
    if (!target) {
      const picked = await quickInput.pick(
        deletable.map(file => ({
          label: file.name,
          description: file.closed ? 'closed' : undefined,
          id: file.id,
        })),
        { title: 'Delete WGSL File', placeHolder: 'Select a custom WGSL file to permanently delete' },
      )
      if (!picked) return
      target = deletable.find(file => file.id === picked.id)
    }
    if (!target) return
    const choice = await quickInput.pick(
      [
        { label: `Delete ${target.name}`, detail: 'This permanently removes the file and cannot be undone.', ok: true },
        { label: 'Cancel', ok: false },
      ],
      { title: `Delete ${target.name}?`, placeHolder: 'Confirm permanent deletion' },
    )
    if (choice?.ok) project.onDeleteFile(target.id)
  }
}

export async function registerShaderProjectActions(project: ProjectActions) {
  const [context, quickInput] = await Promise.all([getService(IContextKeyService), getService(IQuickInputService)])
  const vim = context.createKey<boolean>(vimKey, false)
  const closedFiles = context.createKey<boolean>(closedFilesKey, false)
  const deletableFiles = context.createKey<boolean>(deletableFilesKey, false)
  const canDeleteFile = ContextKeyExpr.and(editorIsProject, ContextKeyExpr.has(deletableFilesKey))
  const store = new DisposableStore()

  function register(
    id: string,
    title: string,
    order: number,
    run: ICommandHandler,
    when = editorIsWgsl,
    toggled?: ReturnType<typeof ContextKeyExpr.has>,
  ) {
    const command = { id: `earthWgsl.${id}`, title, toggled }
    store.add(CommandsRegistry.registerCommand(command.id, run))
    store.add(MenuRegistry.appendMenuItem(MenuId.EditorTitle, { command, when, group: '2_wgsl', order }))
    return command
  }

  register('newFile', 'New WGSL Shader', 1, () => project.onNewFile('shader'), editorIsProject)
  register('newHelper', 'New WGSL Helper', 2, () => project.onNewFile('helper'), editorIsProject)
  register('renameFile', 'Rename WGSL File…', 3, async (accessor, resource, commandContext) => {
    const fileId =
      getFileId(resourceForAction(accessor.get(IEditorGroupsService), resource, commandContext)) ??
      project.getActiveFileId()
    const file = project.getFiles().find(file => file.id === fileId)
    if (!file) return
    const value = await quickInput.input({
      title: 'Rename WGSL File',
      value: file.name,
      valueSelection: [0, file.name.replace(/\.wgsl$/i, '').length],
      validateInput: async value => {
        const name = wgslFileName(value)
        if (name.toLowerCase() === '.wgsl' || /[\\/]/.test(name)) return 'Enter a file name without a path.'
        if (name.length > 80) return 'Enter a file name with at most 80 characters.'
        if (project.getFiles().some(other => other.id !== file.id && other.name.toLowerCase() === name.toLowerCase())) {
          return 'A file with that name already exists.'
        }
      },
    })
    if (value !== undefined) project.onRenameFile(file.id, wgslFileName(value))
  })
  register(
    'reopenFile',
    'Reopen WGSL File…',
    4,
    async () => {
      const files = project
        .getFiles()
        .filter(file => file.closed)
        .map(file => ({ label: file.name, id: file.id }))
      const selected = await quickInput.pick(files, { title: 'Reopen WGSL File', placeHolder: 'Select a closed file' })
      if (selected) project.onReopenFile(selected.id)
    },
    ContextKeyExpr.and(editorIsProject, ContextKeyExpr.has(closedFilesKey)),
  )
  const deleteFile = register(
    'deleteFile',
    'Delete WGSL File…',
    4.5,
    createDeleteFileHandler(project, quickInput),
    canDeleteFile,
  )
  register('toggleVim', 'Vim Keybindings', 5, () => project.onToggleVim(), editorIsWgsl, ContextKeyExpr.has(vimKey))
  const showPreview = register('showPreview', 'Open Preview to the Side', 6, (accessor, resource, commandContext) => {
    const id = getFileId(resourceForAction(accessor.get(IEditorGroupsService), resource, commandContext))
    if (id) return project.onShowPreview(id)
  })
  const revealSource = register(
    'revealSource',
    'Reveal Shader Source',
    6,
    (accessor, resource, commandContext) => {
      const id = getPreviewFileId(resourceForAction(accessor.get(IEditorGroupsService), resource, commandContext))
      if (id) return project.onRevealSource(id)
    },
    editorIsPreview,
  )
  for (const menu of [MenuId.EditorTitleContext, MenuId.CommandPalette]) {
    store.add(MenuRegistry.appendMenuItem(menu, { command: showPreview, when: editorIsWgsl, group: '2_wgsl' }))
    store.add(MenuRegistry.appendMenuItem(menu, { command: revealSource, when: editorIsPreview, group: '2_wgsl' }))
    store.add(MenuRegistry.appendMenuItem(menu, { command: deleteFile, when: canDeleteFile, group: '2_wgsl' }))
  }
  registerLithologyFilter(store, quickInput)
  registerOpenAssistant(store, project.onOpenAssistant)
  registerOpenDataReference(store, project.onOpenDataReference)
  registerFixWithAssistant(store, project.onOpenAssistant)
  store.add(
    MenuRegistry.appendMenuItem(MenuId.EditorContext, {
      command: showPreview,
      when: editorIsWgsl,
      group: 'earthQuery',
      order: 4,
    }),
  )

  return {
    update(vimEnabled: boolean, hasClosedFiles: boolean, hasDeletableFiles: boolean) {
      vim.set(vimEnabled)
      closedFiles.set(hasClosedFiles)
      deletableFiles.set(hasDeletableFiles)
    },
    dispose() {
      store.dispose()
      vim.reset()
      closedFiles.reset()
      deletableFiles.reset()
    },
  }
}
