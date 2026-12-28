// @local/dsh-remote-codex/codex-threads
// DSH SessionId -> remote Codex thread id. This is derived cache data: losing
// it only starts a new remote thread; DSH's own Session log remains the source
// of truth for the conversation shown in the UI.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

let sharedStore

/**
 * The plugin uses one in-memory mapping store for both the Codex bridge and
 * session import. A mapping created by an import must be visible to the bridge
 * without restarting the host, so callers share this store.
 */
export function sharedThreadStore() {
  if (!sharedStore) sharedStore = createThreadStore()
  return sharedStore
}

export function createThreadStore() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const file = join(home, 'remote-codex', 'threads.json')
  let map = {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed
  } catch {
    // No mapping yet.
  }
  const persist = () => {
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(map, null, 2), 'utf8')
    } catch {
      // A write failure leaves the in-memory mapping usable.
    }
  }
  return {
    get(sessionId) {
      return typeof sessionId === 'string' && typeof map[sessionId] === 'string' ? map[sessionId] : undefined
    },
    set(sessionId, threadId) {
      if (typeof sessionId !== 'string' || !sessionId || typeof threadId !== 'string' || !threadId) return
      if (map[sessionId] === threadId) return
      map[sessionId] = threadId
      persist()
    },
    delete(sessionId) {
      if (typeof sessionId !== 'string' || !(sessionId in map)) return
      delete map[sessionId]
      persist()
    },
    /** All DSH session → Codex thread mappings. */
    all() {
      return Object.entries(map).filter(([, threadId]) => typeof threadId === 'string' && threadId.length > 0)
    },
    /** First DSH session already backed by a remote Codex thread. */
    findByThread(threadId) {
      if (typeof threadId !== 'string' || !threadId) return undefined
      for (const [sessionId, mapped] of Object.entries(map)) {
        if (mapped === threadId) return sessionId
      }
      return undefined
    },
  }
}
