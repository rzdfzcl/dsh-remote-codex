// @local/dsh-remote-codex/codex-approvals
// Keep a persistent app-server connection for one remote Codex thread so Codex
// approval requests can be answered from DSH. The connection must stay open:
// it is the client the app-server talks to while a Goal turn waits on a human
// decision.

import { assertGoalMount, hydrateThread, openThreadConnection, REQUEST_CLEARED, verifyGoalThread } from '../remote/remote-projects.js'

const RETRY_DELAY_MS = 5000
const bridges = new Map()
let approvalSequence = 0

function nextApprovalId() {
  approvalSequence += 1
  return `codex-approval-${Date.now()}-${approvalSequence}`
}

function approvalError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function classifyBridgeError(error) {
  const message = String(error?.message || error || '')
  if (/already has an active writer/i.test(message) || /thread-store conflict/i.test(message)) {
    return {
      code: 'CODEX_THREAD_BUSY',
      message: 'The remote Codex thread is held by another Codex process (active writer). Check approvals in the client running this thread.',
    }
  }
  return {
    code: 'APPROVAL_BRIDGE_FAILED',
    message: message || 'The remote approval bridge could not connect.',
  }
}

function truncateText(value, maxLength) {
  const text = typeof value === 'string' ? value : ''
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

function truncateDeep(value, maxString, depth = 0) {
  if (typeof value === 'string') {
    return value.length > maxString ? `${value.slice(0, maxString)}…` : value
  }
  if (Array.isArray(value)) {
    if (depth >= 4) return ['…']
    return value.slice(0, 50).map((item) => truncateDeep(item, maxString, depth + 1))
  }
  if (value && typeof value === 'object') {
    if (depth >= 4) return { truncated: true }
    const result = {}
    for (const [key, item] of Object.entries(value).slice(0, 80)) {
      result[key] = truncateDeep(item, maxString, depth + 1)
    }
    return result
  }
  return value
}

function commandDecisions(params) {
  const available = Array.isArray(params?.availableDecisions) ? params.availableDecisions : []
  const source = available.length > 0 ? available : ['accept', 'decline', 'cancel']
  const decisions = new Map()
  for (const decision of source) {
    if (typeof decision === 'string') {
      if (decision) decisions.set(decision, decision)
      continue
    }
    if (decision && typeof decision === 'object') {
      const key = Object.keys(decision)[0]
      if (key) decisions.set(key, decision)
    }
  }
  if (decisions.size === 0) {
    decisions.set('accept', 'accept')
    decisions.set('cancel', 'cancel')
  }
  return decisions
}

function fileChangeDecisions() {
  return new Map([
    ['accept', 'accept'],
    ['acceptForSession', 'acceptForSession'],
    ['decline', 'decline'],
    ['cancel', 'cancel'],
  ])
}

function permissionDecisions() {
  return new Map([
    ['accept', 'accept'],
    ['decline', 'decline'],
  ])
}

function serializableApproval(record) {
  const params = record.params || {}
  const base = {
    id: record.id,
    kind: record.kind,
    method: record.method,
    threadId: typeof params.threadId === 'string' ? params.threadId : '',
    turnId: typeof params.turnId === 'string' ? params.turnId : '',
    itemId: typeof params.itemId === 'string' ? params.itemId : '',
    approvalId: typeof params.approvalId === 'string' ? params.approvalId : '',
    reason: truncateText(params.reason, 2000),
    decisions: [...record.decisions.keys()],
    createdAt: record.createdAt,
  }
  if (record.kind === 'userInput') return { ...base, questions: params.questions }
  if (record.kind === 'command') {
    return {
      ...base,
      approvalKind: typeof params.kind === 'string' ? params.kind : 'command',
      command: truncateText(params.command, 12000),
      cwd: typeof params.cwd === 'string' ? params.cwd : '',
    }
  }
  if (record.kind === 'fileChange') {
    return {
      ...base,
      details: record.details || null,
    }
  }
  if (record.kind === 'permissions') {
    return {
      ...base,
      cwd: typeof params.cwd === 'string' ? params.cwd : '',
      permissions: params.permissions || null,
    }
  }
  return base
}

function rejectPending(bridge, error) {
  for (const record of bridge.pending.values()) {
    try { record.reject(error) } catch {}
  }
  bridge.pending.clear()
}

function scheduleRetry(bridge) {
  if (bridge.disposed || bridge.retryTimer) return
  bridge.retryTimer = setTimeout(() => {
    bridge.retryTimer = null
    startBridgeConnection(bridge)
  }, bridge.existingOnly ? 30000 : RETRY_DELAY_MS)
  bridge.retryTimer.unref?.()
}

function markBridgeDisconnected(bridge, generation, message) {
  if (bridge.disposed || bridge.generation !== generation) return
  const connection = bridge.connection
  bridge.connection = null
  bridge.connected = false
  bridge.connecting = false
  if (message) {
    const classified = classifyBridgeError(new Error(message))
    bridge.error = classified.message
    bridge.errorCode = classified.code
  }
  rejectPending(bridge, new Error(message || 'The remote approval connection closed.'))
  if (connection) {
    try { void connection.close() } catch {}
  }
  scheduleRetry(bridge)
}

function resolveRequest(bridge, generation, { method, params }) {
  if (bridge.generation !== generation || method !== 'serverRequest/resolved' ||
      params?.threadId !== bridge.threadId) return
  for (const [id, record] of bridge.pending) {
    if (record.requestId === undefined || record.requestId !== params.requestId) continue
    bridge.pending.delete(id)
    record.resolve(REQUEST_CLEARED)
  }
}

// Borrow the turn transport. Disposing this session must never close the shared socket.
export function attachTurnApprovals(sessionId, threadId, request, ctx) {
  const previous = bridges.get(sessionId)
  if (previous?.live || previous?.pending.size) throw new Error('Remote session is already busy.')
  if (previous) disposeBridge(previous, sessionId)
  const bridge = {
    sessionId, threadId, ctx, live: true, connected: true, generation: 1,
    pending: new Map(), connection: { request, close() {} },
    // The running turn owns this connection and its thread subscription.
    ownsSubscription: false,
  }
  bridges.set(sessionId, bridge)
  return {
    request: message => handleServerRequest(bridge, 1, message),
    notify: message => resolveRequest(bridge, 1, message),
    close() {
      disposeBridge(bridge, sessionId)
      if (previous && !previous.existingOnly && previous.threadId === threadId && !bridge.unloading &&
          !previous.target.mountSignal?.aborted) {
        ensureApprovalBridge(sessionId, previous.target, previous.threadId, false, previous.connect, previous.onThread)
      }
    },
  }
}

function startBridgeConnection(bridge, activate) {
  if (bridge.disposed || bridge.connecting) return
  if (bridge.retryTimer) {
    clearTimeout(bridge.retryTimer)
    bridge.retryTimer = null
  }
  bridge.connecting = true
  bridge.error = ''
  bridge.errorCode = ''
  const generation = ++bridge.generation
  const existingOnly = bridge.existingOnly
  return (async () => {
    let connection
    try {
      connection = await bridge.connect(bridge.target, bridge.threadId, {
        clientName: 'dsh-remote-codex-approvals',
        onServerRequest: (message) => handleServerRequest(bridge, generation, message),
        // Only the initial user action may start a server. A reconnect
        // subscribes to the loaded thread without repeating goal/set.
        existingOnly: activate ? false : existingOnly,
        requireCurrent: Boolean(activate),
        onNotification: message => {
          resolveRequest(bridge, generation, message)
          if (bridge.onThread && message.method === 'turn/completed' &&
              message.params?.threadId === bridge.threadId && bridge.generation === generation && !bridge.disposed) {
            // Completion notifications may omit items. Read just the observed thread.
            void connection.request('thread/read', { threadId: bridge.threadId, includeTurns: true })
              .then(result => hydrateThread(connection.request, bridge.threadId, result))
              .then(thread => {
                if (!bridge.disposed && generation === bridge.generation) return bridge.onThread(thread)
              }).catch(error => { bridge.error = String(error.message || error) })
          }
        },
        onClose: () => {
          if (activate && bridge.connecting && generation === bridge.generation) {
            disposeBridge(bridge, bridge.sessionId)
            return
          }
          markBridgeDisconnected(bridge, generation, 'The remote approval connection closed.')
        },
      })
      if (bridge.disposed || bridge.generation !== generation) {
        await connection.close()
        if (activate) throw approvalError('APPROVAL_BRIDGE_CLOSED', 'Goal connection closed.')
        return
      }
      bridge.connection = connection
      const request = (method, params) => {
        assertGoalMount(bridge.target)
        if (bridge.disposed || generation !== bridge.generation || bridge.connection !== connection) {
          throw approvalError('APPROVAL_BRIDGE_CLOSED', 'Goal connection closed.')
        }
        return connection.request(method, params)
      }
      const goal = activate ? await activate(request) : undefined
      if (activate && (bridge.disposed || generation !== bridge.generation || bridge.connection !== connection)) {
        throw approvalError('APPROVAL_BRIDGE_CLOSED', 'Connection lost after Goal update. Refresh its status.')
      }
      // The binding can change during goal/set or between reconnects.
      if (bridge.target.remotePath || bridge.target.mountSignal) {
        try {
          await verifyGoalThread(bridge.target, bridge.threadId, request)
        } catch (error) {
          if (!activate) throw error
          throw approvalError('APPROVAL_BRIDGE_CLOSED', 'Goal updated but resume could not be verified. Refresh its status. ' + error.message)
        }
      }
      const resumed = await request('thread/resume', { threadId: bridge.threadId })
      if (bridge.disposed || bridge.generation !== generation || bridge.connection !== connection) {
        if (activate) throw approvalError('APPROVAL_BRIDGE_CLOSED', 'Connection lost during resume. Refresh its status.')
        return
      }
      if (resumed?.thread && bridge.onThread) {
        void hydrateThread(connection.request, bridge.threadId, resumed)
          .then(thread => {
            if (!bridge.disposed && generation === bridge.generation) return bridge.onThread(thread)
          }).catch(error => { bridge.error = String(error.message || error) })
      }
      bridge.connected = true
      bridge.connecting = false
      bridge.error = ''
      bridge.errorCode = ''
      if (bridge.retryTimer) {
        clearTimeout(bridge.retryTimer)
        bridge.retryTimer = null
      }
      return goal
    } catch (error) {
      if (activate) {
        // A missing acknowledgement must never replay the user mutation.
        disposeBridge(bridge, bridge.sessionId)
        throw error
      }
      if (connection && bridge.connection === connection) {
        try { await connection.close() } catch {}
      }
      if (bridge.disposed || bridge.generation !== generation) return
      // A Goal may have started while the read-only probe was in flight.
      if (existingOnly && !bridge.existingOnly && !connection) {
        bridge.connecting = false
        startBridgeConnection(bridge)
        return
      }
      const classified = classifyBridgeError(error)
      bridge.connection = null
      bridge.connected = false
      bridge.connecting = false
      bridge.error = classified.message
      bridge.errorCode = classified.code
      rejectPending(bridge, new Error(classified.message))
      if (classified.code === 'CODEX_THREAD_BUSY') {
        // close() can call onClose and schedule a retry before it resolves.
        bridge.generation++
        clearTimeout(bridge.retryTimer)
        bridge.retryTimer = null
      } else scheduleRetry(bridge)
    }
  })()
}

// Only a live adapter turn owns an open DSH turn. Background Goal observers
// must not append approval audit events between turns.
function nativeInteraction(bridge, record) {
  const { ctx, sessionId } = bridge
  const agent = ctx?.get?.('agents')?.get(sessionId)
  if (!agent?.session) return
  const { kind, params, decisions } = record
  if (kind === 'userInput') {
    const service = ctx.get('userQuestions')
    if (!service?.ask || params.questions.some(q => q.isSecret)) return
    // Never forward arbitrary protocol fields (e.g. DSH plan-review intents).
    const questions = params.questions.map(({ id, question, header, options }) => ({
      id, question, ...(header ? { header } : {}),
      ...(options?.length ? { options: options.map(({ label, description }) =>
        description ? { label, description } : { label }) } : {}),
    }))
    return async signal => {
      const response = await service.ask({ agent, questions, signal })
      const rows = response?.answers
      if (!Array.isArray(rows) || rows.length !== questions.length) return
      const entries = []
      for (const q of params.questions) {
        const row = rows.find(r => r.id === q.id)
        if (!Array.isArray(row?.selected) || row.selected.length > 1) return
        const custom = row.custom?.trim()
        if (custom && (row.selected.length || (q.options?.length && !q.isOther))) return
        const value = custom ? row.custom : row.selected[0]
        if (!custom && !q.options?.some(o => o.label === value)) return
        entries.push([q.id, value])
      }
      return ['answer', Object.fromEntries(entries)]
    }
  }

  const approval = ctx.get('approval')
  if (!approval?.request || !['command', 'permissions'].includes(kind)) return
  // Session grants and rule changes require the full Codex choice set.
  if (decisions.get('accept') !== 'accept' || decisions.get('decline') !== 'decline' ||
      [...decisions.keys()].some(key => !['accept', 'decline', 'cancel'].includes(key))) return
  const command = kind === 'command'
  if (command && (typeof params.command !== 'string' || !params.command.trim() ||
      params.additionalPermissions || params.networkApprovalContext)) return
  const reason = [
    command ? 'Codex · ' + JSON.stringify(params.command)
      : 'Codex · 本轮权限 / Turn permissions · ' + JSON.stringify(params.permissions || {}),
    params.cwd, params.reason,
  ].filter(Boolean).join(' — ')
  return async signal => {
    const outcome = await approval.request({ agent, toolName: 'codex.' + kind, reason, signal })
    if (outcome === 'allowed-once') return ['accept']
    if (outcome === 'rejected') return ['decline']
    if (outcome === 'cancelled') return [decisions.has('cancel') ? 'cancel' : 'decline']
  }
}

async function presentNative(bridge, record) {
  try {
    const present = nativeInteraction(bridge, record)
    if (!present) return
    const controller = new AbortController()
    record.native = controller
    const decision = await present(controller.signal)
    if (decision && !controller.signal.aborted && bridge.pending.get(record.id) === record) {
      settleApproval(bridge, record, ...decision)
    }
  } catch {
    // Unsupported hosts, unavailable answerers and invalid answers fall back
    // to the original interactive card. Never infer consent from a failure.
  } finally {
    record.native = null
  }
}

function createPendingApproval(bridge, options) {
  return new Promise((resolve, reject) => {
    if (bridge.disposed) return reject(new Error('The approval bridge was closed.'))
    const id = nextApprovalId()
    const record = {
      id,
      kind: options.kind,
      requestId: options.requestId,
      method: options.method,
      params: options.params || {},
      decisions: options.decisions,
      details: options.details || null,
      createdAt: Date.now(),
      resolve(value) {
        record.native?.abort()
        resolve(value)
      },
      reject(error) {
        record.native?.abort()
        reject(error)
      },
    }
    bridge.pending.set(id, record)
    void presentNative(bridge, record)
  })
}

async function findApprovalItem(bridge, threadId, itemId) {
  if (!bridge.connection || typeof bridge.connection.request !== 'function') return null
  try {
    const result = await bridge.connection.request('thread/read', { threadId, includeTurns: true })
    const turns = Array.isArray(result?.thread?.turns) ? result.thread.turns : []
    for (const turn of turns) {
      const items = Array.isArray(turn?.items) ? turn.items : []
      for (const item of items) {
        if (item && typeof item.id === 'string' && item.id === itemId) return truncateDeep(item, 6000)
      }
    }
  } catch {}
  return null
}

async function handleServerRequest(bridge, generation, message) {
  if (bridge.disposed || bridge.generation !== generation) {
    throw approvalError('APPROVAL_BRIDGE_CLOSED', 'The approval bridge is closing.')
  }
  const method = typeof message.method === 'string' ? message.method : ''
  const params = message.params && typeof message.params === 'object' ? message.params : {}
  if (params.threadId && params.threadId !== bridge.threadId) {
    throw approvalError('APPROVAL_UNSUPPORTED', 'Unexpected Codex thread.')
  }

  if (method === 'item/tool/requestUserInput' || method === 'tool/requestUserInput') {
    const questions = params.questions
    if (!Array.isArray(questions) || !questions.length ||
        questions.some(q => typeof q?.id !== 'string' || !q.id || typeof q.question !== 'string' ||
          (q.header != null && typeof q.header !== 'string') ||
          (q.options != null && (!Array.isArray(q.options) || q.options.some(o => typeof o?.label !== 'string' ||
            (o.description != null && typeof o.description !== 'string'))))) ||
        new Set(questions.map(q => q.id)).size !== questions.length) {
      throw approvalError('APPROVAL_UNSUPPORTED', 'Invalid Codex user input request.')
    }
    return createPendingApproval(bridge, {
      kind: 'userInput', method, params, decisions: new Map(), requestId: message.id,
    })
  }

  if (method === 'item/commandExecution/requestApproval') {
    return createPendingApproval(bridge, {
      kind: 'command', requestId: message.id,
      method,
      params,
      decisions: commandDecisions(params),
    })
  }

  if (method === 'item/fileChange/requestApproval') {
    const threadId = typeof params.threadId === 'string' && params.threadId ? params.threadId : bridge.threadId
    const details = await findApprovalItem(bridge, threadId, typeof params.itemId === 'string' ? params.itemId : '')
    return createPendingApproval(bridge, {
      kind: 'fileChange', requestId: message.id,
      method,
      params,
      decisions: fileChangeDecisions(),
      details,
    })
  }

  if (method === 'item/permissions/requestApproval') {
    return createPendingApproval(bridge, {
      kind: 'permissions', requestId: message.id,
      method,
      params,
      decisions: permissionDecisions(),
    })
  }

  throw approvalError('APPROVAL_UNSUPPORTED', `Unsupported Codex server request: ${method}`)
}

function disposeBridge(bridge, key) {
  if (!bridge || bridge.disposed) return
  bridge.disposed = true
  const mount = bridge.target?.mountSignal
  if (mount) mount.removeEventListener('abort', bridge.onRevoke)
  clearTimeout(bridge.idleTimer)
  if (bridge.retryTimer) {
    clearTimeout(bridge.retryTimer)
    bridge.retryTimer = null
  }
  rejectPending(bridge, new Error('The approval bridge was closed.'))
  const connection = bridge.connection
  bridge.connection = null
  bridge.connected = false
  bridge.connecting = false
  if (connection) {
    if (!mount?.aborted && bridge.ownsSubscription && typeof connection.request === 'function') {
      // Release this client's subscription before closing so the app-server can
      // unload the thread and hand its writer back to another Codex client.
      void Promise.resolve()
        .then(() => connection.request('thread/unsubscribe', { threadId: bridge.threadId }))
        .catch(() => {})
        .finally(() => { try { connection.close() } catch {} })
    } else {
      try { void connection.close() } catch {}
    }
  }
  if (bridges.get(key) === bridge) bridges.delete(key)
}

/**
 * Ensure one persistent approval connection exists for a DSH Session.
 * The bridge retries failed connections itself, so repeated polls do not open
 * duplicate tunnels.
 * @param {string} sessionId - DSH Session id
 * @param {object} target - remote SSH target (including the resolved password)
 * @param {string} threadId - remote Codex thread id
 */
export function ensureApprovalBridge(sessionId, target, threadId, existingOnly = false, connect = openThreadConnection, onThread, activate) {
  const key = typeof sessionId === 'string' ? sessionId : ''
  const id = typeof threadId === 'string' ? threadId.trim() : ''
  if (!key || !id || !target) return
  assertGoalMount(target)
  const existing = bridges.get(key)
  if (activate && (existing?.live || existing?.pending.size || existing?.connecting)) {
    throw approvalError('APPROVAL_BRIDGE_BUSY', 'Finish the current turn or approval before continuing the Goal.')
  }
  if (!activate && touchApprovalBridge(key, id, existingOnly)) return
  if (existing) disposeBridge(existing, key)
  const bridge = {
    sessionId: key,
    existingOnly, connect, onThread,
    target,
    threadId: id,
    ownsSubscription: true,
    connection: null,
    generation: 0,
    connecting: false,
    connected: false,
    disposed: false,
    error: '',
    errorCode: '',
    pending: new Map(),
    retryTimer: null,
  }
  bridges.set(key, bridge)
  if (target.mountSignal) {
    bridge.onRevoke = () => disposeBridge(bridge, key)
    target.mountSignal.addEventListener('abort', bridge.onRevoke, { once: true })
  }
  touchApprovalBridge(key, id, existingOnly)
  return startBridgeConnection(bridge, activate)
}

/**
 * Whether this session already owns an approval bridge for the thread. Used to
 * avoid resolving the server password again on every UI poll.
 */
export function touchApprovalBridge(sessionId, threadId, existingOnly = false) {
  const bridge = bridges.get(sessionId)
  if (!bridge || bridge.disposed || bridge.threadId !== threadId) return false
  if (bridge.live) return true
  // Expire loaded-only subscriptions when the dock is no longer visible.
  const activated = bridge.existingOnly && !existingOnly
  bridge.existingOnly = existingOnly
  clearTimeout(bridge.idleTimer)
  if (existingOnly) {
    bridge.idleTimer = setTimeout(() => disposeBridge(bridge, sessionId), 60000)
    bridge.idleTimer.unref?.()
  } else if (activated && !bridge.connected && !bridge.connecting) {
    // Do not carry a failed observer probe into the active Goal's retry window.
    startBridgeConnection(bridge)
  }
  return true
}

export function releaseGoalBridge(sessionId, threadId) {
  const bridge = bridges.get(sessionId)
  if (bridge && !bridge.live && bridge.threadId === threadId) disposeBridge(bridge, sessionId)
}

export function listApprovalRequests(sessionId) {
  const bridge = bridges.get(sessionId)
  if (!bridge) return []
  return [...bridge.pending.values()].filter(record => !record.native).map(serializableApproval)
}

export function observedThreadRequest(sessionId, threadId) {
  const bridge = bridges.get(sessionId)
  if (bridge?.connected && bridge.threadId === threadId) return bridge.connection?.request
}

export function approvalBridgeStatus(sessionId) {
  const bridge = bridges.get(sessionId)
  if (!bridge) return { connected: false, connecting: false, error: '', errorCode: '', threadId: '' }
  return {
    connected: bridge.connected,
    connecting: bridge.connecting,
    error: bridge.error,
    errorCode: bridge.errorCode,
    threadId: bridge.threadId,
  }
}

/**
 * Resolve one pending approval with a decision id from its advertised
 * decisions. The result shape matches the app-server's request:
 * command/file-change use {decision}, permissions use {permissions, scope}.
 * @returns {boolean|Promise<boolean>} Bound Goal requests recheck the directory asynchronously.
 */
export function decideApprovalRequest(sessionId, approvalId, decisionId, answers) {
  const bridge = bridges.get(sessionId)
  if (!bridge) throw approvalError('APPROVAL_NOT_FOUND', 'No approval bridge is active for this session.')
  const record = bridge.pending.get(approvalId)
  if (!record || record.native) throw approvalError('APPROVAL_NOT_FOUND', 'The approval request is no longer pending.')
  if (bridge.target?.remotePath || bridge.target?.mountSignal) {
    const connection = bridge.connection
    if (!connection) throw approvalError('APPROVAL_BRIDGE_CLOSED', 'Goal connection closed.')
    return verifyGoalThread(bridge.target, bridge.threadId, connection.request).then(() => {
      if (bridge.connection !== connection || bridge.pending.get(approvalId) !== record) {
        throw approvalError('APPROVAL_NOT_FOUND', 'The approval request is no longer pending.')
      }
      return settleApproval(bridge, record, decisionId, answers)
    })
  }
  return settleApproval(bridge, record, decisionId, answers)
}

function settleApproval(bridge, record, decisionId, answers) {
  const approvalId = record.id
  if (record.kind === 'userInput') {
    const entries = record.params.questions.map(q => {
      const value = answers?.[q.id]
      if (decisionId !== 'answer' || typeof value !== 'string' || !value.trim() ||
          (q.options?.length && !q.isOther && !q.options.some(o => o.label === value))) {
        throw approvalError('APPROVAL_INVALID_DECISION', 'Invalid or missing answer.')
      }
      return [q.id, { answers: [value] }]
    })
    bridge.pending.delete(approvalId)
    record.resolve({ answers: Object.fromEntries(entries) })
    return true
  }
  if (!record.decisions.has(decisionId)) {
    throw approvalError('APPROVAL_INVALID_DECISION', `The decision "${decisionId}" is not available for this request.`)
  }
  let result
  if (record.kind === 'permissions') {
    if (decisionId === 'accept') {
      result = { permissions: record.params.permissions || {}, scope: 'turn' }
    } else {
      result = { permissions: {} }
    }
  } else {
    result = { decision: record.decisions.get(decisionId) }
  }
  bridge.pending.delete(approvalId)
  record.resolve(result)
  return true
}

/** Close every persistent approval connection (plugin unload/restart). */
export function closeAllApprovalBridges() {
  for (const [key, bridge] of [...bridges.entries()]) {
    bridge.unloading = true
    disposeBridge(bridge, key)
  }
}
