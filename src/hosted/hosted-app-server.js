// App-server transport for the remote host's own service. Connects only to an
// already-running loopback endpoint, never launches another Codex session as
// fallback, and never manually changes credentials or permission presets.
import { win32, posix } from 'node:path'
import { createHash } from 'node:crypto'
import { openHostedAppServerConnection } from '../remote/remote-projects.js'

const modelFields = value => ({
  model: typeof value.model === 'string' && value.model.trim() ? value.model : undefined,
  effort: typeof value.effort === 'string' && value.effort.trim() ? value.effort : undefined,
})

function validInput(request, task) {
  if (request?.requestId !== task.requestId || !Array.isArray(request.input) || !request.input.length) {
    throw new Error('Authorized request payload unavailable')
  }
  // The caller supplies authorized user input and already-prepared attachment
  // paths. No credentials, permissions or other arbitrary protocol operations.
  for (const item of request.input) {
    if (!item || !['text', 'localImage'].includes(item.type) ||
        (item.type === 'text' ? typeof item.text !== 'string' : typeof item.path !== 'string')) {
      throw new Error('Unsupported hosted request input')
    }
  }
  return {
    input: request.input.map(item => item.type === 'text'
      ? { type: 'text', text: item.text } : { type: 'localImage', path: item.path }),
    ...modelFields(request),
  }
}

// A deterministic per-round UUID-shaped correlation marker. The server's
// authoritative userMessage.clientId may reflect this on newer protocols. It
// is not an idempotency key, and absence is never proof of non-submission.
export function hostedClientMessageId(task) {
  const hash=createHash('sha256').update(JSON.stringify(['dsh-hosted-client-message-v1',task.serverId??null,task.id,task.requestId])).digest('hex')
  return hash.slice(0,8)+'-'+hash.slice(8,12)+'-5'+hash.slice(13,16)+'-8'+hash.slice(17,20)+'-'+hash.slice(20,32)
}

const knownStatus = status => ({
  inProgress: 'inProgress', completed: 'completed', failed: 'failed', interrupted: 'cancelled',
})[status] || 'unknown'

