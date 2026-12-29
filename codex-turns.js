import { setTimeout as delay } from 'node:timers/promises'
import { hydrateThread, openCodexAppServerConnection } from './remote-projects.js'
import { attachTurnApprovals } from './codex-approvals.js'

const servers = new Map()
const snapshots = new Map()
const active = new Map()
let generation = 0

export const turnSnapshot = sessionId => snapshots.get(sessionId)
export const turnRequest = sessionId => active.get(sessionId)?.request
export const pendingInterrupt = sessionId => active.get(sessionId)?.interrupt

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

function timeout(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 && n <= 2147483647 ? n : fallback
}

// Only a failed connection before any mutation permits CLI fallback. Once submitted,
// a lost acknowledgement is ambiguous and must not cause another turn/start.
export async function* runAppTurn({
  target, sessionId, threadId, prompt, images = [], model, effort, permissions = {},
  signal, activity, ctx, onThread, onStarted, onComplete, connect = openCodexAppServerConnection,
  idleMs = timeout(process.env.DSH_REMOTE_CODEX_IDLE_MS, 1800000),
  totalMs = timeout(process.env.DSH_REMOTE_CODEX_TOTAL_MS, 0),
}) {
  signal?.throwIfAborted()
  if (!sessionId || process.env.DSH_REMOTE_CODEX_TRANSPORT === 'exec') return false
  const pending = pendingInterrupt(sessionId)
  if (pending) await pending
  signal?.throwIfAborted()
  if (active.has(sessionId)) throw new Error('Remote session is already busy.')
  const epoch = generation
  const route = {}
  active.set(sessionId, route)
  let server = getServer(target, connect)
  let detachInbox, inbox
  let idle, total, state, wake, stopped
  const queue = []
  const texts = new Map()
  const outputs = new Map()
  let turnDiff = ''
  let usage, confirmStop, released = false
  route.push = event => {
    if (event.method === 'turn/completed' && event.params.turn?.id === route.id) confirmStop?.()
    queue.push(event)
    wake?.()
  }
  const stop = (error, status = signal?.aborted ? 'interrupted' : 'failed') => {
    stopped ||= error
    if (route.id && route.request && !route.interrupt && state.status === 'running') {
      // A consumer may stop pulling while suspended at yield. Cancel independently
      // of the iterator and release the session even if it is never resumed.
      let timer
      const confirmed = new Promise(resolve => {
        confirmStop = resolve
        timer = setTimeout(resolve, 3000)
      })
      route.interrupt = confirmed.then(() => {
        clearTimeout(timer)
        state.status = status
        release()
      })
      Promise.resolve(route.request('turn/interrupt', { threadId, turnId: route.id })).then(confirmStop, confirmStop)
    }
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
  const release = () => {
    if (released) return
    released = true
    detachInbox?.()
    clearTimeout(idle)
    clearTimeout(total)
    signal?.removeEventListener('abort', abort)
    unbind()
    active.delete(sessionId)
    if (state) {
      activity?.finish(turnDiff, state.status)
      outputs.clear()
      turnDiff = ''
      const timer = setTimeout(() => {
        if (snapshots.get(sessionId) === state) snapshots.delete(sessionId)
      }, 600000)
      timer.unref?.()
    }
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
    try {
      // Interrupt acknowledgement can precede the thread becoming idle.
      const previous = snapshots.get(sessionId)
      if (previous?.status === 'interrupted' && previous.threadId === thread.id) {
        for (const wait of [100, 200, 400, 800]) {
          const last = thread.turns?.at(-1)
          if (last?.id !== previous.turnId || (last.status !== 'inProgress' && thread.status?.type !== 'active')) break
          await delay(wait, undefined, { signal })
          const result = await connection.request('thread/read', { threadId: thread.id, includeTurns: true })
          if (result.thread?.id !== thread.id) throw new Error('Unexpected remote thread.')
          thread = result.thread
        }
      }
      if (thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') {
        throw new Error('Remote thread is already busy.')
      }
    } catch (error) {
      if (!server.routes.has(thread.id)) void connection.request('thread/unsubscribe', { threadId: thread.id }).catch(() => {})
      throw error
    }
    threadId = thread.id
    bind(connection.request)
    await onThread(threadId)
    signal?.throwIfAborted()
    if (server.closed) throw new Error('Remote Codex connection closed before turn submission.')
    state = { threadId, status: 'running' }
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
    // DSH normally claims steering input between model calls. A remote
    // turn spans one call, so wake the same serialized notification loop.
    const agent = ctx?.get?.('agents')?.get(sessionId)
    if (agent?.inbox && agent.session && ctx.on) {
      inbox = agent.inbox
      const checkInbox = () => route.push({ checkInbox: true })
      detachInbox = ctx.on('session/event', (session, event) => {
        if (session === agent.session && event.type === 'agent/inbox/spliced' &&
            event.data.target === 'next-step' && event.data.inserted.length) checkInbox()
      })
      checkInbox() // Includes input received while awaiting turn/start.
    }
    resetIdle()
    while (true) {
      if (stopped) {
        stop(stopped)
        await route.interrupt
        throw stopped
      }
      if (!queue.length) await new Promise(resolve => { wake = resolve })
      wake = null
      if (stopped) continue
      const event = queue.shift()
      if (event.checkInbox) {
        const message = inbox?.nextStep[0]
        if (!message || message.source?.kind !== 'user' ||
            !message.content?.every(part => part.type === 'text')) continue
        const text = message.content.map(part => part.text).join('\n')
        if (!text.trim()) continue
        try {
          await route.request('turn/steer', {
            threadId, expectedTurnId: route.id, input: [{ type: 'text', text }],
          })
        } catch (error) {
          // Leave rejected input for the normal DSH step boundary.
          detachInbox?.()
          detachInbox = undefined
          inbox = null
          ctx.logger?.warn?.('remote-codex: steering failed: ' + error.message)
          continue
        }
        // Match DSH's claim splice. inbox.remove would mark it canceled.
        if (inbox.nextStep[0]?.id === message.id) {
          agent.session.append('agent/inbox/spliced', {
            target: 'next-step', start: 0, removedCount: 1, inserted: [],
          })
          agent.session.append('user/message', message, { surfaceOp: 'append' })
          resetIdle()
          if (inbox.nextStep.length) route.push({ checkInbox: true })
        }
        continue
      }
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
      if (activity && method === 'turn/diff/updated') {
        const diff = String(p.diff || '')
        turnDiff = diff.length > 100000 ? diff.slice(0, 100000) + '\n…' : diff
      }
      if (method === 'thread/tokenUsage/updated') {
        const last = p.tokenUsage?.last
        if (last) usage = { input_tokens: last.inputTokens, output_tokens: last.outputTokens, cached_input_tokens: last.cachedInputTokens }
      }
      if (method === 'item/started' || method === 'item/completed') {
        activity?.itemEvent(p.item, method === 'item/completed' && p.item.status !== 'inProgress', outputs.get(p.item.id))
        if (method === 'item/completed') outputs.delete(p.item.id)
      }
      if (activity && method === 'item/commandExecution/outputDelta') {
        outputs.set(p.itemId, ((outputs.get(p.itemId) || '') + p.delta).slice(-4000))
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
        for (const item of p.turn.items || []) {
          if (item.status !== 'inProgress') activity?.itemEvent(item, true, outputs.get(item.id))
        }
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
    if (state?.status === 'running' && route.id) {
      stop(new Error('Remote turn stream closed.'), 'interrupted')
      await route.interrupt
    }
    release()
  }
}
