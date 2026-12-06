import * as monaco from 'monaco-editor'
import type { DisposableStore } from '@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle'
import { CommandsRegistry } from '@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands'
import { assistantChat } from '../assistant/chat/chatStore.ts'
import { type FixRequest, fixRequestMessage } from '../assistant/chat/fixRequest.ts'
import { wgslLanguageId } from './wgslTheme'

const commandId = 'earthWgsl.fixWithAssistant'
const noActions: monaco.languages.CodeActionList = { actions: [], dispose() {} }

/**
 * "Fix with Assistant" (T-08): a quick fix on WGSL errors, from the light bulb or Ctrl+., that opens the chat and asks
 * the assistant to fix the error. Not offered while the chat is busy with another reply.
 */
export function registerFixWithAssistant(store: DisposableStore, openAssistant: () => Promise<void>) {
  store.add(
    CommandsRegistry.registerCommand(commandId, async (_accessor, request: FixRequest) => {
      await openAssistant()
      void assistantChat.send(fixRequestMessage(request))
    }),
  )
  store.add(
    monaco.languages.registerCodeActionProvider(wgslLanguageId, {
      provideCodeActions(model, _range, context) {
        const marker = context.markers.find(item => item.severity === monaco.MarkerSeverity.Error)
        if (!marker || assistantChat.getSnapshot().busy) return noActions
        const request: FixRequest = {
          fileName: decodeURIComponent(model.uri.path.split('/').pop() ?? 'this file'),
          line: marker.startLineNumber,
          message: marker.message,
        }
        const title = 'Fix with Assistant'
        return {
          actions: [
            { title, kind: 'quickfix', diagnostics: [marker], command: { id: commandId, title, arguments: [request] } },
          ],
          dispose() {},
        }
      },
    }),
  )
}
