import type { AssistantToolHost } from './tools/contract.ts'

let current: AssistantToolHost | null = null
const listeners = new Set<() => void>()

/** The workspace's tool host while a shader workspace is mounted; consumers dispatch through it. */
export function getAssistantToolHost() {
  return current
}

export function setAssistantToolHost(host: AssistantToolHost | null) {
  if (current === host) return
  current = host
  for (const listener of [...listeners]) listener()
}

/** useSyncExternalStore-compatible subscription. */
export function subscribeAssistantToolHost(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
