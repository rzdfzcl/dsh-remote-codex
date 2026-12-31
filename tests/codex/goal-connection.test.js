import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { controlCodexThreadGoal } from '../../src/remote/remote-projects.js'
import {
  approvalBridgeStatus, closeAllApprovalBridges, decideApprovalRequest,
  ensureApprovalBridge, listApprovalRequests,
} from '../../src/codex/codex-approvals.js'

function resume(connect) {
  return controlCodexThreadGoal({}, 'thread', 'resume', undefined, activate =>
    ensureApprovalBridge('s', {}, 'thread', true, connect, undefined, activate))
}

const active = { goal: { objective: 'continue', status: 'active', threadId: 'thread' } }

function mountedGoal(t, handler) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(closeAllApprovalBridges)
  const mount = new AbortController()
  const target = { remotePath: '/project', mountSignal: mount.signal }
  const state = { mount, calls: [], connections: 0, closed: 0, cwd: '/project' }
  const connect = async (_, id, options) => {
    state.options = options
    state.connections++
    return {
      close() { state.closed++ },
      async request(method) {
        state.calls.push(method)
        await handler?.(method, state)
        return method === 'thread/goal/set' ? active : { thread: { id, cwd: state.cwd } }
      },
    }
  }
  state.start = () => controlCodexThreadGoal(target, 'thread', 'resume', undefined, activate =>
    ensureApprovalBridge('s', target, 'thread', true, connect, undefined, activate))
  state.ask = () => state.options.onServerRequest({ id: 5, method: 'item/tool/requestUserInput',
    params: { threadId: 'thread', questions: [{ id: 'q', question: 'Scope?' }] } })
  return state
}

test('mount revocation drops pending Goal decisions and closes without awaiting unsubscribe', async t => {
  const s = mountedGoal(t)
  await s.start()
  const answer = s.ask()
  const [card] = listApprovalRequests('s')
  s.mount.abort()
  assert.equal(s.closed, 1)
  assert.deepEqual(listApprovalRequests('s'), [])
  await assert.rejects(answer, /closed/)
  assert.throws(() => decideApprovalRequest('s', card.id, 'answer', { q: 'a' }), { code: 'APPROVAL_NOT_FOUND' })
  await assert.rejects(s.start(), /revoked/i)
  assert.equal(s.connections, 1)
})

test('revocation during Goal retry delay cancels the next connection', async t => {
  const s = mountedGoal(t)
  await s.start()
  s.options.onClose()
  s.mount.abort()
  t.mock.timers.tick(31000)
  await tick()
  assert.equal(s.connections, 1)
  assert.equal(approvalBridgeStatus('s').threadId, '')
})

for (const phase of ['thread/read', 'thread/goal/set']) {
  test('revocation during ' + phase + ' stops subsequent Goal calls', async t => {
    const s = mountedGoal(t, (method, state) => { if (phase === method) state.mount.abort() })
    await assert.rejects(s.start(), /revoked|lost/i)
    assert.equal(s.calls.at(-1), phase)
    assert.equal(s.closed, 1)
  })
}

test('directory change during goal/set prevents resume and reports the applied update', async t => {
  const s = mountedGoal(t, (method, state) => {
    if (method === 'thread/goal/set') state.cwd = '/other'
  })
  await assert.rejects(s.start(), /Goal updated.*Refresh/)
  assert.ok(!s.calls.includes('thread/resume'))
  assert.equal(approvalBridgeStatus('s').threadId, '')
})

test('revocation during approval verification cannot deliver the answer', async t => {
  const s = mountedGoal(t, (method, state) => {
    if (method === 'thread/read' && state.answering) state.mount.abort()
  })
  await s.start()
  const answer = assert.rejects(s.ask(), /closed/)
  const [card] = listApprovalRequests('s')
  s.answering = true
  await assert.rejects(decideApprovalRequest('s', card.id, 'answer', { q: 'a' }), /revoked/i)
  await answer
  assert.equal(s.closed, 1)
})

test('Goal activation and reconnect refuse a different workspace', async t => {
  const s = mountedGoal(t)
  s.cwd = '/Project'
  await assert.rejects(s.start(), /workspace mismatch/)
  assert.ok(!s.calls.includes('thread/goal/set'))
  s.cwd = '/project'
  await s.start()
  s.options.onClose()
  s.cwd = ''
  t.mock.timers.tick(31000)
  await tick()
  assert.equal(s.connections, 3)
  assert.equal(s.calls.filter(m => m === 'thread/resume').length, 1)
  assert.equal(approvalBridgeStatus('s').connected, false)
})

test('Goal decision checks the current directory and can only resolve once', async t => {
  const s = mountedGoal(t)
  await s.start()
  const answer = s.ask()
  const [card] = listApprovalRequests('s')
  const submit = () => decideApprovalRequest('s', card.id, 'answer', { q: 'a' })
  s.cwd = '/other'
  await assert.rejects(submit(), /workspace mismatch/)
  s.cwd = '/project'
  const results = await Promise.allSettled([submit(), submit()])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.deepEqual(await answer, { answers: { q: { answers: ['a'] } } })
})

test('one Goal connection handles immediate questions and reconnects without reactivating', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(closeAllApprovalBridges)
  const modes = [], methods = []
  let answer, disconnect
  const connect = async (_, thread, options) => {
    modes.push(options.existingOnly)
    assert.equal(options.requireCurrent, modes.length === 1)
    disconnect = options.onClose
    return {
      close() {},
      async request(method, params) {
        methods.push(method)
        assert.equal(params.threadId, thread)
        if (method === 'thread/goal/set') {
          assert.equal(params.status, 'active')
          return active
        }
        assert.equal(method, 'thread/resume')
        if (modes.length === 1) {
          answer = options.onServerRequest({ id: 1, method: 'item/tool/requestUserInput',
            params: { threadId: thread, questions: [{ id: 'q', question: 'Scope?' }] } })
        }
        return {}
      },
    }
  }
  assert.equal((await resume(connect)).status, 'active')
  assert.deepEqual(methods, ['thread/goal/set', 'thread/resume'])
  const [card] = listApprovalRequests('s')
  await assert.rejects(resume(connect), { code: 'APPROVAL_BRIDGE_BUSY' })
  decideApprovalRequest('s', card.id, 'answer', { q: 'local' })
  assert.deepEqual(await answer, { answers: { q: { answers: ['local'] } } })
  disconnect()
  t.mock.timers.tick(30001)
  await tick()
  assert.deepEqual(modes, [false, true])
  assert.deepEqual(methods, ['thread/goal/set', 'thread/resume', 'thread/resume'])
  assert.equal(approvalBridgeStatus('s').connected, true)
})

for (const phase of ['thread/goal/set', 'thread/resume']) {
  test('disconnect during ' + phase + ' never replays an ambiguous Goal action', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    t.after(closeAllApprovalBridges)
    const calls = []
    await assert.rejects(resume(async (_, id, options) => ({
      close() {},
      async request(method) {
        calls.push(method)
        if (method === phase) options.onClose()
        return active
      },
    })), { code: 'APPROVAL_BRIDGE_CLOSED' })
    t.mock.timers.tick(120000)
    await tick()
    const expected = phase === 'thread/resume' ? ['thread/goal/set', phase] : [phase]
    // Disposing the failed bridge releases its thread subscription.
    expected.push('thread/unsubscribe')
    assert.deepEqual(calls, expected)
    assert.equal(approvalBridgeStatus('s').threadId, '')
  })
}
