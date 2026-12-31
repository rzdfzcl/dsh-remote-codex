import { setTimeout as delay } from 'node:timers/promises'
import { openCodexAppServerConnection, withCurrentServer, openThreadConnection, readTerminalTurn, operateLiveTurn } from '../remote/remote-projects.js'
import { checkThread, findTaskTurn, verifyOpenedThread } from '../managed/thread-history.mjs'
import { attachTurnApprovals } from './codex-approvals.js'

const servers = new Map()
const snapshots = new Map()
const active = new Map()
const sandboxTypes = {
  'read-only': 'readOnly',
  'workspace-write': 'workspaceWrite',
  'danger-full-access': 'dangerFullAccess',
}
let generation = 0

export const turnSnapshot = sessionId => snapshots.get(sessionId)
export const turnRequest = sessionId => active.get(sessionId)?.request
export const pendingInterrupt = sessionId => active.get(sessionId)?.interrupt

// Cordis effects belong to the plugin lifetime. A resumed agent may be
// streaming after the context that initiated the call has become inactive.
export function registerTurnInbox(ctx) {
  return ctx.on('session/event', (session, event) => {
    if (event?.type === 'agent/inbox/spliced' && event.data?.inserted?.length) {
      active.get(session?.id)?.checkInbox?.()
    }
  })
}

export function closeTurnConnections() {
  generation++
  for (const server of servers.values()) {
    server.unloading = true
    server.disconnect()
    void server.ready.then(connection => connection.close(), () => {})
  }
  snapshots.clear()
}

async function acquireServer(target, connect, epoch, reconnectId) {
  const acquire = async (endpoint, opener = connect) => {
    if (epoch !== generation) throw new Error('Remote Codex plugin stopped.')
    const server = getServer(target, opener, endpoint, reconnectId)
    await server.ready
    if (server.closed) throw new Error('Remote Codex connection closed.')
    server.users++
    return server
  }
  if (connect !== openCodexAppServerConnection) return acquire()
  if (reconnectId) {
    return acquire(undefined, (target, options) =>
      openThreadConnection(target, reconnectId, { ...options, existingOnly: true }))
  }
  return withCurrentServer(target, acquire)
}

