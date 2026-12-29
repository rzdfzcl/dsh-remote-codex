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
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'turn/start'])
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
  assert.deepEqual(calls.at(-1), { method: 'turn/interrupt', params: { threadId: 'th', turnId: 't' } })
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
