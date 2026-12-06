import { useEffect, useLayoutEffect, useState } from 'react'
import { setAssistantToolHost } from '../assistant/toolHostStore.ts'
import { ASSISTANT_TOOLS, type FileKind } from '../assistant/tools/contract.ts'
import { dispatchTool, ToolFailure } from '../assistant/tools/dispatch.ts'
import { friendlyApiError } from '../earthIndexApi.ts'
import { WorkspaceToolHost, type PreviewControl } from './assistantToolHost.ts'
import type { EarthWorkspaceResources } from './earthWorkspaceResources.ts'
import { shaderModuleId, type ShaderProject } from './shaderProject.ts'
import type { WorkbenchCommands } from './wgslEditorSession.ts'

const previewOpenTimeoutMs = 30_000

type ProjectFiles = {
  project: ShaderProject
  /** The latest project, including edits not yet published to React. */
  readProject: () => ShaderProject
  changeShader: (fileId: string, source: string, immediate?: boolean) => void
  createFile: (name: string, kind: FileKind, source: string, open?: boolean) => string
  deleteFile: (fileId: string) => boolean
  showFile: (fileId: string) => void
}
type PreviewActions = {
  runPreview: (fileId: string) => void
  visiblePreviews: readonly string[]
  resources: EarthWorkspaceResources
}
type WorkspaceActions = Omit<ProjectFiles, 'project'> & PreviewActions

declare global {
  // Development hook for manual checks and the local MCP bridge (task 5).
  var earthConnectTools:
    | { tools: typeof ASSISTANT_TOOLS; call: (name: string, input: unknown) => Promise<unknown> }
    | undefined
}

function waitForControl(
  previews: ReadonlyMap<string, PreviewControl>,
  listeners: Set<() => void>,
  fileId: string,
  signal: AbortSignal,
) {
  return new Promise<PreviewControl>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new ToolFailure(
              'ENGINE_NOT_READY',
              `The preview of ${fileId} did not open. Ask the user to open it in the editor, then retry.`,
            ),
          ),
        ),
      previewOpenTimeoutMs,
    )
    const abort = () => finish(() => reject(signal.reason))
    const check = () => {
      const control = previews.get(fileId)
      if (control) finish(() => resolve(control))
    }
    function finish(settle: () => void) {
      clearTimeout(timer)
      listeners.delete(check)
      signal.removeEventListener('abort', abort)
      settle()
    }
    listeners.add(check)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else check()
  })
}

/** The host and its registries live outside React state so callbacks always see the latest workspace. */
function createAssistantWorkspace() {
  let latest: WorkspaceActions | undefined
  let workbench: WorkbenchCommands | null = null
  const previews = new Map<string, PreviewControl>()
  const previewListeners = new Set<() => void>()
  const current = () => {
    if (!latest) throw new ToolFailure('ENGINE_NOT_READY', 'The workspace is still starting. Retry shortly.')
    return latest
  }
  const host = new WorkspaceToolHost({
    project: () => current().readProject(),
    writeSource: (fileId, source) => current().changeShader(fileId, source, true),
    createFile: (name, kind, source) => current().createFile(name, kind, source, false),
    deleteFile: fileId => current().deleteFile(fileId),
    openFile(fileId) {
      const { files, activeFileId } = current().readProject()
      const file = files.find(entry => entry.id === fileId)
      if (!file) return
      if (file.closed || activeFileId !== fileId) current().showFile(fileId)
      else if (workbench) void workbench.focusShader(fileId)
    },
    previews: () => previews,
    activePreviewId() {
      const { readProject, visiblePreviews } = current()
      const { files, activeFileId } = readProject()
      const active = shaderModuleId(activeFileId, files)
      return visiblePreviews.find(id => shaderModuleId(id, files) === active) ?? visiblePreviews[0]
    },
    isPreviewVisible: previewId => current().visiblePreviews.includes(previewId),
    async showPreview(fileId, signal) {
      if (workbench) await workbench.showPreview(fileId, { preserveFocus: true })
      // Without the editor layout, the fallback shows the active file's preview.
      else current().showFile(fileId)
      return waitForControl(previews, previewListeners, fileId, signal)
    },
    runPreview: previewId => current().runPreview(previewId),
    async readPoint(point, signal) {
      try {
        return await current().resources.readPoint(point, signal)
      } catch (error) {
        signal.throwIfAborted()
        throw new Error(friendlyApiError(error), { cause: error })
      }
    },
  })
  return {
    host,
    update(actions: WorkspaceActions) {
      latest = actions
    },
    registerPreview(fileId: string, control: PreviewControl | null) {
      if (control) previews.set(fileId, control)
      else previews.delete(fileId)
      for (const listener of [...previewListeners]) listener()
    },
    onWorkbench(commands: WorkbenchCommands | null) {
      workbench = commands
    },
  }
}

/**
 * Build the assistant tool host over this workspace and publish it while mounted. Previews
 * register their controls; the editor layout supplies the command that reveals a preview.
 */
export function useAssistantToolHost({ project, ...files }: ProjectFiles, previews: PreviewActions) {
  const [workspace] = useState(createAssistantWorkspace)
  const actions = { ...files, ...previews }
  useLayoutEffect(() => {
    workspace.update(actions)
  })

  useEffect(() => {
    workspace.host.recordProject(project)
  }, [workspace, project])

  useEffect(() => {
    const { host } = workspace
    setAssistantToolHost(host)
    if (import.meta.env.DEV) {
      globalThis.earthConnectTools = { tools: ASSISTANT_TOOLS, call: (name, input) => dispatchTool(host, name, input) }
    }
    return () => {
      setAssistantToolHost(null)
      if (import.meta.env.DEV) globalThis.earthConnectTools = undefined
    }
  }, [workspace])

  return { registerPreview: workspace.registerPreview, onWorkbench: workspace.onWorkbench }
}
