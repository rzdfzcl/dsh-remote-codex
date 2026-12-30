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
