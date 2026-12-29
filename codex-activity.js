import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'

// The writer uses a private Session method. Resolve the host's own module
// instance, never a bundled second copy of dsh-session.
export function hostWriter(session, bases = [process.argv[1], import.meta.url]) {
  const packages = ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']
  for (const base of bases) {
    if (!base) continue
    for (const name of packages) {
      try {
        const api = createRequire(base)(name)
        if (typeof api.Session === 'function' && session instanceof api.Session &&
            typeof api.appendPluginRecord === 'function') return api.appendPluginRecord
      } catch {
        // Older hosts keep Session in dsh-session. The other package may not exist.
      }
    }
  }
}

export function sessionActivity(ctx, sessionId, target) {
  if (!sessionId) return null
  try {
    const session = ctx.get('agents')?.get(sessionId)?.session ?? ctx.get('sessions')?.get(sessionId)
    const append = session && hostWriter(session)
    if (append) return activityRecorder(target, data => append(session, 'plugin:remote-codex/activity', data))
    ctx.logger?.warn?.('remote-codex: ' + (session ? 'DSH session writer unavailable' : 'live session unavailable'))
  } catch (error) {
    console.warn('remote-codex: cannot attach session activity', error.message)
  }
  return null
}

// codex exec --json emits snake_case items instead of app-server notifications.
export function cliActivity(activity, event) {
  const item = event?.item
  if (!activity || !item?.id || !['item.started', 'item.updated', 'item.completed'].includes(event.type)) return
  const complete = event.type === 'item.completed'
  if (item.type === 'command_execution') {
    activity.itemEvent({ ...item, type: 'commandExecution',
      aggregatedOutput: item.aggregated_output, exitCode: item.exit_code }, complete)
  } else if (item.type === 'file_change') {
    activity.itemEvent({ ...item, type: 'fileChange' }, complete)
  } else if (item.type === 'mcp_tool_call' || item.type === 'web_search') {
    activity.itemEvent({ ...item, type: item.type === 'web_search' ? 'webSearch' : 'mcpToolCall' }, complete)
  }
}

function hunks(path, diff) {
  const result = []
  let before, after
  function flush() {
    if (before && (before.length || after.length)) {
      result.push({ path, oldText: before.join('\n'), newText: after.join('\n') })
    }
  }
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      flush()
      before = []
      after = []
    } else if (before && line.startsWith('-')) before.push(line.slice(1))
    else if (before && line.startsWith('+')) after.push(line.slice(1))
    else if (before && line.startsWith(' ')) {
      before.push(line.slice(1))
      after.push(line.slice(1))
    }
  }
  flush()
  return result
}

function fileCard(change) {
  const path = change.path
  const raw = String(change.diff || '')
  const kind = change.kind?.type ?? change.kind
  const diffs = raw.length > 100000 ? [] : kind === 'add'
    ? [{ path, oldText: null, newText: raw }]
    : kind === 'delete' ? [{ path, oldText: raw, newText: '' }] : hunks(path, raw)
  const first = diffs[0]
  if (!first) return { name: 'codex.file', args: { file_path: path }, output: raw.slice(0, 100000) }
  const args = kind === 'add' ? { file_path: path, content: first.newText }
    : { file_path: path, old_string: first.oldText, new_string: first.newText }
  return { name: kind === 'add' ? 'write' : 'edit', args, meta: { path, diffs } }
}

function cards(item, target, output) {
  switch (item.type) {
    case 'commandExecution': {
      const cwd = item.cwd || target.remotePath || ''
      const code = Number.isInteger(item.exitCode) ? item.exitCode : null
      return [{ name: target.isWindows ? 'pwsh' : 'bash',
        args: { command: item.command, description: 'Codex · ' + item.command, workdir: cwd },
        meta: { cwd }, output: (item.aggregatedOutput ?? output).slice(-4000) + '\n[exit code: ' + code + ']' }]
    }
    case 'fileChange': return (item.changes || []).filter(c => c.path).map(fileCard)
    case 'webSearch': return [{ name: 'web_search', args: { query: item.query || '' } }]
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const label = [item.server, item.tool].filter(Boolean).join('/')
      return [{ name: 'codex.tool', args: { description: label }, output: item.error?.message || label }]
    }
    default: return []
  }
}

export function activityRecorder(target, append) {
  const prefix = randomUUID()
  const pending = new Map()
  const done = new Set()
  const changed = new Set()
  let disabled = false
  function write(data) {
    if (disabled) return
    try { append(data) } catch (error) {
      disabled = true
      console.warn('remote-codex: session activity unavailable', error.message)
    }
  }
  function itemEvent(item, complete, output = '') {
    if (!item?.id || disabled) return
    const failed = ['failed', 'declined', 'interrupted', 'cancelled'].includes(item.status) || item.success === false
    for (const card of cards(item, target, output)) {
      const callId = JSON.stringify([prefix, item.id, card.args.file_path])
      if (done.has(callId) || (!complete && pending.has(callId))) continue
      const data = { callId, start: !pending.has(callId), name: card.name, args: card.args }
      if (complete) {
        done.add(callId)
        pending.delete(callId)
        if (!failed && card.meta?.diffs) changed.add(card.args.file_path.replaceAll('\\', '/'))
        data.result = { output: card.output || item.status || '', isError: failed, meta: card.meta || {} }
      } else pending.set(callId, data)
      write(data)
    }
  }
  function finish(diff, status) {
    for (const data of pending.values()) {
      write({ ...data, start: false, result: { output: 'Codex: ' + status + ' (missing tool result)', isError: true } })
    }
    pending.clear()
    // Shell edits may appear only in the final turn patch.
    for (const chunk of (diff || '').split(/^diff --git /m)) {
      if (!chunk.trim()) continue
      const path = chunk.match(/^\+\+\+ b\/(.+)$/m)?.[1] || chunk.match(/^--- a\/(.+)$/m)?.[1]
      if (path && [...changed].some(p => p === path || p.endsWith('/' + path))) continue
      itemEvent({ type: 'fileChange', id: randomUUID(), status: 'completed',
        changes: [{ path: path || 'Codex diff', diff: chunk }] }, true)
    }
  }
  return { itemEvent, finish }
}
