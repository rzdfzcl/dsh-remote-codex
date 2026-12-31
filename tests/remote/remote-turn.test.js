import { steerComposerText } from '../../src/codex/codex-bridge.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { operateLiveTurn } from '../../src/remote/remote-projects.js'

function fixture(status = 'active', turns = [{ id: 't1', status: 'inProgress' }]) {
  const calls = []
  const request = async (method, params) => {
    calls.push([method, params])
    if (method === 'thread/read') return { thread: { id: 'a', status: { type: status }, turns } }
    if (method === 'thread/turns/list') return { data: [{ id: 't2', status: 'inProgress' }] }
    return {}
  }
  return { calls, request, run: options => operateLiveTurn(request, 'a', options) }
}

test('steer sends input once to the observed turn', async () => {
  const { calls, run } = fixture()
  await run({ action: 'steer', turnId: 't1', text: '继续' })
  assert.deepEqual(calls.map(([method]) => method), ['thread/read', 'turn/steer'])
  assert.deepEqual(calls[1][1], { threadId: 'a', expectedTurnId: 't1', input: [{ type: 'text', text: '继续' }] })
})

test('interrupt targets the current turn on metadata-only servers', async () => {
  const { calls, run } = fixture('active', [])
  await run({ action: 'interrupt', turnId: 't2' })
  assert.deepEqual(calls.map(([method]) => method), ['thread/read', 'thread/turns/list', 'turn/interrupt'])
  assert.deepEqual(calls.at(-1)[1], { threadId: 'a', turnId: 't2' })
})

test('reject stale IDs, finished turns, idle threads and empty input before writing', async () => {
  for (const [source, options] of [
    [fixture(), { action: 'interrupt', turnId: 'old' }],
    [fixture(), { action: 'steer', turnId: 'old', text: 'test' }],
    [fixture('active', [{ id: 't1', status: 'completed' }]), { action: 'interrupt', turnId: 't1' }],
    [fixture('idle'), { action: 'interrupt', turnId: 't1' }],
    [fixture(), { action: 'steer', turnId: 't1', text: '  ' }],
  ]) {
    await assert.rejects(source.run(options))
    assert.deepEqual(source.calls.map(([method]) => method), ['thread/read'])
  }
})

test('composer defers steering its own pending turn until subscribed', async () => {
  const { calls, request } = fixture()
  const connect = async () => ({ request, close() {} })
  assert.deepEqual(await steerComposerText({}, 'a', 'continue', undefined, connect, undefined, 't1'),
    { resumeTurnId: 't1' })
  assert.deepEqual(calls.map(([method]) => method), ['thread/read'])
})

test('status is read only', async () => {
  const { calls, run } = fixture()
  assert.equal((await run({ action: 'status' })).turnId, 't1')
  assert.equal(calls.length, 1)
})

test('a missing cwd still permits status but never a bound steer or interrupt', async () => {
  const { calls, run } = fixture()
  assert.equal((await run({ action: 'status', cwd: '/repo' })).turnId, 't1')
  for (const action of ['steer', 'interrupt']) {
    await assert.rejects(run({ action, cwd: '/repo', turnId: 't1', text: 'more' }), /workspace mismatch/)
  }
  assert.deepEqual(calls.map(([method]) => method), ['thread/read', 'thread/read', 'thread/read'])
})

test('composer steers once when active and leaves idle threads to exec', async () => {
  for (const status of ['active', 'idle']) {
    const { calls, request } = fixture(status)
    let closed = false
    const connect = async (_, id, options) => {
      assert.equal(id, 'a')
      assert.equal(options.existingOnly, true)
      return { request, close() { closed = true } }
    }
    const sent = await steerComposerText({}, 'a', 'continue', undefined, connect)
    assert.equal(sent, status === 'active')
    assert.equal(closed, true)
    assert.deepEqual(calls.map(([method]) => method), sent
      ? ['thread/read', 'thread/read', 'turn/steer'] : ['thread/read'])
  }
})

test('composer never retries a changed, cancelled or unacknowledged turn', async () => {
  for (const mode of ['changed', 'cancelled', 'lost']) {
    const { request, calls } = fixture()
    const controller = new AbortController()
    const connect = async () => ({
      async request(method, params) {
        const result = await request(method, params)
        if (calls.length === 2 && mode === 'changed') result.thread.turns[0].id = 'new'
        if (calls.length === 2 && mode === 'cancelled') controller.abort()
        if (method === 'turn/steer') throw Object.assign(new Error('lost'), { code: 'THREAD_UNAVAILABLE' })
        return result
      },
      close() {},
    })
    await assert.rejects(steerComposerText({}, 'a', 'continue', controller.signal, connect),
      mode === 'changed' ? { code: 'TURN_CHANGED' } : mode === 'cancelled' ? { name: 'AbortError' } : /lost/)
    assert.equal(calls.filter(([m]) => m === 'turn/steer').length, mode === 'lost' ? 1 : 0)
  }
})

test('composer does not steer a stale interrupted turn', async () => {
  const { calls, request } = fixture()
  const connect = async () => ({ request, close() {} })
  assert.equal(await steerComposerText({}, 'a', 'continue', undefined, connect, 't1'), false)
  assert.deepEqual(calls.map(([method]) => method), ['thread/read'])
})
