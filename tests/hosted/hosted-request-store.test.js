import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openHostedRequestStore, enqueueHostedRequest } from '../../src/hosted/hosted-request-store.js'
import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'

test('scoped encrypted request survives restart, is idempotent and never stores plaintext input', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-requests-'))
  const path = join(root, 'requests.sqlite')
  const key = randomBytes(32)
  let store = openHostedRequestStore(path, key)
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const task = { requestId: 'req', serverId: 'remote', projectId: 'project' }
  const text = 'unique-test-message-plaintext-312278'
  const payload = { input: [{ type: 'text', text }], model: 'model', effort: 'high' }
  assert.deepEqual(store.put('req', task, payload), { stored: true })
  assert.deepEqual(store.put('req', task, payload), { stored: false })
  for (const name of readdirSync(root)) assert.equal(readFileSync(join(root, name)).includes(Buffer.from(text)), false)
  store.close()
  store = openHostedRequestStore(path, key)
  assert.deepEqual(store.load('req', task), { requestId: 'req', ...payload })
  assert.throws(() => store.load('req', { ...task, projectId: 'other' }), /unavailable/)
  assert.throws(() => store.load('req', { ...task, requestId: 'other' }), /unavailable/)
  assert.throws(() => store.put('req', task, { input: [{ type: 'text', text: 'changed' }] }), /Conflicting/)
  assert.throws(() => store.put('req', { ...task, serverId: 'other' }, payload), /unavailable/)
})

test('wrong encryption key or malformed fields fail closed', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-requests-'))
  const path = join(root, 'requests.sqlite')
  let store = openHostedRequestStore(path, randomBytes(32))
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const scope = { requestId: 'req', serverId: 'remote', projectId: 'project' }
  assert.throws(() => store.put('req', scope, { input: [{ type: 'text', text: 'ok' }], password: 'unexpected' }), /Invalid/)
  store.put('req', scope, { input: [{ type: 'text', text: 'ok' }] })
  store.close()
  store = openHostedRequestStore(path, randomBytes(32))
  assert.throws(() => store.load('req', scope), /authenticated/)
})

test('queue is visible only after authorized input is persisted; retry repairs interrupted enqueue', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-requests-'))
  const requests = openHostedRequestStore(join(root, 'request.sqlite'), randomBytes(32))
  const tasks = openHostedTaskStore(join(root, 'task.sqlite'))
  t.after(() => { requests.close(); tasks.close(); rmSync(root, { recursive: true, force: true }) })
  const meta = { serverId: 'remote', projectId: 'repo', workspace: '/repo' }
  const payload = { input: [{ type: 'text', text: 'hello' }] }
  assert.throws(() => enqueueHostedRequest(tasks, requests, 'invalid', meta, { input: [] }), /Invalid/)
  assert.equal(tasks.listTasks('remote').length, 0)
  assert.throws(() => enqueueHostedRequest({ enqueue() { throw new Error('simulated crash') } }, requests, 'req', meta, payload), /simulated/)
  assert.equal(tasks.listTasks('remote').length, 0)
  const task = enqueueHostedRequest(tasks, requests, 'req', meta, payload)
  assert.equal(task.status, 'queued')
  assert.deepEqual(requests.load('req', task).input, payload.input)
  assert.equal(enqueueHostedRequest(tasks, requests, 'req', meta, payload).id, task.id)
})
