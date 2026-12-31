// Host-side orchestration. The transport is injected by the authenticated remote
// service. It must prepare a thread without starting a turn, identify request
// payloads by the durable requestId, and return authoritative thread/turn IDs.
// No route here automatically replays a possibly accepted turn/start.
import { preparationLeaseMs } from './hosted-task-store.js'

export function createHostedTaskWorker(store, transport) {
  const active = new Set(['running', 'waitingApproval', 'cancelling', 'unconfirmed'])
  const terminal = new Set(['completed', 'failed', 'cancelled'])
  const validateObservation = (task, observation) => {
    if (!observation || observation.threadId !== task.threadId ||
        observation.turnId !== task.turnId || !task.turnId) {
      throw new Error('Remote turn observation does not match task')
    }
    return observation
  }
  async function reconcile(id) {
    let task = store.getTask(id)
    if (!task) throw new Error('Unknown task')
    if (!active.has(task.status)) return task
    // A missing acknowledgement may only be repaired by the exact authoritative
    // correlation marker of this round. No latest-turn heuristic, no replay.
    if (!task.turnId) {
      if (typeof transport.findSubmittedTurn!=='function'||!task.threadId) return task
      try {
        const found=await transport.findSubmittedTurn(task)
        if(!found||found.threadId!==task.threadId||!found.turnId) return task
        task=store.acknowledge(id,found.threadId,found.turnId,task.requestId)
      } catch { return store.getTask(id) }
    }
    let observation
    try {
      observation = validateObservation(task, await transport.readTurn(task))
    } catch {
      return store.connectionLost(id,task.requestId)
    }
    if (terminal.has(observation.status)) return store.finishTurn(id, task.threadId, task.turnId, observation.status)
    if (observation.status === 'inProgress') {
      const current=store.reconcileActive(id,task.threadId,task.turnId)
      // Cancellation requested while the original submission reply was lost.
      // Deliver once only after identifying the actual active turn.
      if(current.cancelRequested&&store.beginInterrupt(id)){
        try{await transport.interrupt(current)}catch{return store.connectionLost(id,task.requestId)}
        return reconcile(id)
      }
      return current
    }
    return store.connectionLost(id,task.requestId)
  }
  return {
    // Claim exactly one queued task atomically. Preparation may create a thread
    // or workspace but the adapter may not start execution. Once intent is
    // durable, a failed network call is ambiguous and the slot remains held.
    async dispatchOne(serverId, limit) {
      const claim = store.claimNext(serverId, limit)
      if (!claim) return null
      const { lease, ...claimed } = claim
      let task = claimed
      const checkpoint = phase => store.renewPreparation(claim.id, lease, phase)
      const timer = setInterval(() => {
        try { checkpoint() } catch { clearInterval(timer) }
      }, preparationLeaseMs / 3)
      timer.unref()
      try {
        // Uninstrumented adapters may mutate state immediately.
        if (!transport.preparationCheckpoints) checkpoint('adapter')
        const prepared = await transport.prepare(task, checkpoint)
        task = store.getTask(task.id)
        if (task.cancelRequested) return store.finishPreparation(task.id, 'cancelled', lease)
        task = store.submissionIntent(task.id, prepared?.threadId, lease)
      } catch (error) {
        task = store.getTask(task.id)
        if (task.requestId !== claim.requestId || !['preparing','cancelling'].includes(task.status)) return task
        try {
          if (error?.code === 'HOSTED_CONNECTION_UNAVAILABLE' && !task.cancelRequested) return store.requeueBeforeSubmission(task.id, lease)
          return store.finishPreparation(task.id, task.cancelRequested ? 'cancelled' : 'failed', lease)
        } catch (failure) {
          if (failure.code === 'LEASE_LOST') return store.getTask(task.id)
          throw failure
        }
      } finally {
        clearInterval(timer)
      }
      try {
        const result = await transport.startTurn(task)
        if (result?.threadId !== task.threadId || !result.turnId) throw new Error('Missing matching remote acknowledgement')
        return store.acknowledge(task.id, result.threadId, result.turnId,task.requestId)
      } catch {
        return store.connectionLost(task.id,task.requestId)
      }
    },
    reconcile,
    async recover(serverId) {
      const results = []
      for (const task of store.listActiveTasks(serverId)) {
        if (task.status === 'submitting') {
          store.connectionLost(task.id,task.requestId)
          results.push(await reconcile(task.id))
          continue
        }
        if (task.status === 'preparing' || (task.status === 'cancelling' && !task.turnId)) {
          const current = store.recoverPreparation(task.id)
          results.push(current.status === 'cancelling' && !current.preparationReview &&
            store.hasSubmissionIntent(task.id) ? await reconcile(task.id) : current)
        } else if (active.has(task.status)) results.push(await reconcile(task.id))
      }
      return results
    },
    async cancel(id) {
      const task = store.requestCancel(id)
      if (terminal.has(task.status) || !task.turnId) return task
      // Acknowledging an interrupt request is not proof the turn has stopped.
      if (!store.beginInterrupt(id)) return reconcile(id)
      try { await transport.interrupt(task) }
      catch { return store.connectionLost(id,task.requestId) }
      return reconcile(id)
    },
  }
}
