import test from 'node:test'
import assert from 'node:assert/strict'
import { operateLiveTurn } from './remote-projects.js'

function fixture(status = 'active', turns = [{ id: 't1', status: 'inProgress' }]) {
  const calls = []
  const request = async (method, params) => {
    calls.push([method, params])
    if (method === 'thread/read') return { thread: { id: 'a', status: { type: status }, turns } }
    if (method === 'thread/turns/list') return { data: [{ id: 't2', status: 'inProgress' }] }
    return {}
  }
  return { calls, run: options => operateLiveTurn(request, 'a', options) }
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

test('status is read only', async () => {
  const { calls, run } = fixture()
  assert.equal((await run({ action: 'status' })).turnId, 't1')
  assert.equal(calls.length, 1)
})
