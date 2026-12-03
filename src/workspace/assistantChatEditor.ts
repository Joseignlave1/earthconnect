import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'
import { SyncDescriptor } from '@codingame/monaco-vscode-api/vscode/vs/platform/instantiation/common/descriptors'
import { Registry } from '@codingame/monaco-vscode-api/vscode/vs/platform/registry/common/platform'
import { IStorageService } from '@codingame/monaco-vscode-api/vscode/vs/platform/storage/common/storage.service'
import { ITelemetryService } from '@codingame/monaco-vscode-api/vscode/vs/platform/telemetry/common/telemetry.service'
import { IThemeService } from '@codingame/monaco-vscode-api/vscode/vs/platform/theme/common/themeService.service'
import {
  EditorPaneDescriptor,
  type IEditorPaneRegistry,
} from '@codingame/monaco-vscode-api/vscode/vs/workbench/browser/editor'
import { EditorPane } from '@codingame/monaco-vscode-api/vscode/vs/workbench/browser/parts/editor/editorPane'
import {
  EditorExtensions,
  EditorInputCapabilities,
  type IUntypedEditorInput,
} from '@codingame/monaco-vscode-api/vscode/vs/workbench/common/editor'
import { EditorInput } from '@codingame/monaco-vscode-api/vscode/vs/workbench/common/editor/editorInput'
import type { IEditorGroup } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/editor/common/editorGroupsService'
import { movePreviewHost } from './shaderPreviewEditor'

const assistantId = 'earth-connect.assistantChat'
export const assistantChatScheme = 'earth-connect-assistant'

/** The single assistant chat tab. Its React content lives in a host element that the workbench moves between panes. */
export class AssistantChatInput extends EditorInput {
  override readonly resource = URI.from({ scheme: assistantChatScheme, path: '/chat' })

  get typeId() {
    return assistantId
  }
  get editorId() {
    return assistantId
  }
  get capabilities() {
    return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton | EditorInputCapabilities.ForceReveal
  }

  getName() {
    return 'Assistant'
  }

  override matches(other: EditorInput | IUntypedEditorInput) {
    return super.matches(other) || other instanceof AssistantChatInput
  }
}

export class AssistantChatPane extends EditorPane {
  private surface!: HTMLElement

  constructor(group: IEditorGroup, telemetry: ITelemetryService, theme: IThemeService, storage: IStorageService) {
    super(assistantId, group, telemetry, theme, storage)
  }

  protected createEditor(parent: HTMLElement) {
    this.surface = parent.ownerDocument.createElement('div')
    this.surface.className = 'assistant-chat-pane'
    this.surface.tabIndex = -1
    parent.append(this.surface)
  }

  showHost(host: HTMLElement) {
    if (host.parentElement !== this.surface) movePreviewHost(host, this.surface)
  }

  override focus() {
    const composer = this.surface.querySelector<HTMLElement>('[data-assistant-composer]')
    ;(composer ?? this.surface).focus()
  }
  layout() {}
}

ITelemetryService(AssistantChatPane, undefined, 1)
IThemeService(AssistantChatPane, undefined, 2)
IStorageService(AssistantChatPane, undefined, 3)

export function findAssistant(group: IEditorGroup) {
  return group.editors.find(input => input instanceof AssistantChatInput)
}

export function openAssistant(group: IEditorGroup, inactive = false) {
  return group.openEditor(findAssistant(group) ?? new AssistantChatInput(), {
    pinned: true,
    inactive,
    preserveFocus: true,
    index: inactive ? group.count : undefined,
  })
}

/** Owns the chat tab's content host: shown in the tab's pane when active, parked otherwise, removed on close. */
export class AssistantChatHost {
  private host: HTMLElement | undefined
  /** The group that last held the chat tab, to reopen it in the same place. */
  groupId: number | undefined

  constructor(
    private readonly parking: HTMLElement,
    private readonly onHost?: (host: HTMLElement | undefined) => void,
  ) {}

  update(groups: readonly IEditorGroup[]) {
    let open: { group: IEditorGroup; input: AssistantChatInput } | undefined
    for (const group of groups) {
      const input = findAssistant(group)
      if (!(input instanceof AssistantChatInput)) continue
      // Native whole-group copies can clone the singleton tab; keep the tab in the group it was in.
      if (open) {
        const isCopy = group.id !== this.groupId
        const duplicate = isCopy ? { group, input } : open
        void duplicate.group.closeEditor(duplicate.input, { preserveFocus: true })
        if (isCopy) continue
      }
      open = { group, input }
    }
    if (!open) {
      if (this.remove()) this.onHost?.(undefined)
      return
    }
    this.groupId = open.group.id
    let host = this.host
    if (!host) {
      host = this.parking.ownerDocument.createElement('div')
      host.className = 'assistant-chat-host'
      host.addEventListener('keydown', isolateChatKeys)
      movePreviewHost(host, this.parking)
      this.host = host
      this.onHost?.(host)
    }
    const pane = open.group.activeEditorPane
    if (pane instanceof AssistantChatPane && pane.input === open.input) pane.showHost(host)
    else movePreviewHost(host, this.parking)
  }

  dispose() {
    if (this.remove()) this.onHost?.(undefined)
  }

  private remove() {
    const host = this.host
    if (!host) return false
    host.removeEventListener('keydown', isolateChatKeys)
    host.remove()
    this.host = undefined
    return true
  }
}

export function registerAssistantChatPane() {
  Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
    EditorPaneDescriptor.create(AssistantChatPane, assistantId, 'Assistant'),
    [new SyncDescriptor(AssistantChatInput)],
  )
}

/**
 * Keep workbench keybindings (Enter, arrows, Backspace, Tab, editing shortcuts) from acting while
 * the user types in the chat. Function keys and other modifier shortcuts (F1, Ctrl+P, Ctrl+W)
 * still reach the workbench. Listen on the chat's host element: React's own portal listener on the
 * same element still runs, but the event no longer reaches the workbench above it.
 */
export function isolateChatKeys(event: KeyboardEvent) {
  if (/^F\d{1,2}$/.test(event.key)) return
  const shortcut = event.ctrlKey || event.metaKey || event.altKey
  if (shortcut && !isTextEditingShortcut(event)) return
  event.stopPropagation()
}

function isTextEditingShortcut(event: KeyboardEvent) {
  if (event.altKey && !event.ctrlKey && !event.metaKey) return true
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
  return (
    ['a', 'c', 'v', 'x', 'z', 'y', 'Enter', 'Backspace', 'Delete', 'Home', 'End'].includes(key) ||
    key.startsWith('Arrow')
  )
}
