import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'
import { createHostedTaskWorker } from '../../src/hosted/hosted-task-worker.js'
import { createHostedAppServerTransport } from '../../src/hosted/hosted-app-server.js'

function setup(t, adapter = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-worker-'))
  const file = join(root, 'tasks.sqlite')
  let store = openHostedTaskStore(file)
  let calls = []
  const transport = {
    async prepare(task) { calls.push('prepare'); return { threadId: 'thread-' + task.id } },
    async startTurn(task) { calls.push('start'); return { threadId: task.threadId, turnId: 'turn-' + task.id } },
    async readTurn(task) { calls.push('read'); return { threadId: task.threadId, turnId: task.turnId, status: 'inProgress' } },
    async interrupt() { calls.push('interrupt') },
    ...adapter,
  }
  const data = { serverId: 'server', projectId: 'repo', workspace: '/repo' }
  const first = store.enqueue('request-1', data)
  const second = store.enqueue('request-2', data)
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  return {
    first, second, calls, get store() { return store },
    get worker() { return createHostedTaskWorker(store, transport) },
    restart() { store.close(); store = openHostedTaskStore(file); calls.length = 0 },
  }
}

test('worker persists intent before starting, and explicitly reconciles matching turn after restart', async t => {
  let f
  f = setup(t, {
    async startTurn(task) {
      assert.equal(f.store.getTask(task.id).status, 'submitting')
      f.calls.push('start')
      return { threadId: task.threadId, turnId: 'exact-turn' }
    },
  })
  const running = await f.worker.dispatchOne('server', 1)
  assert.equal(running.status, 'running')
  assert.equal(running.turnId, 'exact-turn')
  assert.equal(await f.worker.dispatchOne('server', 1), null)
  f.restart()
  const [recovered] = await f.worker.recover('server')
  assert.equal(recovered.turnId, 'exact-turn')
  assert.deepEqual(f.calls, ['read'])
  assert.equal(f.store.getTask(f.second.id).status, 'queued')
})

test('recovery skips queued and terminal history without listing every task', async t => {
  const f = setup(t)
  f.store.requestCancel(f.first.id)
  t.mock.method(f.store, 'listTasks', () => assert.fail('unexpected history scan'))
  assert.deepEqual(await f.worker.recover('server'), [])
  await f.worker.dispatchOne('server', 1)
  assert.deepEqual((await f.worker.recover('server')).map(task => task.id), [f.second.id])
})

test('failed acknowledgement does not retry on restart or release the slot', async t => {
  const f = setup(t, { async startTurn() { throw new Error('lost reply') } })
  const unknown = await f.worker.dispatchOne('server', 1)
  assert.equal(unknown.status, 'unconfirmed')
  assert.equal(unknown.turnId, null)
  f.restart()
  const [recovered] = await f.worker.recover('server')
  assert.equal(recovered.status, 'unconfirmed')
  assert.deepEqual(f.calls, [])
  assert.equal(await f.worker.dispatchOne('server', 1), null)
})

test('failure preparing a task can free the slot without dispatching a turn', async t => {
  let count = 0
  const f = setup(t, { async prepare() { if (!count++) throw new Error('missing workspace'); return { threadId: 'different' } } })
  assert.equal((await f.worker.dispatchOne('server', 1)).status, 'failed')
  assert.equal((await f.worker.dispatchOne('server', 1)).id, f.second.id)
})

test('interrupt acknowledgement does not free slot before authoritative terminal state', async t => {
  let status = 'inProgress'
  const f = setup(t, { async readTurn(task) { return { threadId: task.threadId, turnId: task.turnId, status } } })
  const task = await f.worker.dispatchOne('server', 1)
  assert.equal((await f.worker.cancel(task.id)).status, 'cancelling')
  assert.equal(await f.worker.dispatchOne('server', 1), null)
  status = 'cancelled'
  assert.equal((await f.worker.reconcile(task.id)).status, 'cancelled')
  assert.equal((await f.worker.dispatchOne('server', 1)).id, f.second.id)
})

