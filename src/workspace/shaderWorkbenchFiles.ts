import { RegisteredMemoryFile } from '@codingame/monaco-vscode-files-service-override'
import { editor, Uri } from 'monaco-editor'
import type { ShaderFile } from './shaderProject'
import { shaderFileProvider } from './shaderWorkbenchSetup.ts'
import { wgslLanguageId } from './wgslTheme'

export type FileEntry = {
  id: string
  name: string
  resource: Uri
  registration: { dispose: () => void }
  reference: Awaited<ReturnType<typeof editor.createModelReference>>
  model: editor.ITextModel
}

export const filesById = new Map<string, FileEntry>()
export const filesByResource = new Map<string, FileEntry>()

export function getFileId(resource: Uri | undefined) {
  return resource && filesByResource.get(resource.toString())?.id
}

export async function addFile(file: ShaderFile) {
  const resource = Uri.file(`/shader-project/${encodeURIComponent(file.id)}/${file.name}`)
  const registration = shaderFileProvider.registerFile(new RegisteredMemoryFile(resource, file.source))
  try {
    const reference = await editor.createModelReference(resource)
    if (!reference.object.isResolved()) {
      reference.dispose()
      throw new Error(`Could not resolve ${file.name}`)
    }
    const model = reference.object.textEditorModel
    editor.setModelLanguage(model, wgslLanguageId)
    const entry = { id: file.id, name: file.name, resource, registration, reference, model }
    filesById.set(file.id, entry)
    filesByResource.set(resource.toString(), entry)
    return entry
  } catch (error) {
    registration.dispose()
    throw error
  }
}
