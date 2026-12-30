import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostedTaskView, hostedStatusLabel } from '../../../src/hosted/ui/hosted-task-view.js'

test('expired preparation explains which operation needs review', () => {
  assert.match(hostedStatusLabel('preparing', true, 'environment'), /环境命令/)
  assert.match(hostedStatusLabel('cancelling', true, 'thread'), /远程线程/)
  assert.match(hostedStatusLabel('preparing', true, 'legacy'), /缺少准备记录/)
})

const row = (projectId, status = 'running', sequence = 2) => ({ id: 'task-' + projectId, projectId, status, sequence })

test('events are processed once and cursor survives reconnect; offline never means failure', async () => {
  let offline = false
  const applied = [], durable = new Map()
  const client = {
    async list(id) { if (offline) throw new Error('disconnected'); return [row(id)] },
    async events(id, taskId, cursor) { return [{ sequence: 1 }, { sequence: 2 }].filter(e => e.sequence > cursor) },
  }
  const view = createHostedTaskView({
    client, readCursor: async (_, id) => durable.get(id) || 0,
    async applyEvents(batch) { applied.push(...batch.events); durable.set(batch.taskId, batch.cursor) },
  })
  await view.selectProject('a')
  assert.deepEqual(applied.map(e => e.sequence), [1, 2])
  offline = true
  const offlineView = await view.refresh()
  assert.equal(offlineView.tasks[0].status, 'running')
  assert.equal(offlineView.tasks[0].displayStatus, '连接中断，状态待确认')
  offline = false
  await view.refresh()
  assert.equal(applied.length, 2)
  assert.equal(view.snapshot().tasks[0].displayStatus, '远端运行中')
})

test('failed durable event application never advances cursor; gaps are rejected', async () => {
  let fail = true, gap = false
  const cursors = []
  const view = createHostedTaskView({
    client: {
      async list(id) { return [row(id)] },
      async events(id, taskId, cursor) { cursors.push(cursor); return gap ? [{ sequence: 2 }] : [{ sequence: 1 }, { sequence: 2 }] },
    },
    async applyEvents() { if (fail) throw new Error('disk not available') },
  })
  assert.equal((await view.selectProject('a')).connected, false)
  fail = false
  gap = true
  assert.equal((await view.refresh()).connected, false)
  gap = false
  assert.equal((await view.refresh()).connected, true)
  assert.deepEqual(cursors, [0, 0, 0])
})

test('project switch discards late results; cancellation does not invent terminal status', async () => {
  let resolveOld
  const slow = new Promise(resolve => { resolveOld = resolve })
  let status = 'running'
  const view = createHostedTaskView({
    client: {
      async list(id) { return id === 'old' ? slow : [row(id, status, 0)] },
      async cancel() { status = 'cancelling'; return { status: 'cancelling' } },
    },
    async applyEvents() {},
  })
  const old = view.selectProject('old')
  await view.selectProject('new')
  resolveOld([row('old', 'completed', 0)])
  await old
  assert.equal(view.snapshot().project, 'new')
  assert.equal(view.snapshot().tasks[0].id, 'task-new')
  assert.equal((await view.requestCancel('task-new')).tasks[0].status, 'cancelling')
  assert.equal(hostedStatusLabel('cancelling', true), '已请求取消，等待远端确认')
  await assert.rejects(() => view.requestCancel('task-old'), /no longer selected/)
})
