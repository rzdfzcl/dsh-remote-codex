import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'
import { createHostedApprovalRouter } from '../../src/hosted/hosted-approval-router.js'
import { REQUEST_CLEARED } from '../../src/remote/remote-projects.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-approval-router-'))
  const store = openHostedTaskStore(join(root, 'tasks.sqlite'))
  const task = store.enqueue('request', { projectId: 'repo', serverId: 'remote', workspace: '/repo' })
  const lease = store.claimNext('remote', 1).lease
  store.submissionIntent(task.id, 'thread', lease)
  store.acknowledge(task.id, 'thread', 'turn')
  const router = createHostedApprovalRouter({ store, serverId: 'remote' })
  let closed = false
  const close = () => {
    if (closed) return
    router.disconnect()
    store.close()
    closed = true
  }
  t.after(() => { close(); rmSync(root, { recursive: true, force: true }) })
  const message = {
    method: 'item/commandExecution/requestApproval', id: 5,
    params: { threadId: 'thread', turnId: 'turn', command: 'npm test', cwd: '/repo' },
  }
  return { store, task, router, message, root, close }
}
test('reopening SQLite preserves undecided and decided requests without restoring live handles', async t => {
  const f = fixture(t)
  const answers = [f.router.request(f.message), f.router.request({ ...f.message, id: 6 })]
  await setImmediate()
  const [first, second] = f.router.list(f.task.id)
  f.router.decide(f.task.id, first.requestId, 'allowOnce', 'owner')
  f.router.disconnect()
  assert.deepEqual(await Promise.all(answers), [{ decision: 'accept' }, REQUEST_CLEARED])
  f.close()
  const reopened = openHostedTaskStore(join(f.root, 'tasks.sqlite'))
  try {
    const router = createHostedApprovalRouter({ store: reopened, serverId: 'remote' })
    const rows = router.list(f.task.id)
    assert.deepEqual(rows.map(row => row.state), ['awaitingConfirmation', 'disconnected'])
    assert.ok(rows.every(row => !row.command && !row.allowOnce))
    assert.throws(() => router.decide(f.task.id, second.requestId, 'deny', 'owner'), /no longer pending/)
    router.notify({ method:'serverRequest/resolved', params:{ threadId:'thread', turnId:'turn', requestId:5 } })
    assert.equal(router.list(f.task.id).length, 1)
  } finally { reopened.close() }
})
test('matching approval is held for an explicit one-time decision, then confirmed separately', async t => {
  const f = fixture(t)
  const response = f.router.request(f.message)
  await setImmediate()
  const [pending] = f.router.list(f.task.id)
  assert.equal(pending.command, 'npm test')
  assert.throws(() => f.router.decide(f.task.id, pending.requestId, 'allowForever', 'owner'), /Unsupported/)
  f.router.decide(f.task.id, pending.requestId, 'allowOnce', 'owner')
  assert.deepEqual(await response, { decision: 'accept' })
  assert.equal(f.store.getTask(f.task.id).status, 'waitingApproval')
  await assert.rejects(() => f.router.request(f.message), /do not replay/)
  f.router.notify({ method: 'serverRequest/resolved', params: { threadId: 'thread', turnId: 'turn', requestId: 5 } })
  assert.equal(f.store.getTask(f.task.id).status, 'running')
})

test('disconnect clears pending promises and never replays an earlier decision', async t => {
  const f = fixture(t)
  const response = f.router.request(f.message)
  await setImmediate()
  const [old] = f.router.list(f.task.id)
  f.router.disconnect()
  assert.equal(await response, REQUEST_CLEARED)
  const restarted = createHostedApprovalRouter({ store: f.store, serverId: 'remote' })
  const [history] = restarted.list(f.task.id)
  assert.equal(history.state, 'disconnected')
  assert.equal(history.command, undefined)
  assert.throws(() => restarted.decide(f.task.id, history.requestId, 'deny', 'owner'), /no longer pending/)
  const next = f.router.request(f.message)
  await setImmediate()
  const [fresh] = f.router.list(f.task.id)
  assert.notEqual(fresh.requestId, old.requestId)
  assert.throws(() => f.router.decide(f.task.id, old.requestId, 'allowOnce', 'owner'), /no longer pending/)
  f.router.decide(f.task.id, fresh.requestId, 'deny', 'owner')
  assert.deepEqual(await next, { decision: 'decline' })
  const [waiting] = restarted.list(f.task.id)
  assert.equal(waiting.state, 'awaitingConfirmation')
  assert.equal(waiting.decision, 'deny')
  assert.ok(waiting.decidedAt > 0)
  assert.throws(() => f.router.decide(f.task.id, fresh.requestId, 'allowOnce', 'other'), /no longer pending/)
  await assert.rejects(() => f.router.request(f.message), /do not replay/)
})

test('wrong turn and permission escalation requests are rejected; unverified file approval cannot accept', async t => {
  const f = fixture(t)
  await assert.rejects(() => f.router.request({ ...f.message, params: { ...f.message.params, turnId: 'wrong' } }), /No matching/)
  await assert.rejects(() => f.router.request({ ...f.message, method: 'item/permissions/requestApproval' }), /supported operator flow/)
  const request = f.router.request({ ...f.message, method: 'item/fileChange/requestApproval', id: 'file' })
  await setImmediate()
  const [entry] = f.router.list(f.task.id)
  assert.equal(entry.allowOnce, false)
  assert.throws(() => f.router.decide(f.task.id, entry.requestId, 'allowOnce', 'owner'), /not verified/)
  f.router.decide(f.task.id, entry.requestId, 'deny', 'owner')
  assert.deepEqual(await request, { decision: 'decline' })
})

test('resolved notice lacking turn id only clears exact unique live thread and request', async t => {
  const f = fixture(t)
  const response = f.router.request(f.message)
  await setImmediate()
  f.router.notify({ method: 'serverRequest/resolved', params: { threadId: 'wrong', requestId: 5 } })
  assert.equal(f.router.list(f.task.id).length, 1)
  f.router.notify({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 5 } })
  assert.equal(await response, REQUEST_CLEARED)
  assert.equal(f.store.getTask(f.task.id).status, 'running')
})
