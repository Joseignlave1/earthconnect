import { getAssistantToolHost } from '../toolHostStore.ts'
import { attachChatPersistence } from './chatPersistence.ts'
import { assistantChat, type ChatStore } from './chatStore.ts'
import { createOpenAIResponsesConversation } from './providers/openaiResponses.ts'
import { createToolLoop } from './toolLoop.ts'

const connected = new WeakSet<ChatStore>()

/**
 * Give the chat its model, through the assistant proxy at VITE_ASSISTANT_PROXY_URL (its base URL, such as
 * http://localhost:8787). Without that variable the chat keeps its "not connected" reply.
 */
export function connectAssistantChat(
  proxyUrl: string | undefined = import.meta.env.VITE_ASSISTANT_PROXY_URL,
  store: ChatStore = assistantChat,
) {
  if (!proxyUrl || connected.has(store)) return
  connected.add(store)
  const loop = createToolLoop({
    conversation: createOpenAIResponsesConversation({ url: `${proxyUrl.replace(/\/+$/, '')}/v1/responses` }),
    getHost: getAssistantToolHost,
    onUsage: import.meta.env.DEV ? usage => console.debug('[assistant] tokens', usage) : undefined,
  })
  store.setResponder(loop.respond, loop.reset, loop.compact)
  attachChatPersistence(store, loop)
}
