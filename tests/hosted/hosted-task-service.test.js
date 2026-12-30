import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'
import { createHostedTaskService } from '../../src/hosted/hosted-task-service.js'

test('host loop can continue queued work without a DSH client and reattach to recorded turns', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-service-'))
  const file = join(root, 'tasks.sqlite')
  let store = openHostedTaskStore(file)
  const data = { serverId: 'remote', projectId: 'repo', workspace: '/repo' }
  const first = store.enqueue('request-1', data)
  const second = store.enqueue('request-2', data)
  const statuses = new Map()
  const starts = []
  const transport = {
    async prepare(task) { return { threadId: 'thread-' + task.id } },
    async startTurn(task) {
      starts.push(task.id)
      const turnId = 'turn-' + task.id
      statuses.set(turnId, 'inProgress')
      return { threadId: task.threadId, turnId }
    },
    async readTurn(task) {
      return { threadId: task.threadId, turnId: task.turnId, status: statuses.get(task.turnId) }
    },
    async interrupt() { assert.fail('client/service teardown must not interrupt') },
  }
  let service = createHostedTaskService({ store, transport, serverId: 'remote', concurrency: 1, intervalMs: 100 })
  t.after(async () => {
    await service.stop()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const firstTick = await service.tick()
  assert.equal(firstTick.dispatched[0].id, first.id)
  assert.equal(store.getTask(second.id).status, 'queued')
  await service.stop()
  store.close()
  store = openHostedTaskStore(file)
  service = createHostedTaskService({ store, transport, serverId: 'remote', concurrency: 1, intervalMs: 100 })
  assert.equal((await service.tick()).dispatched.length, 0)
  assert.deepEqual(starts, [first.id])
  statuses.set(store.getTask(first.id).turnId, 'completed')
  const secondTick = await service.tick()
  assert.equal(secondTick.dispatched[0].id, second.id)
  assert.deepEqual(starts, [first.id, second.id])
  assert.equal(store.getTask(first.id).status, 'completed')
})

test('ticks coalesce while preparation is in progress', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-coalesce-'))
  const store = openHostedTaskStore(join(root, 'tasks.sqlite'))
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  store.enqueue('req', { serverId: 'remote', projectId: 'repo', workspace: '/repo' })
  let release, prepares = 0
  const gate = new Promise(resolve => { release = resolve })
  const service = createHostedTaskService({
    store, serverId: 'remote', concurrency: 1,
    transport: {
      async prepare() { prepares++; await gate; return { threadId: 'thread' } },
      async startTurn() { return { threadId: 'thread', turnId: 'turn' } },
    },
  })
  const a = service.tick()
  const b = service.tick()
  assert.equal(a, b)
  release()
  await Promise.all([a, b])
  assert.equal(prepares, 1)
})