test('a mismatched terminal observation cannot release capacity', async t => {
  const f = setup(t, { async readTurn(task) { return { threadId: task.threadId, turnId: 'wrong', status: 'completed' } } })
  const task = await f.worker.dispatchOne('server', 1)
  assert.equal((await f.worker.reconcile(task.id)).status, 'unconfirmed')
  assert.equal(await f.worker.dispatchOne('server', 1), null)
})

test('duplicate interrupt requests are not sent again, including after process restart', async t => {
  const f = setup(t)
  const task = await f.worker.dispatchOne('server', 1)
  await f.worker.cancel(task.id)
  await f.worker.cancel(task.id)
  assert.equal(f.calls.filter(x => x === 'interrupt').length, 1)
  f.restart()
  await f.worker.cancel(task.id)
  assert.equal(f.calls.filter(x => x === 'interrupt').length, 0)
  assert.equal(f.store.getTask(task.id).status, 'cancelling')
})

test('explicit pre-submission connection outage requeues without a turn mutation', async t => {
  const f = setup(t, { preparationCheckpoints: true, async prepare() { throw Object.assign(new Error('unavailable'), { code:'HOSTED_CONNECTION_UNAVAILABLE' }) } })
  const queued = await f.worker.dispatchOne('server', 1)
  assert.equal(queued.status, 'queued')
  assert.equal(f.store.getTask(queued.id).turnId, null)
  assert.deepEqual(f.calls, [])
  assert.equal(f.store.getTask(f.second.id).status,'queued')
})

test('a completed environment survives connection retries and restart but not a new round', async t => {
  const f = setup(t)
  f.store.requestCancel(f.first.id)
  f.store.requestCancel(f.second.id)
  const task = f.store.enqueue('with-env', {
    serverId: 'server', projectId: 'repo', workspace: '/repo', environmentVersion: 'v1',
  })
  let attempts = 0, starts = 0
  const prepared = []
  function worker() {
    const transport = createHostedAppServerTransport({
      loadRequest: requestId => ({ requestId, input: [{ type: 'text', text: 'work' }] }),
      onServerRequest: assert.fail,
      async prepareEnvironment(task) {
        prepared.push(task.requestId)
        return { cacheKey: 'v1' }
      },
      async connect() {
        if (++attempts <= 2) throw new Error('offline')
        return {
          close() {},
          async request(method) {
            if (method === 'turn/start') return { turn: { id: 'turn-' + ++starts } }
            return { thread: { id: 'thread', cwd: '/repo', turns: [] } }
          },
        }
      },
    })
    t.after(() => transport.close())
    return createHostedTaskWorker(f.store, transport)
  }
  assert.equal((await worker().dispatchOne('server', 1)).status, 'queued')
  f.restart()
  const resumed = worker()
  assert.equal((await resumed.dispatchOne('server', 1)).status, 'queued')
  assert.deepEqual(prepared, ['with-env'])
  assert.equal(starts, 0)
  assert.equal((await resumed.dispatchOne('server', 1)).turnId, 'turn-1')
  f.store.finishTurn(task.id, 'thread', 'turn-1', 'completed')
  f.store.appendRound(task.id, 'follow-up')
  assert.equal((await resumed.dispatchOne('server', 1)).turnId, 'turn-2')
  assert.deepEqual(prepared, ['with-env', 'follow-up'])
})

for (const phase of ['adapter', 'environment', 'thread']) {
  test('a connection error during ' + phase + ' cannot replay unverified preparation', async t => {
    const f = setup(t, {
      preparationCheckpoints: phase !== 'adapter',
      async prepare(task, checkpoint) {
        if (phase !== 'adapter') checkpoint(phase)
        throw Object.assign(new Error('offline'), { code: 'HOSTED_CONNECTION_UNAVAILABLE' })
      },
    })
    const review = await f.worker.dispatchOne('server', 1)
    assert.equal(review.preparationReview, phase)
    f.restart()
    assert.deepEqual((await f.worker.recover('server'))[0], review)
    assert.equal(await f.worker.dispatchOne('server', 1), null)
  })
}

