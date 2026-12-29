import { setTimeout as delay } from 'node:timers/promises'
import { hydrateThread, openCodexAppServerConnection } from './remote-projects.js'
import { attachTurnApprovals } from './codex-approvals.js'

const servers = new Map()
const snapshots = new Map()
const active = new Map()
let generation = 0

export const turnSnapshot = sessionId => snapshots.get(sessionId)
export const turnRequest = sessionId => active.get(sessionId)?.request

export function closeTurnConnections() {
  generation++
  for (const server of servers.values()) {
    server.unloading = true
    server.disconnect()
    void server.ready.then(connection => connection.close(), () => {})
  }
  snapshots.clear()
}

function getServer(target, connect) {
  const key = JSON.stringify([target.serverId, target.host, target.username, target.port, target.privateKeyPath])
  if (servers.has(key)) return servers.get(key)
  const routes = new Map()
  const server = {
    routes,
    disconnect() {
      if (servers.get(key) !== server) return
      servers.delete(key)
      server.closed = true
      for (const route of routes.values()) route.push({ disconnected: true })
    },
  }
  servers.set(key, server)
  server.ready = Promise.resolve().then(() => connect(target, {
    onClose: server.disconnect,
    onNotification(message) {
      const route = routes.get(message.params?.threadId)
      if (!route) return
      if (message.method === 'serverRequest/resolved') route.approvals.notify(message)
      else route.push(message)
    },
    onServerRequest(message) {
      const route = routes.get(message.params?.threadId)
      if (!route || (route.id && message.params.turnId && route.id !== message.params.turnId)) {
        throw new Error('No matching remote turn.')
      }
      return route.approvals.request(message)
    },
  })).catch(error => {
    server.disconnect()
    throw error
  })
  return server
}

function recordActivity(state, item) {
  const label = {
    commandExecution: item.command,
    fileChange: item.changes?.map(change => change.path).join(', '),
    mcpToolCall: item.server + '/' + item.tool,
    dynamicToolCall: item.tool,
    webSearch: item.query,
  }[item.type]
  if (!label) return
  const entry = {
    id: item.id, label: String(label).slice(0, 1000), status: item.status,
    output: item.aggregatedOutput?.slice(-4000) ?? state.items.find(i => i.id === item.id)?.output,
  }
  state.items = [...state.items.filter(i => i.id !== item.id), entry].slice(-25)
}

function timeout(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 && n <= 2147483647 ? n : fallback
}

