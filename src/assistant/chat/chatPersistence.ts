import type { DBSchema } from 'idb'
import { createCachedWorkspaceDatabase } from '../../workspace/openWorkspaceDatabase.ts'
import { sanitizeMessagesForStorage, type ChatMessage, type ChatStore, type ContextUsage } from './chatStore.ts'

export type LoopSnapshot = {
  modelState?: unknown
  ownFiles?: readonly string[]
  compactedCount?: number
}

export type PersistedChat = {
  version: 1
  messages: readonly ChatMessage[]
  context?: ContextUsage
  modelState?: unknown
  ownFiles?: readonly string[]
  compactedCount?: number
}

export type ChatStorage = {
  load(): Promise<unknown>
  save(data: PersistedChat): Promise<void>
  clear(): Promise<void>
}

export type PersistableLoop = {
  snapshot(): LoopSnapshot
  restore(saved: LoopSnapshot): void
}

const dbName = 'earth-connect-assistant-chat'
const storeName = 'chat'
const recordKey = 'current'
const streamSaveDelayMs = 300

interface ChatDatabase extends DBSchema {
  chat: { key: string; value: PersistedChat }
}

const openChatDatabase = createCachedWorkspaceDatabase<ChatDatabase>(dbName, db => {
  if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName)
})

function createIndexedDbChatStorage(): ChatStorage {
  return {
    async load() {
      const db = await openChatDatabase()
      return db ? db.get(storeName, recordKey) : undefined
    },
    async save(data) {
      const db = await openChatDatabase()
      if (!db) return
      await db.put(storeName, data, recordKey)
    },
    async clear() {
      const db = await openChatDatabase()
      if (!db) return
      await db.delete(storeName, recordKey)
    },
  }
}

export const defaultChatStorage = createIndexedDbChatStorage()

function isValidPart(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (record.kind === 'text') return typeof record.text === 'string'
  return (
    record.kind === 'tool' &&
    typeof record.callId === 'string' &&
    typeof record.name === 'string' &&
    typeof record.status === 'string'
  )
}

function isValidMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string') return false
  if (record.role === 'user') return typeof record.text === 'string'
  return (
    record.role === 'assistant' &&
    Array.isArray(record.parts) &&
    record.parts.every(isValidPart) &&
    typeof record.status === 'string'
  )
}

function parseContext(value: unknown): ContextUsage | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.usedTokens !== 'number' || typeof record.limitTokens !== 'number') return undefined
  return {
    usedTokens: record.usedTokens,
    limitTokens: record.limitTokens,
    ...(typeof record.cachedTokens === 'number' ? { cachedTokens: record.cachedTokens } : {}),
    ...(typeof record.compactedCount === 'number' ? { compactedCount: record.compactedCount } : {}),
  }
}

function parsePersistedChat(raw: unknown): PersistedChat | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.messages)) return undefined
  if (!record.messages.length || !record.messages.every(isValidMessage)) return undefined
  return {
    version: 1,
    messages: record.messages,
    context: parseContext(record.context),
    modelState: record.modelState,
    ownFiles: Array.isArray(record.ownFiles) ? record.ownFiles.filter(id => typeof id === 'string') : undefined,
    compactedCount: typeof record.compactedCount === 'number' ? record.compactedCount : undefined,
  }
}

function buildSnapshot(store: ChatStore, loop: PersistableLoop): PersistedChat | null {
  const { messages, context } = store.getSnapshot()
  if (!messages.length) return null
  const loopState = loop.snapshot()
  return {
    version: 1,
    messages: sanitizeMessagesForStorage(messages),
    ...(context ? { context } : {}),
    ...(loopState.modelState !== undefined ? { modelState: loopState.modelState } : {}),
    ...(loopState.ownFiles?.length ? { ownFiles: loopState.ownFiles } : {}),
    ...(loopState.compactedCount ? { compactedCount: loopState.compactedCount } : {}),
  }
}

/**
 * Hydrate the assistant chat from IndexedDB on startup and keep it saved across turns, compactions,
 * and reloads. Clearing the chat deletes the stored record.
 */
export function attachChatPersistence(
  store: ChatStore,
  loop: PersistableLoop,
  storage: ChatStorage = defaultChatStorage,
) {
  let hydrated = false
  let restoring = false
  let disposed = false
  let dirtyBeforeHydrate = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let writeQueue = Promise.resolve()
  let lastMessages = store.getSnapshot().messages
  let lastContext = store.getSnapshot().context

  function flush(): Promise<void> {
    clearTimeout(timer)
    timer = undefined
    const snapshot = buildSnapshot(store, loop)
    // Keep the internal write chain alive after a failure, while letting callers see the rejection.
    const write = writeQueue.then(() => (snapshot ? storage.save(snapshot) : storage.clear()))
    writeQueue = write.catch(() => {})
    return write
  }

  function schedule() {
    if (restoring || disposed) return
    const { messages, context, busy } = store.getSnapshot()
    if (messages === lastMessages && context === lastContext) return
    lastMessages = messages
    lastContext = context
    if (!hydrated) {
      dirtyBeforeHydrate = true
      return
    }
    if (!busy) {
      void flush()
      return
    }
    if (timer === undefined) timer = setTimeout(() => void flush(), streamSaveDelayMs)
  }

  const unsubscribe = store.subscribe(schedule)
  const onPageExit = () => {
    if (hydrated && !disposed) void flush()
  }
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageExit)

  const ready = storage.load().then(raw => {
    if (disposed) return
    hydrated = true
    if (dirtyBeforeHydrate) {
      return flush()
    }
    const saved = parsePersistedChat(raw)
    if (!saved) return
    restoring = true
    try {
      if (store.hydrate({ messages: saved.messages, context: saved.context })) {
        const current = store.getSnapshot()
        lastMessages = current.messages
        lastContext = current.context
        loop.restore({
          modelState: saved.modelState,
          ownFiles: saved.ownFiles,
          compactedCount: saved.compactedCount,
        })
      }
    } finally {
      restoring = false
    }
  })

  return {
    ready,
    flush,
    dispose() {
      disposed = true
      clearTimeout(timer)
      unsubscribe()
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageExit)
    },
  }
}
