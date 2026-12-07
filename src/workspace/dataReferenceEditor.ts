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
import { isolateChatKeys } from './assistantChatEditor'
import { movePreviewHost } from './shaderPreviewEditor'

const referenceId = 'earth-connect.dataReference'
export const dataReferenceScheme = 'earth-connect-reference'

/** The single data reference tab. Its React content lives in a host element that the workbench moves between panes. */
export class DataReferenceInput extends EditorInput {
  override readonly resource = URI.from({ scheme: dataReferenceScheme, path: '/reference' })

  get typeId() {
    return referenceId
  }
  get editorId() {
    return referenceId
  }
  get capabilities() {
    return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton | EditorInputCapabilities.ForceReveal
  }

  getName() {
    return 'Data Reference'
  }

  override matches(other: EditorInput | IUntypedEditorInput) {
    return super.matches(other) || other instanceof DataReferenceInput
  }
}

export class DataReferencePane extends EditorPane {
  private surface?: HTMLElement

  constructor(group: IEditorGroup, telemetry: ITelemetryService, theme: IThemeService, storage: IStorageService) {
    super(referenceId, group, telemetry, theme, storage)
  }

  protected createEditor(parent: HTMLElement) {
    this.surface = parent.ownerDocument.createElement('div')
    this.surface.className = 'data-reference-pane'
    this.surface.tabIndex = -1
    parent.append(this.surface)
  }

  showHost(host: HTMLElement) {
    if (this.surface && host.parentElement !== this.surface) movePreviewHost(host, this.surface)
  }

  override focus() {
    const selected = this.surface?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    ;(selected ?? this.surface)?.focus()
  }
  layout() {}
}

ITelemetryService(DataReferencePane, undefined, 1)
IThemeService(DataReferencePane, undefined, 2)
IStorageService(DataReferencePane, undefined, 3)

export function findDataReference(group: IEditorGroup) {
  return group.editors.find(input => input instanceof DataReferenceInput)
}

export function openDataReference(group: IEditorGroup, inactive = false) {
  return group.openEditor(findDataReference(group) ?? new DataReferenceInput(), {
    pinned: true,
    inactive,
    preserveFocus: true,
    index: inactive ? group.count : undefined,
  })
}

/** Owns the data reference tab's content host: shown in the tab's pane when active, parked otherwise, removed on close. */
export class DataReferenceHost {
  private host: HTMLElement | undefined
  /** The group that last held the data reference tab, to reopen it in the same place. */
  groupId: number | undefined

  constructor(
    private readonly parking: HTMLElement,
    private readonly onHost?: (host: HTMLElement | undefined) => void,
  ) {}

  update(groups: readonly IEditorGroup[]) {
    let open: { group: IEditorGroup; input: DataReferenceInput } | undefined
    for (const group of groups) {
      const input = findDataReference(group)
      if (!(input instanceof DataReferenceInput)) continue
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
      host.className = 'data-reference-host'
      host.addEventListener('keydown', isolateChatKeys)
      movePreviewHost(host, this.parking)
      this.host = host
      this.onHost?.(host)
    }
    const pane = open.group.activeEditorPane
    if (pane instanceof DataReferencePane && pane.input === open.input) pane.showHost(host)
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

export function registerDataReferencePane() {
  Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
    EditorPaneDescriptor.create(DataReferencePane, referenceId, 'Data Reference'),
    [new SyncDescriptor(DataReferenceInput)],
  )
}
