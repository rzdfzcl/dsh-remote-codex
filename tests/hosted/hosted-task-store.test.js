import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-hosted-'))
  const path = join(root, 'tasks.sqlite')
  const stores = new Set()
  const open = options => {
    const store = openHostedTaskStore(path, options)
    stores.add(store)
    return store
  }
  const close = store => { stores.delete(store); store.close() }
  t.after(() => { for (const store of stores) store.close(); rmSync(root, { recursive: true, force: true }) })
  const meta = (serverId = 'server-a') => ({ serverId, projectId: 'repo', workspace: '/srv/repo', branch: 'dsh/task-a', baseSha: 'a'.repeat(40), environmentVersion: '1' })
  return { path, meta, open, close }
}

test('delivery previews cannot cross rounds even with identical changes and destination', t => {
  const { open, meta } = fixture(t)
  const options = { eventKey: Buffer.alloc(32, 1) }
  const store = open(options), other = open(options)
  const { id } = store.enqueue('first', meta())
  function complete(turn) {
    const { lease } = store.claimNext('server-a', 1)
    store.submissionIntent(id, 'thread', lease)
    store.acknowledge(id, 'thread', turn)
    return store.finishTurn(id, 'thread', turn, 'completed')
  }
  const args = ['a'.repeat(64), 'owner', ['file'], { repository: 'org/repo', baseBranch: 'main' }, 'message']
  const first = complete('turn-1')
  const token = store.createDeliveryPreview(id, ...args, first)
  other.appendRound(id, 'second')
  const second = complete('turn-2')
  assert.throws(() => store.consumeDeliveryPreview(id, token, ...args, second), /preview expired or changed/)
  assert.throws(() => store.createDeliveryPreview(id, ...args, first), /preview expired or changed/)
  const current = store.createDeliveryPreview(id, ...args, second)
  assert.throws(() => other.consumeDeliveryPreview(id, current, ...args, first), /preview expired or changed/)
  other.consumeDeliveryPreview(id, current, ...args, second)
  assert.throws(() => store.consumeDeliveryPreview(id, current, ...args, second), /preview expired or changed/)
  other.endDelivery(id, args[0])
})

test('recovery, turn and project queries stay scoped with historical and ambiguous turns', t => {
  const { open, meta } = fixture(t)
  const store = open()
  const first = store.enqueue('first', meta())
  const other = store.enqueue('other', meta('server-b'))
  const second = store.enqueue('second', { ...meta(), projectId: 'second-project' })
  function start(task) {
    const { lease } = store.claimNext(task.serverId, 1)
    store.submissionIntent(task.id, 'thread', lease)
    store.acknowledge(task.id, 'thread', 'turn')
  }
  start(first)
  start(other)
  assert.deepEqual(store.listActiveTasks('server-a').map(t => t.id), [first.id])
  assert.deepEqual(store.listActiveTasks('server-a', 'different'), [])
  store.finishTurn(first.id, 'thread', 'turn', 'completed')
  assert.deepEqual(store.listActiveTasks('server-a'), [])
  assert.equal(store.findTurnTask('server-a', 'thread', 'turn').id, first.id)
  start(second)
  assert.equal(store.findTurnTask('server-a', 'thread', 'turn'), null)
  assert.equal(store.findTurnTask('server-b', 'thread', 'turn').id, other.id)
  assert.deepEqual(store.listActiveTasks('server-a', 'thread').map(t => t.id), [second.id])
  assert.deepEqual(store.listTasks('server-a', 'repo').map(t => t.id), [first.id])
  assert.deepEqual(store.listTasks('server-a', 'second-project').map(t => t.id), [second.id])
  assert.deepEqual(store.listTasks('server-a').map(t => t.id), [first.id, second.id])
})

test('idempotent requests survive restart and conflicting metadata is rejected', t => {
  const { path, meta, open, close } = fixture(t)
  let store = open()
  const one = store.enqueue('request-1', meta())
  assert.equal(one.status, 'queued')
  assert.equal(one.sequence, 1)
  assert.match(one.id, /^[0-9a-f-]{36}$/)
  assert.throws(() => store.enqueue('request-2', { ...meta(), password: 'not stored' }), /Unexpected/)
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  close(store)
  store = open()
  assert.deepEqual(store.enqueue('request-1', meta()), one)
  assert.throws(() => store.enqueue('request-1', meta('server-b')), /Conflicting/)
  assert.equal(store.listTasks('server-a').length, 1)
  assert.equal(store.eventsAfter(one.id).length, 1)
})

