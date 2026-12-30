import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { openHostedTaskHost } from '../../src/hosted/hosted-task-host.js'

const owner = { account: 'owner' }, outsider = { account: 'other' }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-'))
  let host
  let callbacks, resolved = 0, turns = 0, turnStatus = 'inProgress'
  const calls = []
  const key = randomBytes(32)
  const open = () => openHostedTaskHost({
    root, key, serverId: 'remote',
    async authorize(context, capability) {
      return context?.account === 'owner' && capability.projectId === 'mine' ? 'owner' : null
    },
    async resolveWorkspace({ projectId }) { resolved++; return { cwd: '/repo/' + projectId } },
    async connect(port, opts) {
      callbacks = opts
      return {
        close() { opts.onClose() },
        async request(method, args) {
          calls.push({ method, args })
          if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: args.threadId || 'thread', cwd: '/repo/mine' } }
          if (method === 'turn/start') { turns++; turnStatus = 'inProgress'; return { turn: { id: turns === 1 ? 'turn' : 'turn-' + turns } } }
          if (method === 'thread/read') return { thread: { id: 'thread', cwd: '/repo/mine', turns: [{ id: turns <= 1 ? 'turn' : 'turn-' + turns, status: turnStatus }] } }
          if (method === 'turn/interrupt') return {}
          throw new Error('Unexpected method')
        },
      }
    },
  })
  host = open()
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true }) })
  return {
    get host() { return host }, calls, get resolved() { return resolved }, get callbacks() { return callbacks }, setStatus(status) { turnStatus = status },
    async restart() { await host.close(); host = open() },
  }
}

test('scoped host API persists payload, protects workspace and continues after service restart', async t => {
  const f = fixture(t)
  const payload = { input: [{ type: 'text', text: 'authorized task' }] }
  await assert.rejects(() => f.host.api.enqueue(outsider, 'mine', 'bad', payload), /denied/)
  await assert.rejects(() => f.host.api.enqueue(owner, 'other', 'bad', payload), /denied/)
  assert.equal(f.resolved, 0)
  const task = await f.host.api.enqueue(owner, 'mine', 'req', payload)
  assert.equal(task.workspace, '/repo/mine')
  assert.equal((await f.host.api.enqueue(owner, 'mine', 'req', payload)).id, task.id)
  assert.equal(f.resolved, 1)
  await assert.rejects(() => f.host.api.read(outsider, 'mine', task.id), /denied/)
  await assert.rejects(() => f.host.api.events(owner, 'other', task.id, 0, 100), /denied/)
  await assert.rejects(() => f.host.api.cancel(outsider, 'mine', task.id), /denied/)
  const [running] = (await f.host.tick()).dispatched
  assert.equal(running.status, 'running')
  assert.equal(f.calls.find(c => c.method === 'turn/start').args.input[0].text, 'authorized task')
  await f.restart()
  assert.equal((await f.host.api.read(owner, 'mine', task.id)).turnId, 'turn')
  await f.host.tick()
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1)
  assert.equal((await f.host.api.list(owner, 'mine')).length, 1)
})

test('only an authorized operator can decide an exact pending approval', async t => {
  const f = fixture(t)
  const task = await f.host.api.enqueue(owner, 'mine', 'req', { input: [{ type: 'text', text: 'hi' }] })
  await f.host.tick()
  const response = f.callbacks.onServerRequest({
    id: 1, method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread', turnId: 'turn', command: 'npm test' },
  })
  await setImmediate()
  const [approval] = await f.host.api.approvals(owner, 'mine', task.id)
  await assert.rejects(() => f.host.api.approvals(outsider, 'mine', task.id), /denied/)
  await assert.rejects(() => f.host.api.decideApproval(outsider, 'mine', task.id, approval.requestId, 'allowOnce'), /denied/)
  await f.host.api.decideApproval(owner, 'mine', task.id, approval.requestId, 'allowOnce')
  assert.deepEqual(await response, { decision: 'accept' })
  assert.equal((await f.host.api.read(owner, 'mine', task.id)).status, 'waitingApproval')
  f.callbacks.onNotification({ method: 'serverRequest/resolved', params: { threadId: 'thread', turnId: 'turn', requestId: 1 } })
  assert.equal((await f.host.api.read(owner, 'mine', task.id)).status, 'running')
})

test('same hosted task can append a follow-up round without creating a second workspace/thread', async t => {
  const f = fixture(t)
  const first = await f.host.api.enqueue(owner, 'mine', 'first', { input: [{ type: 'text', text: 'first' }] })
  await f.host.tick()
  await assert.rejects(() => f.host.api.continueTask(owner,'mine',first.id,'too-early',{input:[{type:'text',text:'not yet'}]}), /follow-up/)
  f.setStatus('completed')
  await f.host.tick()
  assert.equal((await f.host.api.read(owner,'mine',first.id)).status,'completed')
  const next = await f.host.api.continueTask(owner,'mine',first.id,'second',{input:[{type:'text',text:'follow up'}]})
  assert.equal(next.id,first.id)
  assert.equal(next.round,2)
  assert.equal(next.threadId,'thread')
  await f.host.tick()
  const rounds = await f.host.api.rounds(owner,'mine',first.id)
  assert.deepEqual(rounds.map(r=>[r.round,r.status,r.turnId]),[[1,'completed','turn'],[2,'running','turn-2']])
  assert.equal(f.calls.filter(c=>c.method==='thread/start').length,1)
  assert.equal(f.resolved,1)
  assert.equal(f.calls.filter(c=>c.method==='turn/start').at(-1).args.input[0].text,'follow up')
})
