// @local/dsh-remote-codex/codex-threads
// DSH SessionId -> remote Codex thread id. This is derived cache data: losing
// it only starts a new remote thread; DSH's own Session log remains the source
// of truth for the conversation shown in the UI.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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
  }
}