test('FIFO and capacity are persistent and shared by separate database connections', t => {
  const { meta, open, close } = fixture(t)
  let a = open()
  const b = open()
  const first = a.enqueue('r1', meta())
  const second = b.enqueue('r2', meta())
  const other = b.enqueue('r3', meta('server-b'))
  const firstClaim = a.claimNext('server-a', 1)
  assert.equal(firstClaim.id, first.id)
  assert.equal(b.claimNext('server-a', 1), null)
  assert.equal(b.claimNext('server-b', 1).id, other.id)
  close(a)
  a = open()
  assert.equal(a.claimNext('server-a', 1), null)
  a.finishPreparation(first.id, 'failed', firstClaim.lease)
  assert.equal(b.claimNext('server-a', 1).id, second.id)
})

test('lost submit acknowledgement is never automatically reclaimed or resubmitted', t => {
  const { meta, open, close } = fixture(t)
  let store = open()
  const task = store.enqueue('r1', meta())
  store.enqueue('r2', meta())
  const lease = store.claimNext('server-a', 1).lease
  store.submissionIntent(task.id, 'thread-1', lease)
  close(store)
  store = open()
  assert.equal(store.getTask(task.id).status, 'submitting')
  assert.equal(store.claimNext('server-a', 1), null)
  assert.throws(() => store.submissionIntent(task.id, 'thread-1', lease), /Unexpected/)
  assert.throws(() => store.finishPreparation(task.id, 'failed', lease))
  store.connectionLost(task.id)
  assert.equal(store.getTask(task.id).status, 'unconfirmed')
  assert.throws(() => store.reconcileActive(task.id, 'thread-1', 'unknown-turn'), /mismatch/)
  assert.throws(() => store.acknowledge(task.id, 'other-thread', 'turn-1'), /mismatch/)
  const verified = store.acknowledge(task.id, 'thread-1', 'turn-1')
  assert.equal(verified.turnId, 'turn-1')
  assert.equal(verified.status, 'running')
})

test('disconnect and cancel hold capacity until a matching terminal update', t => {
  const { meta, open } = fixture(t)
  const store = open()
  const task = store.enqueue('r1', meta())
  const next = store.enqueue('r2', meta())
  const lease = store.claimNext('server-a', 1).lease
  store.submissionIntent(task.id, 'thread-1', lease)
  store.acknowledge(task.id, 'thread-1', 'turn-1')
  store.connectionLost(task.id)
  assert.equal(store.getTask(task.id).connection, 'disconnected')
  assert.equal(store.requestCancel(task.id).status, 'cancelling')
  assert.equal(store.claimNext('server-a', 1), null)
  assert.throws(() => store.finishTurn(task.id, 'thread-1', 'wrong-turn', 'cancelled'), /mismatch/)
  store.reconcileActive(task.id, 'thread-1', 'turn-1')
  assert.equal(store.getTask(task.id).status, 'cancelling')
  const final = store.finishTurn(task.id, 'thread-1', 'turn-1', 'cancelled')
  assert.deepEqual(store.finishTurn(task.id, 'thread-1', 'turn-1', 'cancelled'), final)
  assert.throws(() => store.finishTurn(task.id, 'thread-1', 'turn-1', 'completed'), /Conflicting/)
  assert.equal(store.claimNext('server-a', 1).id, next.id)
})

test('queued cancellation is terminal; imported existing thread can fail during preparation', t => {
  const { meta, open } = fixture(t)
  const store = open()
  const queued = store.enqueue('r1', meta())
  assert.equal(store.requestCancel(queued.id).status, 'cancelled')
  const task = store.enqueue('r2', { ...meta(), threadId: 'existing-thread' })
  const lease = store.claimNext('server-a', 1).lease
  store.requestCancel(task.id)
  assert.throws(() => store.acknowledge(task.id, 'existing-thread', 'unknown'), /Missing submission intent/)
  assert.equal(store.finishPreparation(task.id, 'cancelled', lease).status, 'cancelled')
})

