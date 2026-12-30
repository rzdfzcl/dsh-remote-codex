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
  store.claimNext('remote', 1)
  store.submissionIntent(task.id, 'thread')
  store.acknowledge(task.id, 'thread', 'turn')
  const router = createHostedApprovalRouter({ store, serverId: 'remote' })
  t.after(() => { router.disconnect(); store.close(); rmSync(root, { recursive: true, force: true }) })
  const message = {
    method: 'item/commandExecution/requestApproval', id: 5,
    params: { threadId: 'thread', turnId: 'turn', command: 'npm test', cwd: '/repo' },
  }
  return { store, task, router, message }
}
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
  f.router.disconnect()
  assert.equal(await response, REQUEST_CLEARED)
  assert.equal(f.router.list(f.task.id).length, 0)
  const next = f.router.request(f.message)
  await setImmediate()
  f.router.decide(f.task.id, '5', 'deny', 'owner')
  assert.deepEqual(await next, { decision: 'decline' })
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
