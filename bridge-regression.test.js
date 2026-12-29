import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { buildCodexRemoteScript } from './codex-bridge.js'
import {
  ensureApprovalBridge, touchApprovalBridge, approvalBridgeStatus, closeAllApprovalBridges,
} from './codex-approvals.js'

for (const isWindows of [true, false]) {
  for (const threadId of ['', 'thread']) {
    test(`image arguments end before positional arguments (Windows=${isWindows}, thread=${threadId})`, () => {
      const extraArgs = ['--image', 'a b.png', '--image', 'c.png']
      const script = buildCodexRemoteScript({ isWindows }, 'codex', { threadId, extraArgs })
      const quote = isWindows ? '"' : "'"
      const tail = [...extraArgs, '--', threadId, '-'].filter(Boolean)
      assert.ok(script.endsWith(tail.map(arg => quote + arg + quote).join(' ')), script)
    })
  }
}

for (const inFlight of [true, false]) {
  test(`active goal retries failed observer immediately (inFlight=${inFlight})`, async t => {
    t.after(closeAllApprovalBridges)
    const modes = []
    const probe = Promise.withResolvers()
    ensureApprovalBridge('s', {}, 'thread', true, async (_, id, options) => {
      modes.push(options.existingOnly)
      if (options.existingOnly) return probe.promise
      return { request: async () => ({}), close() {} }
    })
    if (inFlight) touchApprovalBridge('s', 'thread', false)
    probe.reject(new Error('No loaded thread'))
    await tick()
    if (!inFlight) {
      assert.match(approvalBridgeStatus('s').error, /No loaded thread/)
      touchApprovalBridge('s', 'thread', false)
    }
    await tick()
    touchApprovalBridge('s', 'thread', false)
    assert.deepEqual(modes, [true, false])
    assert.equal(approvalBridgeStatus('s').connected, true)
    assert.equal(approvalBridgeStatus('s').error, '')
  })
}