test('approval decisions are idempotent, explicit and survive reconnect', t => {
  const { meta, open, close } = fixture(t)
  let store = open()
  const task = store.enqueue('r1', meta())
  const lease = store.claimNext('server-a', 1).lease
  store.submissionIntent(task.id, 'thread', lease)
  store.acknowledge(task.id, 'thread', 'turn')
  const pending = store.approvalRequested(task.id, 'thread', 'turn', 'approval')
  assert.equal(pending.status, 'waitingApproval')
  assert.deepEqual(store.approvalRequested(task.id, 'thread', 'turn', 'approval'), pending)
  assert.throws(() => store.recordApprovalDecision(task.id, 'approval', 'allowForever', 'owner'), /Unsupported/)
  assert.deepEqual(store.recordApprovalDecision(task.id, 'approval', 'allowOnce', 'owner'), { recorded: true })
  store.connectionLost(task.id)
  close(store)
  store = open()
  assert.deepEqual(store.recordApprovalDecision(task.id, 'approval', 'allowOnce', 'owner'), { recorded: false })
  assert.throws(() => store.recordApprovalDecision(task.id, 'approval', 'deny', 'owner'), /Conflicting/)
  assert.equal(store.reconcileActive(task.id, 'thread', 'turn').status, 'waitingApproval')
  store.approvalRequested(task.id, 'thread', 'turn', 'second')
  assert.equal(store.resolveApproval(task.id, 'thread', 'turn', 'approval').status, 'waitingApproval')
  assert.equal(store.resolveApproval(task.id, 'thread', 'turn', 'second').status, 'running')
  assert.throws(() => store.recordApprovalDecision(task.id, 'approval', 'allowOnce', 'owner'))
})

test('events are append-only and cursor pages are deterministic after restart', t => {
  const { meta, open, close } = fixture(t)
  let store = open()
  const task = store.enqueue('r1', meta())
  const lease = store.claimNext('server-a', 1).lease
  store.submissionIntent(task.id, 'thread', lease)
  store.acknowledge(task.id, 'thread', 'turn')
  store.finishTurn(task.id, 'thread', 'turn', 'completed')
  const first = store.eventsAfter(task.id, 0, 2)
  assert.deepEqual(first.map(e => e.type), ['queued', 'claimed'])
  close(store)
  store = open()
  const remaining = store.eventsAfter(task.id, first.at(-1).sequence)
  assert.deepEqual(remaining.map(e => e.sequence), [3, 4, 5])
  assert.equal(remaining.at(-1).status, 'completed')
  assert.deepEqual(store.eventsAfter(task.id, 0), [...first, ...remaining])
  assert.throws(() => store.eventsAfter(task.id, -1))
})

test('same remote thread cannot be claimed or bound by competing active tasks', t => {
  const { meta, open } = fixture(t)
  const store = open()
  const a = store.enqueue('a', { ...meta(), threadId: 'same' })
  const b = store.enqueue('b', { ...meta(), threadId: 'same' })
  const c = store.enqueue('c', meta())
  const aClaim = store.claimNext('server-a', 3)
  assert.equal(aClaim.id, a.id)
  const cClaim = store.claimNext('server-a', 3)
  assert.equal(cClaim.id, c.id)
  assert.equal(store.claimNext('server-a', 3), null)
  assert.throws(() => store.submissionIntent(c.id, 'same', cClaim.lease), /already assigned/)
  store.submissionIntent(a.id, 'same', aClaim.lease)
  store.acknowledge(a.id, 'same', 'turn')
  store.finishTurn(a.id, 'same', 'turn', 'completed')
  assert.equal(store.claimNext('server-a', 3).id, b.id)
})

