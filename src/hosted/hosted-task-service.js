// Remote-host service loop. This is intentionally independent of the DSH UI
// lifecycle. Supply a trusted transport that owns the app-server connection and
// implements authoritative task preparation, turn start/read and interruption.
// Installation, authentication and the actual remote transport remain separate.
import { createHostedTaskWorker } from './hosted-task-worker.js'

export function createHostedTaskService({ store, transport, serverId, concurrency = 2, intervalMs = 1000, onError = () => {} }) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 128 ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 2147483647 ||
      typeof serverId !== 'string' || !serverId.trim()) throw new Error('Invalid hosted service settings')
  const worker = createHostedTaskWorker(store, transport)
  let running = false, timer, inFlight, generation = 0
  // Prevent overlapping polling iterations on the same service instance.
  // Database transactions also enforce limits across multiple connections.
  const tick = () => {
    if (inFlight) return inFlight
    const work = async () => {
      const recovered = await worker.recover(serverId)
      const dispatched = []
      // Do not spin through an unbounded queue of failing preparation attempts.
      // At most concurrency attempts per tick; the next tick can do more.
      for (let i = 0; i < concurrency; i++) {
        const task = await worker.dispatchOne(serverId, concurrency)
        if (!task) break
        dispatched.push(task)
        if (task.status === 'queued') break // transient pre-submit connection loss; wait for next tick
      }
      return { recovered, dispatched }
    }
    inFlight = work().finally(() => { inFlight = undefined })
    return inFlight
  }
  function schedule(epoch) {
    if (!running || epoch !== generation) return
    timer = setTimeout(async () => {
      try { await tick() }
      catch (error) { try { onError(error) } catch {} }
      finally { schedule(epoch) }
    }, intervalMs)
  }

  return {
    tick,
    // Idempotent and does not mutate an already running remote turn.
    start() {
      if (running) return
      running = true
      const epoch = ++generation
      void tick().catch(error => { try { onError(error) } catch {} }).finally(() => schedule(epoch))
    },
    async stop() {
      running = false
      generation++
      clearTimeout(timer)
      // Let a dispatched request reach its conservative persisted state. Never
      // interrupt remote tasks merely because the service/client is shutting down.
      if (inFlight) await inFlight
    },
    cancel: worker.cancel,
    reconcile: worker.reconcile,
  }
}