function getServer(target, connect, endpoint, reconnectId) {
  const key = JSON.stringify([
    target.serverId, target.host, target.username, target.port, target.privateKeyPath,
    endpoint?.port, endpoint?.pid, endpoint?.version, reconnectId,
  ])
  if (servers.has(key)) return servers.get(key)
  const routes = new Map()
  const server = {
    routes,
    users: 0,
    release() {
      // A pooled tunnel can still have a thread/start in flight with no route.
      if (--server.users || server.closed) return
      server.disconnect()
      void server.ready.then(connection => connection.close(), () => {})
    },
    disconnect() {
      if (servers.get(key) !== server) return
      servers.delete(key)
      server.closed = true
      for (const route of routes.values()) route.push({ disconnected: true })
    },
  }
  servers.set(key, server)
  server.ready = Promise.resolve().then(() => connect(target, {
    endpoint,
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
  signal, activity, ctx, prepareSteerImages, onThread, onStarted, onComplete, connect = openCodexAppServerConnection,
  recoverTerminal = readTerminalTurn, resumeTurnId,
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
  if (target.mappingId && !target.remotePath) throw new Error('Cannot verify mapped workspace directory.')
  async function verifyBeforeResume(request) {
    // resume may apply the supplied cwd, hiding an earlier workspace change.
    const result = await request('thread/read', { threadId, includeTurns: false })
    checkThread(result?.thread, threadId, target.remotePath)
    signal?.throwIfAborted()
    if (epoch !== generation || server.closed) throw new Error('Remote Codex connection closed.')
  }
  const agent = ctx?.get?.('agents')?.get(sessionId)
  const inbox = agent?.inbox
  // Do not consume backlog from an earlier turn. Busy Enter defaults to
  // next-turn in DSH, while explicit steering uses next-step.
  const backlog = new Set((inbox?.nextTurn || []).map(m => m.id))
  const skipped = new Set()
  const eligible = m => m?.id && m.source?.kind === 'user' && !skipped.has(m.id)
  const nextMessage = () => inbox.nextStep?.find(eligible) ||
    inbox.nextTurn?.find(m => eligible(m) && !backlog.has(m.id))
  const locate = id => {
    for (const [target, rows] of [['next-step', inbox.nextStep], ['next-turn', inbox.nextTurn]]) {
      const start = rows?.findIndex(m => m.id === id)
      if (start >= 0) return { target, start }
    }
  }
  const route = {}
  active.set(sessionId, route)
  let server
  let inboxTimer, checkInbox, steeringDisabled = false
  let idle, total, state, wake, stopped
  const queue = []
  const texts = new Map()
  const phases = new Map()
  const completedItems = new Set()
  const outputs = new Map()
  let turnDiff = ''
  let usage, confirmStop, released = false, finalReceived = false
  route.push = event => {
    if (event.method === 'turn/completed' && event.params.turn?.id === route.id) confirmStop?.(event.params.turn.status)
    queue.push(event)
    wake?.()
  }
  const stop = error => {
    stopped ||= error
    if (route.id && route.request && !route.interrupt && state.status === 'running') {
      // A consumer may stop pulling while suspended at yield. Cancel independently
      // of the iterator and release the session even if it is never resumed.
      let timer
      const confirmed = new Promise(resolve => {
        confirmStop = resolve
        timer = setTimeout(() => resolve('unknown'), 3000)
      })
      route.interrupt = confirmed.then(status => {
        clearTimeout(timer)
        state.status = ['completed', 'interrupted', 'failed'].includes(status) ? status : 'unknown'
        release()
      })
      // An interrupt RPC only acknowledges the request. A terminal event or
      // a read of this exact turn establishes what actually happened.
      const request = route.request
      const turnId = route.id
      void (async () => {
        try { await request('turn/interrupt', { threadId, turnId }) } catch {}
        if (released) return
        try {
          const { thread } = await request('thread/read', { threadId, includeTurns: true })
          if (thread?.id !== threadId) return
          const turn = thread.turns?.find(item => item.id === turnId)
          if (['completed', 'interrupted', 'failed'].includes(turn?.status)) confirmStop(turn.status)
        } catch { /* Still wait for a terminal notification until the deadline. */ }
      })()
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
    route.approvals = attachTurnApprovals(sessionId, threadId, request, ctx)
    server.routes.set(threadId, route)
  }
  const unbind = () => {
    if (server?.routes.get(threadId) === route) {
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
    clearInterval(inboxTimer)
    clearTimeout(idle)
    clearTimeout(total)
    signal?.removeEventListener('abort', abort)
    unbind()
    server?.release()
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
      server = await acquireServer(target, connect, epoch, resumeTurnId ? threadId : undefined)
      connection = await server.ready
    } catch (error) {
      signal?.throwIfAborted()
      if (resumeTurnId) throw error
      return false
    }
    signal?.throwIfAborted()
    if (epoch !== generation || server.closed) throw new Error('Remote Codex connection closed.')
    if (threadId && server.routes.has(threadId)) throw new Error('Remote thread is already busy.')
    const approvalSettings = {
      ...(permissions.approval && { approvalPolicy: permissions.approval }),
      ...(permissions.reviewer && { approvalsReviewer: permissions.reviewer }),
    }
    const config = {
      cwd: target.remotePath || undefined, model: model || undefined,
      sandbox: permissions.sandbox, ...approvalSettings,
    }
    if (threadId && target.remotePath) await verifyBeforeResume(connection.request)
    let thread
    try {
      const result = await connection.request(threadId ? 'thread/resume' : 'thread/start',
        threadId ? { ...(resumeTurnId ? {} : config), threadId } : config)
      thread = result.thread
    } catch (error) {
      if (!resumeTurnId && error.rpcCode === -32601) return false
      throw error
    }
    if (!thread?.id || (threadId && thread.id !== threadId)) throw new Error('Unexpected remote thread.')
    try {
      if (target.remotePath) thread = await verifyOpenedThread(connection.request, thread, thread.id, target.remotePath)
      // Interrupt acknowledgement can precede the thread becoming idle.
      const previous = snapshots.get(sessionId)
      if (!resumeTurnId && previous?.status === 'interrupted' && previous.threadId === thread.id) {
        for (const wait of [100, 200, 400, 800]) {
          const last = thread.turns?.at(-1)
          if (last?.id !== previous.turnId || (last.status !== 'inProgress' && thread.status?.type !== 'active')) break
          await delay(wait, undefined, { signal })
          const result = await connection.request('thread/read', { threadId: thread.id, includeTurns: true })
          if (result.thread?.id !== thread.id) throw new Error('Unexpected remote thread.')
          if (target.remotePath) checkThread(result.thread, thread.id, target.remotePath)
          thread = result.thread
        }
      }
      if (!resumeTurnId && (thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress')) {
        throw new Error('Remote thread is already busy.')
      }
    } catch (error) {
      if (!server.routes.has(thread.id)) void connection.request('thread/unsubscribe', { threadId: thread.id }).catch(() => {})
      throw error
    }
    threadId = thread.id
    bind(connection.request)
    if (resumeTurnId) {
      // Recheck the writer after subscribing. Never replay the prompt via turn/start.
      route.id = resumeTurnId
      await operateLiveTurn(connection.request, threadId, {
        action: 'steer', turnId: resumeTurnId, text: prompt, cwd: target.remotePath,
      }, signal)
    } else {
      await onThread(threadId)
      signal?.throwIfAborted()
      if (server.closed) throw new Error('Remote Codex connection closed before turn submission.')
    }
    state = { threadId, status: 'running', ...(resumeTurnId && { turnId: resumeTurnId }) }
    snapshots.set(sessionId, state)
    signal?.addEventListener('abort', abort)
    if (signal?.aborted) abort()
    if (totalMs) total = setTimeout(() => stop(new Error('Remote Codex total timeout.')), totalMs)
    if (!resumeTurnId) {
      const input = [{ type: 'text', text: prompt }, ...images.map(path => ({ type: 'localImage', path }))]
      // A loaded thread can retain its previous settings across thread/resume.
      const type = sandboxTypes[permissions.sandbox]
      const { turn } = await connection.request('turn/start', {
        threadId, input, effort: effort || undefined,
        ...(type && { sandboxPolicy: { type } }),
        ...approvalSettings,
      })
      if (!turn?.id) throw new Error('Missing remote turn id.')
      state.turnId = route.id = turn.id
      onStarted?.(threadId, route.id)
      if (turn.status && turn.status !== 'inProgress') {
        for (const item of turn.items || []) route.push({ method: 'item/completed', params: { turnId: turn.id, item } })
        route.push({ method: 'turn/completed', params: { turn } })
      }
    }
    // DSH normally claims steering input between model calls. A remote
    // turn spans one call, so wake the same serialized notification loop.
    if (inbox && agent.session) {
      let scheduled = false
      checkInbox = () => {
        if (released || stopped || scheduled || steeringDisabled) return
        scheduled = true
        route.push({ checkInbox: true, consumed() { scheduled = false } })
      }
      route.checkInbox = checkInbox
      // Some DSH hosts isolate session/event listeners by agent scope.
      inboxTimer = setInterval(() => {
        if (!steeringDisabled && nextMessage()) checkInbox()
      }, 300)
      inboxTimer.unref?.()
      checkInbox()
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
        event.consumed()
        if (steeringDisabled) continue
        const message = nextMessage()
        if (!message) continue
        // A failed attachment must not block later text or be prepared on every poll.
        skipped.add(message.id)
        const input = []
        try {
          if (!Array.isArray(message.content)) continue
          const images = message.content.filter(part => part.type === 'image')
          if (images.length && (!prepareSteerImages || images.some(p => !p.attachment || p.offloaded))) continue
          if (message.content.some(p => !['text', 'image'].includes(p.type))) continue
          const prepared = images.length ? await prepareSteerImages(images.map(p => p.attachment)) : []
          if (prepared.length !== images.length) continue
          let i = 0
          for (const part of message.content) {
            if (part.type === 'image') input.push(prepared[i++])
            else if (part.text?.trim()) input.push({ type: 'text', text: part.text })
          }
        } catch (error) {
          ctx.logger?.warn?.('remote-codex: attachment preparation failed: ' + error.message)
          continue
        } finally {
          if (nextMessage()) checkInbox()
        }
        if (!input.length || stopped || !locate(message.id)) continue
        try {
          await route.request('turn/steer', { threadId, expectedTurnId: route.id, input })
        } catch (error) {
          // Do not automatically retry an ambiguous acknowledgement.
          steeringDisabled = true
          ctx.logger?.warn?.('remote-codex: steering failed: ' + error.message)
          continue
        }
        // A queued message can move to next-step while the RPC is in flight.
        const position = locate(message.id)
        if (position && !released) {
          // Cancel only the local delivery. An ordinary claim is restored on
          // interruption because this remote turn has no new DSH step/start.
          agent.session.append('agent/inbox/spliced', {
            ...position, removedCount: 1, inserted: [], outcome: 'canceled',
          })
          agent.session.append('user/message', message, { surfaceOp: 'append' })
          resetIdle()
        }
        continue
      }
      if (event.disconnected) {
        if (server.unloading) throw new Error('Remote Codex plugin stopped.')
        unbind()
        server.release()
        server = undefined
        let next, current
        // The final message can arrive just before the tunnel drops. Check
        // persisted status without waiting for a full listener scan first.
        const readFinished = async () => {
          const turn = await recoverTerminal(target, threadId, route.id).catch(() => null)
          return turn?.id === route.id && ['completed','failed','interrupted'].includes(turn.status) ? turn : null
        }
        if (finalReceived) current = await readFinished()
        for (const wait of [0, 1000, 3000]) {
          if (current || stopped) break
          if (wait) await delay(wait)
          if (epoch !== generation) throw new Error('Remote Codex plugin stopped.')
          try {
            server = await acquireServer(target, connect, epoch, threadId)
            next = await server.ready
            break
          } catch (error) {
            if (error.code === 'THREAD_UNAVAILABLE' || error.code === 'TIMEOUT') {
              current = await readFinished()
              if (current) break
            }
            if (wait === 3000) throw error
          }
        }
        if (epoch !== generation) throw new Error('Remote Codex plugin stopped.')
        if (stopped) continue
        if (!current) {
          if (target.remotePath) await verifyBeforeResume(next.request)
          if (stopped) continue
          bind(next.request)
          // Resume only the original live subscription. Never replay the prompt.
          const result = await next.request('thread/resume', { threadId })
          if (result?.thread?.id !== threadId) throw new Error('Unexpected remote thread.')
          const resumed = target.remotePath
            ? await verifyOpenedThread(next.request, result.thread, threadId, target.remotePath)
            : result.thread
          current = (await findTaskTurn(next.request, resumed, { turnId: route.id })).turn
        }
        if (!current) throw new Error('Remote turn unavailable after reconnect. Refresh sessions.')
        const replay = (current.items || []).filter(item => !completedItems.has(item.id))
          .map(item => ({ method: 'item/completed', params: { turnId: route.id, item } }))
        if (current.status !== 'inProgress') replay.push({ method: 'turn/completed', params: { turn: current } })
        queue.unshift(...replay)
        continue
      }
      const { method, params: p } = event
      if ((p.turnId || p.turn?.id) !== route.id || (p.turn?.id && p.turn.id !== route.id)) continue
      resetIdle()
      // Some servers only send a full item list in the terminal snapshot.
      // Feed missing completions through the same ordered path as live events.
      if (method === 'turn/completed' && p.turn.items?.length) {
        const missing = p.turn.items.filter(item => item.status !== 'inProgress' && !completedItems.has(item.id))
        if (missing.length) {
          queue.unshift(...missing.map(item => ({ method: 'item/completed', params: { turnId: route.id, item } })),
            { method, params: { ...p, turn: { ...p.turn, items: [] } } })
          continue
        }
      }
      if (activity && method === 'turn/diff/updated') {
        const diff = String(p.diff || '')
        turnDiff = diff.length > 100000 ? diff.slice(0, 100000) + '\n…' : diff
      }
      if (method === 'thread/tokenUsage/updated') {
        const last = p.tokenUsage?.last
        if (last) usage = { input_tokens: last.inputTokens, output_tokens: last.outputTokens, cached_input_tokens: last.cachedInputTokens }
      }
      if (method === 'item/started' || method === 'item/completed') {
        if (p.item.phase) phases.set(p.item.id, p.item.phase === 'finalAnswer' ? 'final_answer' : p.item.phase)
        if (method === 'item/completed' && p.item.status !== 'inProgress') completedItems.add(p.item.id)
        activity?.itemEvent(p.item, method === 'item/completed' && p.item.status !== 'inProgress', outputs.get(p.item.id))
        if (method === 'item/completed') outputs.delete(p.item.id)
      }
      if (activity && method === 'item/commandExecution/outputDelta') {
        outputs.set(p.itemId, ((outputs.get(p.itemId) || '') + p.delta).slice(-4000))
      }
      if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
        const text = (texts.get(p.itemId) || '') + p.delta
        texts.set(p.itemId, text)
        const item = { id: p.itemId, type: method.includes('reasoning') ? 'reasoning' : 'agent_message', text }
        if (!activity?.stage?.({ ...item, phase: phases.get(p.itemId) }, false)) {
          yield { type: 'item.updated', item }
        }
      }
      if (method === 'item/completed' && ['agentMessage', 'reasoning'].includes(p.item.type)) {
        const { id, type, summary } = p.item
        if (type === 'agentMessage' && phases.get(id) === 'final_answer' && completedItems.has(id)) finalReceived = true
        const text = (type === 'reasoning' ? summary?.join('\n') : p.item.text) || texts.get(id)
        const item = { id, type: type === 'reasoning' ? type : 'agent_message', text }
        const staged = text && activity?.stage?.({ ...item, phase: phases.get(id) }, true)
        if (text && (!texts.get(id)?.startsWith(text) || phases.get(id) === 'final_answer')) {
          texts.set(id, text)
          if (!staged) yield { type: 'item.completed', item }
        }
      }
      if (method === 'turn/completed') {
        state.status = p.turn.status
        const reply = activity?.takeReply?.()
        if (reply?.text) yield { type: 'item.completed', item: reply }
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
    if (state?.status === 'running' && !route.interrupt) state.status = 'unknown'
    throw error
  } finally {
    if (state?.status === 'running' && route.id) {
      stop(new Error('Remote turn stream closed.'))
      await route.interrupt
    }
    release()
  }
}
