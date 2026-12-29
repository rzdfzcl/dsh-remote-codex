import test from 'node:test'
import assert from 'node:assert/strict'
import { runAppTurn, closeTurnConnections, turnSnapshot } from './codex-turns.js'
import { listApprovalRequests, decideApprovalRequest } from './codex-approvals.js'

function fixture(t, start, extra = {}) {
  t.after(closeTurnConnections)
  const calls = []
  let socket
  const send = (method, params = {}) => socket.onNotification({ method, params: { threadId: 'th', turnId: 't', ...params } })
  const done = () => send('turn/completed', { turn: { id: 't', status: 'completed' } })
  const connect = async (_, options) => {
    socket = options
    return {
      close() {},
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'th', turns: [] } }
        if (method === 'turn/start') {
          await start({ send, done, socket })
          return { turn: { id: 't', status: 'inProgress' } }
        }
      },
    }
  }
  const run = () => Array.fromAsync(runAppTurn({
    sessionId: 's', target: { serverId: 'server', remotePath: '/app' }, prompt: 'hi',
    connect, onThread() {}, onComplete() {}, ...extra,
  }))
  return { calls, run }
}

test('early notifications are scoped to the acknowledged turn and item snapshots reconcile', async t => {
  const { run, calls } = fixture(t, ({ send, done }) => {
    for (const other of [{ threadId: 'other' }, { turnId: 'old' }, {}]) {
      send('item/agentMessage/delta', { ...other, itemId: 'msg', delta: 'ok' })
    }
    send('item/completed', { item: { id: 'msg', type: 'agentMessage', text: 'ok!' } })
    send('turn/diff/updated', { diff: '+line' })
    done()
  }, { images: ['/tmp/x'], model: 'm', effort: 'high', permissions: { sandbox: 'read-only' } })
  const events = await run()
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'turn/start', 'thread/unsubscribe'])
  assert.equal(calls[0].params.sandbox, 'read-only')
  assert.equal(calls[1].params.input[1].path, '/tmp/x')
  assert.deepEqual(events.filter(e => e.item).map(e => e.item.text), ['ok', 'ok!'])
  assert.equal(events.at(-1).type, 'turn.completed')
  assert.equal(turnSnapshot('s').diff, '+line')
})

test('abort during turn/start interrupts the acknowledged id once', async t => {
  const controller = new AbortController()
  const { run, calls } = fixture(t, () => controller.abort(), { signal: controller.signal })
  await assert.rejects(run(), { name: 'AbortError' })
  assert.deepEqual(calls.at(-2), { method: 'turn/interrupt', params: { threadId: 'th', turnId: 't' } })
})

test('ambiguous turn/start failure cannot fall through to exec', async t => {
  const { run } = fixture(t, () => { throw new Error('lost ack') })
  await assert.rejects(run(), /lost ack/)
})

test('ordinary turn routes approvals and clears them at completion', async t => {
  const { run } = fixture(t, async ({ socket, done }) => {
    const response = socket.onServerRequest({ method: 'item/commandExecution/requestApproval', id: 3,
      params: { threadId: 'th', turnId: 't', command: 'pwd' } })
    const [approval] = listApprovalRequests('s')
    decideApprovalRequest('s', approval.id, 'accept')
    assert.deepEqual(await response, { decision: 'accept' })
    done()
  })
  await run()
  assert.deepEqual(listApprovalRequests('s'), [])
})

test('resume recovers a missed completion without submitting a second prompt', async t => {
  t.after(closeTurnConnections)
  const methods = []
  const connect = async (_, options) => ({
    close() {},
    async request(method) {
      methods.push(method)
      if (method === 'thread/start') return { thread: { id: 'th' } }
      if (method === 'turn/start') {
        options.onClose()
        return { turn: { id: 't' } }
      }
      if (method === 'thread/resume') return { thread: { id: 'th', turns: [
        { id: 't', status: 'completed', items: [{ id: 'msg', type: 'agentMessage', text: 'recovered' }] },
      ] } }
    },
  })
  const events = await Array.fromAsync(runAppTurn({ sessionId: 's', target: {}, prompt: 'hi',
    connect, onThread() {}, onComplete() {} }))
  assert.equal(events[0].item.text, 'recovered')
  assert.deepEqual(methods, ['thread/start', 'turn/start', 'thread/resume', 'thread/unsubscribe'])
})