test('lost acknowledgement reconciles exact correlated turn after restart without another submission',async t=>{
  let exact=false, status='inProgress'
  const f=setup(t,{
    async startTurn(){throw new Error('reply lost')},
    async findSubmittedTurn(task){return exact?{threadId:task.threadId,turnId:'correlated'}:null},
    async readTurn(task){return {threadId:task.threadId,turnId:task.turnId,status}},
  })
  const task=await f.worker.dispatchOne('server',1)
  assert.equal(task.status,'unconfirmed')
  assert.equal((await f.worker.cancel(task.id)).turnId,null)
  f.restart()
  assert.equal((await f.worker.recover('server'))[0].turnId,null)
  exact=true
  const recovered=(await f.worker.recover('server'))[0]
  assert.equal(recovered.turnId,'correlated')
  assert.equal(recovered.status,'cancelling')
  assert.deepEqual(f.calls,['interrupt'])
  await f.worker.recover('server')
  assert.deepEqual(f.calls,['interrupt'])
  status='cancelled'
  assert.equal((await f.worker.recover('server'))[0].status,'cancelled')
})

test('expired claim before preparation recovers after restart and fences the old worker', async t => {
  const f = setup(t)
  t.mock.method(Date, 'now', () => 1000)
  const stale = f.store.claimNext('server', 1)
  f.restart()
  await f.worker.recover('server')
  assert.equal(f.store.getTask(stale.id).status, 'preparing')
  Date.now.mock.mockImplementation(() => 101000)
  await f.worker.recover('server')
  assert.equal(f.store.getTask(stale.id).status, 'queued')
  const fresh = f.store.claimNext('server', 1)
  assert.throws(() => f.store.submissionIntent(stale.id, 'thread', stale.lease), /lease/)
  assert.throws(() => f.store.finishPreparation(stale.id, 'failed', stale.lease), /lease/)
  assert.throws(() => f.store.requeueBeforeSubmission(stale.id, stale.lease), /lease/)
  f.store.finishPreparation(fresh.id, 'failed', fresh.lease)
  assert.equal((await f.worker.dispatchOne('server', 1)).id, f.second.id)
})

test('renewal extends the deadline and expired cancelled claims never restart', async t => {
  const f = setup(t)
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const { id, lease } = f.store.claimNext('server', 1)
  now += 40000
  f.store.renewPreparation(id, lease)
  now += 40000
  assert.equal((await f.worker.recover('server'))[0].status, 'preparing')
  await f.worker.cancel(id)
  now += 40000
  assert.equal((await f.worker.recover('server'))[0].status, 'cancelled')
  assert.equal((await f.worker.dispatchOne('server', 1)).id, f.second.id)
})

for (const phase of ['environment', 'thread', 'adapter']) {
  test('expired ' + phase + ' preparation requires review and rejects late results', async t => {
    let now = 1000
    t.mock.method(Date, 'now', () => now)
    const pending = Promise.withResolvers()
    const f = setup(t, {
      preparationCheckpoints: phase !== 'adapter',
      async prepare(task, checkpoint) {
        if (phase !== 'adapter') checkpoint(phase)
        return pending.promise
      },
    })
    const dispatch = f.worker.dispatchOne('server', 1)
    now += 61000
    const [review] = await f.worker.recover('server')
    assert.equal(review.preparationReview, phase)
    assert.equal((await f.worker.recover('server'))[0].sequence, review.sequence)
    pending.resolve({ threadId: 'late' })
    assert.deepEqual(await dispatch, review)
    assert.deepEqual(f.calls, [])
    assert.equal(await f.worker.dispatchOne('server', 1), null)
  })
}
