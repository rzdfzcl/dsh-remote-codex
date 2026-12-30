import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { closeAllApprovalBridges, ensureApprovalBridge } from '../../src/codex/codex-approvals.js'

test('closing an approval bridge releases its thread subscription before closing', async t => {
  t.after(closeAllApprovalBridges)
  const calls = []
  let closed = false
  await ensureApprovalBridge('s', {}, 'thread', true, async () => ({
    async request(method, params) {
      calls.push([method, params.threadId])
      return {}
    },
    close() {
      closed = true
    },
  }))
  closeAllApprovalBridges()
  await tick()
  await tick()
  assert.deepEqual(calls, [['thread/resume', 'thread'], ['thread/unsubscribe', 'thread']])
  assert.equal(closed, true)
})
