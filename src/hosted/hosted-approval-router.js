// Host approval bridge: only a matching current remote turn and an explicit,
// authenticated operator decision may resolve a pending request. Persistent
// decisions are audit records, not permission to replay a response after loss.
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { REQUEST_CLEARED } from '../remote/remote-projects.js'

const supported = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
const requestKey = id => {
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) throw new Error('Invalid RPC request id')
  return JSON.stringify(id)
}
const keyOf = (task, id) => JSON.stringify([task.id, task.turnId, id])
const clip = value => typeof value === 'string' ? value.slice(0, 4000) : null

export function createHostedApprovalRouter({ store, serverId, describeApproval }) {
  const pending = new Map()
  let generation = 0
  const getMatchingTask = params => {
    if (typeof params?.threadId !== 'string' || typeof params.turnId !== 'string') return null
    const matches = store.listActiveTasks(serverId, params.threadId).filter(t => t.turnId === params.turnId &&
      ['running', 'waitingApproval', 'cancelling', 'unconfirmed'].includes(t.status))
    return matches.length === 1 ? matches[0] : null
  }
  // The app-server may announce approval immediately after turn/start but
  // before the ack is processed. Wait briefly for the exact recorded identity.
  async function waitForMatchingTask(params) {
    for (let i = 0; i < 40; i++) {
      const task = getMatchingTask(params)
      if (task) return task
      if (typeof params?.threadId !== 'string') break
      const submitting = store.listActiveTasks(serverId, params.threadId).some(t =>
        ['submitting', 'unconfirmed', 'cancelling'].includes(t.status) && !t.turnId)
      if (!submitting) break
      await delay(50)
    }
    throw new Error('No matching hosted turn for approval')
  }
  return {
    async request(message) {
      const epoch = generation
      if (!supported.has(message?.method)) throw new Error('Hosted approval type requires a supported operator flow')
      const task = await waitForMatchingTask(message.params)
      if (epoch !== generation) return REQUEST_CLEARED
      const id = requestKey(message.id), key = keyOf(task, id)
      if (pending.has(key)) throw new Error('Duplicate live approval request')
      const prior = store.listApprovals(task.id).find(row => row.requestId === id)
      if (prior?.resolved || prior?.decision) throw new Error('Approval already decided; do not replay')
      store.approvalRequested(task.id, task.threadId, task.turnId, id)
      const supplied = typeof describeApproval === 'function' ? await describeApproval({ task, message }) : null
      // No command/patch content is persisted in the metadata DB. Operator
      // display comes only from the currently held, matching request.
      if (epoch !== generation) return REQUEST_CLEARED
      const available = message.params?.availableDecisions
      const allow = !Array.isArray(available) || !available.length || available.includes('accept')
      const detail = {
        // RPC ids can be reused after reconnect. Only this live handle may answer.
        requestId: randomUUID(), taskId: task.id, threadId: task.threadId, turnId: task.turnId,
        method: message.method, command: clip(message.params?.command), cwd: clip(message.params?.cwd),
        reason: clip(message.params?.reason), itemId: clip(message.params?.itemId), review: clip(supplied?.review),
        allowOnce: allow && Boolean(supplied?.verified === true || (message.method.includes('commandExecution') && message.params?.command)),
      }
      return new Promise((resolve, reject) => {
        if (pending.has(key)) { reject(new Error('Duplicate live approval request')); return }
        const row = store.listApprovals(task.id).find(row => row.requestId === id)
        if (!row || row.resolved || row.decision) return resolve(REQUEST_CLEARED)
        pending.set(key, { id, detail, resolve, reject, task })
      })
    },
    list(taskId) {
      const task = store.getTask(taskId)
      if (!task || task.serverId !== serverId || !task.turnId) return []
      return store.listApprovals(taskId).filter(row => !row.resolved).map(row => {
        const live = pending.get(keyOf(task, row.requestId))
        if (live && !row.decision && live.task.threadId === task.threadId &&
            ['running','waitingApproval','cancelling'].includes(task.status)) {
          return { ...live.detail, state: 'live' }
        }
        return { requestId: 'history:' + row.requestId, allowOnce: false,
          state: row.decision ? 'awaitingConfirmation' : 'disconnected',
          decision: row.decision, decidedAt: row.decidedAt }
      })
    },
    // Caller must already authenticate and authorize the operator for this
    // exact task. No support for session grants, broader permissions or replay.
    decide(taskId, requestId, decision, operator) {
      if (!['allowOnce', 'deny'].includes(decision)) throw new Error('Unsupported approval decision')
      const entry = [...pending.values()].find(e => e.task.id === taskId && e.detail.requestId === requestId)
      const current = store.getTask(taskId)
      if (!entry || current?.turnId !== entry.task.turnId || current.threadId !== entry.task.threadId ||
          !['running','waitingApproval','cancelling'].includes(current.status)) throw new Error('Approval no longer pending')
      if (decision === 'allowOnce' && !entry.detail.allowOnce) throw new Error('Approval details are not verified')
      const result = store.recordApprovalDecision(taskId, entry.id, decision, operator)
      if (!result.recorded) throw new Error('Approval already decided; do not replay')
      pending.delete(keyOf(entry.task, entry.id))
      entry.resolve({ decision: decision === 'allowOnce' ? 'accept' : 'decline' })
      return { recorded: true }
    },
    notify(message) {
      if (message?.method !== 'serverRequest/resolved') return
      const params = message.params
      if (!params || typeof params.threadId !== 'string' || params.requestId == null) return
      const id = requestKey(params.requestId)
      let task = getMatchingTask(params)
      // Some app-server versions omit turnId on the resolved notice. Only
      // accept an unambiguous request on the exact currently recorded thread.
      if (!task && params.turnId == null) {
        const candidates = store.listActiveTasks(serverId, params.threadId).filter(t => t.turnId &&
          ['running', 'waitingApproval', 'unconfirmed', 'cancelling'].includes(t.status) &&
          store.listApprovals(t.id).some(row => row.requestId === id && !row.resolved))
        if (candidates.length === 1) task = candidates[0]
      }
      if (!task) return
      const prior = store.listApprovals(task.id).find(row => row.requestId === id)
      if (!prior) return
      store.resolveApproval(task.id, task.threadId, task.turnId, id)
      const key = keyOf(task, id), entry = pending.get(key)
      if (entry) {
        pending.delete(key)
        // Already resolved elsewhere; do not send another answer.
        entry.resolve(REQUEST_CLEARED)
      }
    },
    disconnect() {
      generation++
      for (const entry of pending.values()) entry.resolve(REQUEST_CLEARED)
      pending.clear()
    },
  }
}