test('abrupt worker exit during read-only preparation releases capacity after lease expiry', async t => {
  const { spawnSync } = await import('node:child_process')
  const { path, meta, open } = fixture(t)
  const script = `
    import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'
    import { createHostedTaskWorker } from '../../src/hosted/hosted-task-worker.js'
    const [path, metadata] = process.argv.slice(1)
    const store = openHostedTaskStore(path)
    store.enqueue('request', JSON.parse(metadata))
    Date.now = () => 1000
    await createHostedTaskWorker(store, {
      preparationCheckpoints: true,
      async prepare() { process.exit(9) },
    }).dispatchOne('server-a', 1)
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, path, JSON.stringify(meta())],
    { cwd: new URL('.', import.meta.url), encoding: 'utf8' })
  assert.equal(child.status, 9, child.stderr)
  const store = open()
  const [task] = store.listTasks('server-a')
  assert.equal(task.status, 'preparing')
  assert.equal(store.recoverPreparation(task.id).status, 'queued')
  assert.equal(store.claimNext('server-a', 1).lease.generation, 2)
})

test('durable submit intent survives abrupt host process exit without close', async t => {
  const { spawnSync } = await import('node:child_process')
  const { path, meta, open } = fixture(t)
  const script = `
    import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'
    const [path, metadata] = process.argv.slice(1)
    const store = openHostedTaskStore(path)
    const task = store.enqueue('request', JSON.parse(metadata))
    const lease = store.claimNext('server-a', 1).lease
    store.submissionIntent(task.id, 'thread', lease)
    process.exit(9)
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, path, JSON.stringify(meta())],
    { cwd: new URL('.', import.meta.url), encoding: 'utf8' })
  assert.equal(child.status, 9, child.stderr)
  const store = open()
  const [task] = store.listTasks('server-a')
  assert.equal(task.status, 'submitting')
  assert.equal(task.threadId, 'thread')
  assert.equal(task.turnId, null)
  assert.equal(store.claimNext('server-a', 1), null)
})

test('follow-up preserves task id/worktree/thread, retains prior turn state and does not reuse intent', t => {
  const { meta, open, close } = fixture(t)
  let store = open()
  const task = store.enqueue('first', meta())
  let lease = store.claimNext('server-a', 1).lease
  store.submissionIntent(task.id, 'thread', lease)
  store.acknowledge(task.id, 'thread', 'turn-1')
  store.requestCancel(task.id)
  assert.equal(store.beginInterrupt(task.id), true)
  store.finishTurn(task.id, 'thread', 'turn-1', 'cancelled')
  const follow = store.appendRound(task.id, 'second')
  assert.equal(follow.id, task.id)
  assert.equal(follow.workspace, task.workspace)
  assert.equal(follow.threadId, 'thread')
  assert.equal(follow.turnId, null)
  assert.equal(follow.round, 2)
  assert.equal(follow.cancelRequested, false)
  close(store)
  store = open()
  assert.equal(store.getTaskByRequest('first').id, task.id)
  assert.equal(store.getTaskByRequest('second').id, task.id)
  assert.deepEqual(store.listRounds(task.id).map(r => [r.round,r.status,r.turnId]), [[1,'cancelled','turn-1'],[2,'queued',null]])
  lease = store.claimNext('server-a', 1).lease
  store.submissionIntent(task.id, 'thread', lease)
  assert.throws(()=>store.acknowledge(task.id,'thread','turn-1','first'),/round mismatch/)
  assert.equal(store.connectionLost(task.id,'first').status,'submitting')
  store.acknowledge(task.id, 'thread', 'turn-2','second')
  assert.throws(() => store.finishTurn(task.id,'thread','turn-1','completed'), /mismatch/)
  store.requestCancel(task.id)
  assert.equal(store.beginInterrupt(task.id), true)
  store.finishTurn(task.id,'thread','turn-2','cancelled')
  assert.equal(store.listRounds(task.id).length, 2)
})

test('store migrates original schema without losing queue and event state', async t => {
  const { path, meta, open } = fixture(t)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE hosted_tasks (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, server_id TEXT NOT NULL,
      metadata TEXT NOT NULL, status TEXT NOT NULL, thread_id TEXT, turn_id TEXT,
      connection TEXT NOT NULL DEFAULT 'unknown', cancel_requested INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE hosted_task_events (task_id TEXT, sequence INTEGER, type TEXT, detail TEXT, PRIMARY KEY(task_id,sequence));
  `)
  db.prepare('INSERT INTO hosted_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run('old','req','server-a',JSON.stringify(meta()),'running','thread','turn','connected',0,1)
  db.prepare('INSERT INTO hosted_task_events VALUES(?,?,?,?)').run('old',1,'acknowledged','{}')
  db.prepare('INSERT INTO hosted_tasks VALUES(?,?,?,?,?,?,?,?,?,?)').run('pending','req2','server-a',JSON.stringify(meta()),'preparing',null,null,'unknown',0,0)
  db.close()
  const store = open()
  assert.equal(store.recoverPreparation('pending').preparationReview, 'legacy')
  assert.equal(store.getTask('old').round,1)
  assert.equal(store.listRounds('old')[0].turnId,'turn')
  assert.equal(store.eventsAfter('old').length,1)
  store.finishTurn('old','thread','turn','completed')
  assert.equal(store.appendRound('old','next').round,2)
})
