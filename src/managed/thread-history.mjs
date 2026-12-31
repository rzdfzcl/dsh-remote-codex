// Shared by the DSH host, Hosted daemon and standalone Managed worker.
// Keep this file portable: the worker is copied without the rest of the plugin.
import { win32 } from 'node:path'

function directoryKey(path) {
  if (typeof path !== 'string' || !path || path.includes('\0')) return null
  // Codex on Windows can return extended-length drive paths and UNC paths.
  if (/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path)) {
    const plain = path.replaceAll('/', '\\')
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
      .replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')
    if (plain.split('\\').includes('..')) return null
    return win32.normalize(plain).replace(/\\+$/, '').toLowerCase()
  }
  if (!path.startsWith('/') || path.split('/').includes('..')) return null
  return path.replace(/\/+$/, '') || '/'
}

export function checkThread(thread, threadId, cwd) {
  if (!threadId || thread?.id !== threadId) throw new Error('Unexpected remote thread.')
  const expected = directoryKey(cwd)
  if (!expected || expected !== directoryKey(thread.cwd)) {
    throw new Error('Remote thread workspace mismatch: directory changed or missing.')
  }
  return thread
}

// Some start/resume responses omit cwd. Only a read of the same thread may
// supply the missing evidence. Never replace a conflicting path with a retry.
export async function verifyOpenedThread(request, thread, threadId, cwd) {
  if (!threadId || thread?.id !== threadId) throw new Error('Unexpected remote thread.')
  if (!thread.cwd) {
    const result = await request('thread/read', { threadId, includeTurns: true })
    const read = checkThread(result?.thread, threadId, cwd)
    if (thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') {
      return { ...thread, cwd: read.cwd }
    }
    return read
  }
  return checkThread(thread, threadId, cwd)
}

// A partial page or a cursor loop cannot prove that a receipt is unique.
// Retain just the matching turn and the seen cursors instead of all history.
export async function findTaskTurn(request, thread, { turnId, marker }) {
  if (!thread?.id || (!turnId && !marker)) throw new Error('Missing turn identity')
  let match
  let turns = thread.turns
  const paged = turns == null || (Array.isArray(turns) && !turns.length)
  const seen = new Set()
  let cursor
  do {
    if (paged) {
      const page = await request('thread/turns/list', {
        threadId: thread.id, sortDirection: 'asc', itemsView: 'full', limit: 100, cursor,
      })
      if (!Array.isArray(page?.data) || (page.threadId != null && page.threadId !== thread.id)) {
        throw new Error('Invalid thread history page')
      }
      turns = page.data
      cursor = page.nextCursor
      if (cursor != null) {
        if (typeof cursor !== 'string' || !cursor.trim() || seen.has(cursor)) throw new Error('Invalid thread history cursor')
        seen.add(cursor)
      }
    }
    if (!Array.isArray(turns)) throw new Error('Invalid thread history')
    for (const turn of turns) {
      if (typeof turn?.id !== 'string' || !turn.id.trim() || (turn.threadId != null && turn.threadId !== thread.id)) {
        throw new Error('Invalid remote turn')
      }
      let count = Number(turn.id === turnId)
      if (!turnId) {
        if (!Array.isArray(turn.items)) throw new Error('Missing remote turn items')
        count = turn.items.filter(item => item.type === 'userMessage' && item.clientId === marker).length
      }
      if (count > 1 || (count && match)) return { issue: 'duplicate' }
      if (count) match = turn
    }
  } while (cursor != null)
  return match ? { turn: match } : { issue: 'none' }
}