export function createHostedAppServerTransport({
  port = 17890, loadRequest, onServerRequest, onNotification, onDisconnect, prepareEnvironment, onTurnSnapshot,
  connect = openHostedAppServerConnection, now = Date.now,
} = {}) {
  if (typeof loadRequest !== 'function' || typeof onServerRequest !== 'function') {
    throw new Error('Trusted request loader and approval handler are required')
  }
  let connection, opening
  const prepared = new Map(), subscriptions = new Set()
  const interruptions = new Map()
  let generation = 0, closed = false
  function disconnected(epoch) {
    if (epoch !== generation) return
    generation++
    connection = undefined
    opening = undefined
    subscriptions.clear()
    interruptions.clear()
    prepared.clear()
    try { onDisconnect?.() } catch {}
  }
  async function getConnection() {
    if (closed) throw new Error('Hosted transport closed')
    if (connection) return connection
    if (opening) return opening
    const epoch = ++generation
    opening = Promise.resolve().then(() => connect(port, {
      onClose: () => disconnected(epoch),
      onServerRequest, onNotification,
    })).then(async result => {
      if (closed || epoch !== generation) {
        await result.close()
        throw new Error('App-server disconnected during connection')
      }
      connection = result
      return result
    }).finally(() => {
      if (epoch === generation) opening = undefined
    })
    return opening
  }
  const exactThread = (thread, expected) => {
    if (!thread?.id || (expected && thread.id !== expected)) throw new Error('Remote thread mismatch')
    return thread
  }
  function verifyWorkspace(thread, task) {
    if (!thread.cwd) return
    const windows = /^[A-Za-z]:[\\/]/.test(task.workspace) || task.workspace.startsWith('\\\\')
    const canonical = p => windows ? win32.normalize(p).toLowerCase() : posix.normalize(p)
    if (canonical(thread.cwd) !== canonical(task.workspace)) throw new Error('Remote thread workspace mismatch')
  }
  async function readThread(conn, task) {
    const result = await conn.request('thread/read', { threadId: task.threadId, includeTurns: true })
    const thread = exactThread(result?.thread, task.threadId)
    verifyWorkspace(thread, task)
    return thread
  }
  async function subscribe(conn, task) {
    if (subscriptions.has(task.threadId)) return
    await readThread(conn, task)
    const result = await conn.request('thread/resume', { threadId: task.threadId })
    verifyWorkspace(exactThread(result?.thread, task.threadId), task)
    if (conn !== connection) throw new Error('App-server connection changed')
    subscriptions.add(task.threadId)
  }
  return {
    preparationCheckpoints: true,
    async prepare(task, checkpoint = () => {}) {
      const request = validInput(await loadRequest(task.requestId, task), task)
      if (task.environmentVersion) {
        if (typeof prepareEnvironment !== 'function') throw new Error('Configured task environment not available')
        checkpoint('environment')
        const initialized = await prepareEnvironment(task)
        if (initialized?.cacheKey !== task.environmentVersion) throw new Error('Task environment snapshot mismatch')
      }
      let conn
      try { conn = await getConnection() }
      catch { throw Object.assign(new Error('Hosted app-server unavailable before submission'), { code: 'HOSTED_CONNECTION_UNAVAILABLE' }) }
      if (task.threadId) {
        const before = await readThread(conn, task)
        if (before.status?.type === 'active' || before.turns?.at(-1)?.status === 'inProgress') {
          throw new Error('Remote thread is already active')
        }
      }
      checkpoint('thread')
      const result = task.threadId
        ? await conn.request('thread/resume', { threadId: task.threadId })
        : await conn.request('thread/start', { cwd: task.workspace, model: request.model })
      const thread = exactThread(result?.thread, task.threadId)
      verifyWorkspace(thread, task)
      if (thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') {
        throw new Error('Remote thread is already active')
      }
      if (conn !== connection) throw new Error('App-server connection changed')
      subscriptions.add(thread.id)
      prepared.set(task.id, { request, threadId: thread.id, conn })
      return { threadId: thread.id }
    },
    async startTurn(task) {
      const entry = prepared.get(task.id)
      prepared.delete(task.id)
      if (!entry || entry.threadId !== task.threadId || entry.conn !== connection) {
        throw new Error('Prepared request is no longer connected')
      }
      const { turn } = await entry.conn.request('turn/start', {
        threadId: task.threadId, input: entry.request.input, effort: entry.request.effort, model:entry.request.model,
        clientUserMessageId: hostedClientMessageId(task),
      })
      if (!turn?.id) throw new Error('Missing remote turn acknowledgement')
      return { threadId: task.threadId, turnId: turn.id }
    },
    async findSubmittedTurn(task) {
      if (!task.threadId || task.turnId || !task.requestId) return null
      const conn=await getConnection()
      const thread=await readThread(conn,task)
      // Do not adopt a turn just because it is latest/active or has similar
      // prompt text. Old servers may not echo clientId; keep those uncertain.
      if (typeof thread.cwd!=='string'||!thread.cwd) return null
      const marker=hostedClientMessageId(task)
      const matches=(thread.turns||[]).flatMap(turn=>(turn.items||[]).filter(item=>
        item.type==='userMessage'&&item.clientId===marker).map(()=>turn))
      if(matches.length!==1||typeof matches[0].id!=='string'||!matches[0].id||
        conn!==connection) return null
      return {threadId:thread.id,turnId:matches[0].id}
    },
    async readTurn(task) {
      if (!task.threadId || !task.turnId) throw new Error('Missing remote turn identity')
      const conn = await getConnection()
      await subscribe(conn, task)
      const thread = await readThread(conn, task)
      if (conn!==connection) throw new Error('App-server connection changed')
      const turn = thread.turns?.find(entry => entry.id === task.turnId)
      // During startup a history read can report interrupted before the
      // first model request. Do not release the slot on one unsolicited
      // observation. Recheck the exact turn through the normal poll loop.
      if (turn?.status==='interrupted' && !task.cancelRequested) {
        const prior=interruptions.get(task.id)
        if (!prior || prior.thread!==task.threadId || prior.turn!==task.turnId) {
          interruptions.set(task.id,{thread:task.threadId,turn:task.turnId,at:now()})
          return {threadId:task.threadId,turnId:task.turnId,status:'unknown'}
        }
        if (now()-prior.at<1500) return {threadId:task.threadId,turnId:task.turnId,status:'unknown'}
      }
      interruptions.delete(task.id)
      if (turn) await onTurnSnapshot?.(task,turn)
      return { threadId: thread.id, turnId: task.turnId, status: knownStatus(turn?.status) }
    },
    async interrupt(task) {
      if (!task.threadId || !task.turnId) throw new Error('Missing remote turn identity')
      const conn = await getConnection()
      await subscribe(conn, task)
      // The caller has durably recorded the interrupt intent. No retries.
      await conn.request('turn/interrupt', { threadId: task.threadId, turnId: task.turnId })
    },
    async close() {
      closed = true
      const conn = connection
      disconnected(generation)
      if (conn) await conn.close()
    },
  }
}