test('two simultaneous threads share a transport and isolate tool output', async t => {
  t.after(closeTurnConnections)
  let count = 0
  const connect = async (_, options) => {
    count++
    return {
      close() {},
      async request(method, { threadId }) {
        if (method === 'thread/resume') return { thread: { id: threadId } }
        if (method === 'turn/start') {
          const send = (method, params) => options.onNotification({ method, params: { threadId, turnId: 't', ...params } })
          send('item/started', { item: { type: 'commandExecution', command: threadId, id: 'cmd' } })
          send('item/commandExecution/outputDelta', { itemId: 'cmd', delta: threadId })
          send('turn/completed', { turn: { id: 't', status: 'completed' } })
          return { turn: { id: 't' } }
        }
      },
    }
  }
  await Promise.all(['a', 'b'].map(threadId => Array.fromAsync(runAppTurn({
    sessionId: threadId, threadId, target: {}, prompt: 'hi', connect, onThread() {}, onComplete() {},
  }))))
  assert.equal(count, 1)
  for (const id of ['a', 'b']) assert.equal(turnSnapshot(id).items[0].output, id)
})

test('idle timeout interrupts the remote task', async t => {
  const { run, calls } = fixture(t, () => {}, { idleMs: 10 })
  await assert.rejects(run(), /idle timeout/)
  assert.equal(calls.filter(c => c.method === 'turn/interrupt').length, 1)
})

test('only pre-submission unavailability allows fallback', async t => {
  const { run } = fixture(t, () => {}, { connect: async () => { throw new Error('unavailable') } })
  assert.deepEqual(await run(), [])
  const iterator = runAppTurn({ target: {}, sessionId: 's', connect: async () => { throw new Error('offline') } })
  assert.deepEqual(await iterator.next(), { value: false, done: true })
})

test('turn cursors serialize concurrent updates and ignore duplicate completions', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { rememberRemoteTurn, mappedRemoteThread } = await import('./codex-sessions.js')
  const previous = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'dsh-turn-test-'))
  process.env.DSH_HOME = dir
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const target = { serverId: 'server', remotePath: '/app' }
  await rememberRemoteTurn('s', target, 'thread', 'b', true)
  assert.equal(mappedRemoteThread('s').pendingTurnId, 'b')
  assert.deepEqual(mappedRemoteThread('s').knownRemoteTurnIds, [])
  await Promise.all(['a', 'b', 'a'].map(id => rememberRemoteTurn('s', target, 'thread', id)))
  assert.deepEqual(mappedRemoteThread('s').knownRemoteTurnIds, ['a', 'b'])
  assert.equal(mappedRemoteThread('s').pendingTurnId, undefined)
})

test('metadata-only thread snapshots page through full items once per cursor', async () => {
  const { hydrateThread } = await import('./remote-projects.js')
  const cursors = []
  const result = await hydrateThread(async (method, params) => {
    assert.equal(method, 'thread/turns/list')
    assert.equal(params.itemsView, 'full')
    cursors.push(params.cursor)
    return { data: [{ id: params.cursor || 'first' }], nextCursor: 'next' }
  }, 'th', { thread: { id: 'th' } })
  assert.deepEqual(cursors, [undefined, 'next'])
  assert.deepEqual(result.turns.map(t => t.id), ['first', 'next'])
})

test('total deadline applies while items keep arriving', async t => {
  const { run, calls } = fixture(t, ({ send }) => {
    const timer = setInterval(() => send('item/agentMessage/delta', { itemId: 'a', delta: 'x' }), 5)
    t.after(() => clearInterval(timer))
  }, { idleMs: 500, totalMs: 40 })
  await assert.rejects(run(), /total timeout/)
  assert.equal(calls.filter(c => c.method === 'turn/interrupt').length, 1)
})

test('remote error and interruption are distinct terminal states', async t => {
  for (const status of ['failed', 'interrupted']) {
    const { run } = fixture(t, ({ send }) => {
      send('turn/completed', { turn: { id: 't', status, error: { message: 'test failure' } } })
    })
    if (status === 'failed') await assert.rejects(run(), /test failure/)
    else assert.equal((await run()).at(-1).type, 'turn.interrupted')
    assert.equal(turnSnapshot('s').status, status)
    closeTurnConnections()
  }
})