// Only a failed connection before any mutation permits CLI fallback. Once submitted,
// a lost acknowledgement is ambiguous and must not cause another turn/start.
export async function* runAppTurn({
  target, sessionId, threadId, prompt, images = [], model, effort, permissions = {},
  signal, onThread, onStarted, onComplete, connect = openCodexAppServerConnection,
  idleMs = timeout(process.env.DSH_REMOTE_CODEX_IDLE_MS, 1800000),
  totalMs = timeout(process.env.DSH_REMOTE_CODEX_TOTAL_MS, 0),
}) {
  signal?.throwIfAborted()
  if (!sessionId || process.env.DSH_REMOTE_CODEX_TRANSPORT === 'exec') return false
  if (active.has(sessionId)) throw new Error('Remote session is already busy.')
  const epoch = generation
  const route = {}
  active.set(sessionId, route)
  let server = getServer(target, connect)
  let idle, total, state, wake, stopped
  const queue = []
  const texts = new Map()
  let usage
  route.push = event => {
    queue.push(event)
    wake?.()
  }
  const stop = error => {
    stopped ||= error
    wake?.()
  }
  const abort = () => stop(signal.reason || new Error('Cancelled'))
  const resetIdle = () => {
    clearTimeout(idle)
    if (idleMs) idle = setTimeout(() => stop(new Error('Remote Codex idle timeout.')), idleMs)
  }
  const bind = request => {
    if (server.closed) throw new Error('Remote Codex connection closed.')
    if (server.routes.has(threadId)) throw new Error('Remote thread is already busy.')
    route.request = request
    route.approvals = attachTurnApprovals(sessionId, threadId, request)
    server.routes.set(threadId, route)
  }
  const unbind = () => {
    if (server.routes.get(threadId) === route) {
      server.routes.delete(threadId)
      if (!server.closed) void route.request('thread/unsubscribe', { threadId }).catch(() => {})
    }
    route.approvals?.close()
    route.approvals = null
    route.request = null
  }
  try {
    let connection
    try {
      connection = await server.ready
    } catch {
      signal?.throwIfAborted()
      return false
    }
    signal?.throwIfAborted()
    if (server.closed) throw new Error('Remote Codex connection closed.')
    if (threadId && server.routes.has(threadId)) throw new Error('Remote thread is already busy.')
    const config = {
      cwd: target.remotePath || undefined, model: model || undefined,
      sandbox: permissions.sandbox, approvalPolicy: permissions.approval,
    }
    let thread
    try {
      const result = await connection.request(threadId ? 'thread/resume' : 'thread/start',
        threadId ? { ...config, threadId } : config)
      thread = result.thread
    } catch (error) {
      if (error.rpcCode === -32601) return false
      throw error
    }
    if (!thread?.id || (threadId && thread.id !== threadId)) throw new Error('Unexpected remote thread.')
    if (thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') {
      if (!server.routes.has(thread.id)) void connection.request('thread/unsubscribe', { threadId: thread.id }).catch(() => {})
      throw new Error('Remote thread is already busy.')
    }
    threadId = thread.id
    bind(connection.request)
    await onThread(threadId)
    signal?.throwIfAborted()
    if (server.closed) throw new Error('Remote Codex connection closed before turn submission.')
    state = { threadId, status: 'running', items: [], diff: '' }
    snapshots.set(sessionId, state)
    signal?.addEventListener('abort', abort)
    if (totalMs) total = setTimeout(() => stop(new Error('Remote Codex total timeout.')), totalMs)
    const input = [{ type: 'text', text: prompt }, ...images.map(path => ({ type: 'localImage', path }))]
    const { turn } = await connection.request('turn/start', { threadId, input, effort: effort || undefined })
    if (!turn?.id) throw new Error('Missing remote turn id.')
    state.turnId = route.id = turn.id
    onStarted?.(threadId, route.id)
    if (turn.status && turn.status !== 'inProgress') {
      for (const item of turn.items || []) route.push({ method: 'item/completed', params: { turnId: turn.id, item } })
      route.push({ method: 'turn/completed', params: { turn } })
    }
    resetIdle()
    while (true) {
      if (stopped) {
        await route.request('turn/interrupt', { threadId, turnId: route.id })
        throw stopped
      }
      if (!queue.length) await new Promise(resolve => { wake = resolve })
      wake = null
      if (stopped) continue
      const event = queue.shift()
      if (event.disconnected) {
        if (server.unloading) throw new Error('Remote Codex plugin stopped.')
        unbind()
        let next
        for (const wait of [0, 1000, 3000]) {
          if (wait) await delay(wait)
          if (epoch !== generation) throw new Error('Remote Codex plugin stopped.')
          server = getServer(target, connect)
          try {
            next = await server.ready
            break
          } catch (error) {
            if (wait === 3000) throw error
          }
        }
        bind(next.request)
        // Resume the subscription, never replay the prompt. Reconcile missed items
        // against the snapshot before consuming post-resume notifications.
        const result = await next.request('thread/resume', { threadId })
        const resumed = await hydrateThread(next.request, threadId, result)
        const current = resumed.turns?.find(t => t.id === route.id)
        if (!current) throw new Error('Remote turn unavailable after reconnect. Refresh sessions.')
        const replay = (current.items || []).map(item => ({ method: 'item/completed', params: { turnId: route.id, item } }))
        if (current.status !== 'inProgress') replay.push({ method: 'turn/completed', params: { turn: current } })
        queue.unshift(...replay)
        continue
      }
      const { method, params: p } = event
      if ((p.turnId || p.turn?.id) !== route.id || (p.turn?.id && p.turn.id !== route.id)) continue
      resetIdle()
      if (method === 'turn/diff/updated') {
        const diff = String(p.diff || '')
        state.diff = diff.length > 100000 ? diff.slice(0, 100000) + '\n…' : diff
      }
      if (method === 'thread/tokenUsage/updated') {
        const last = p.tokenUsage?.last
        if (last) usage = { input_tokens: last.inputTokens, output_tokens: last.outputTokens, cached_input_tokens: last.cachedInputTokens }
      }
      if (method === 'item/started' || method === 'item/completed') recordActivity(state, p.item)
      if (method === 'item/commandExecution/outputDelta') {
        const item = state.items.find(i => i.id === p.itemId)
        if (item) item.output = ((item.output || '') + p.delta).slice(-4000)
      }
      if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
        const text = (texts.get(p.itemId) || '') + p.delta
        texts.set(p.itemId, text)
        yield { type: 'item.updated', item: { id: p.itemId, type: method.includes('reasoning') ? 'reasoning' : 'agent_message', text } }
      }
      if (method === 'item/completed' && ['agentMessage', 'reasoning'].includes(p.item.type)) {
        const { id, type, summary } = p.item
        const text = type === 'reasoning' ? summary?.join('\n') : p.item.text
        if (text && !texts.get(id)?.startsWith(text)) {
          texts.set(id, text)
          yield { type: 'item.completed', item: { id, type: type === 'reasoning' ? type : 'agent_message', text } }
        }
      }
      if (method === 'turn/completed') {
        state.status = p.turn.status
        if (state.status === 'completed') {
          await onComplete(threadId, route.id)
          yield { type: 'turn.completed', usage }
        } else if (state.status === 'interrupted') {
          yield { type: 'turn.interrupted' }
        } else throw new Error(p.turn.error?.message || 'Remote Codex turn failed.')
        return true
      }
    }
  } catch (error) {
    if (state) state.status = signal?.aborted ? 'interrupted' : 'failed'
    throw error
  } finally {
    clearTimeout(idle)
    clearTimeout(total)
    signal?.removeEventListener('abort', abort)
    unbind()
    active.delete(sessionId)
    if (state) {
      const timer = setTimeout(() => {
        if (snapshots.get(sessionId) === state) snapshots.delete(sessionId)
      }, 600000)
      timer.unref?.()
    }
  }
}
