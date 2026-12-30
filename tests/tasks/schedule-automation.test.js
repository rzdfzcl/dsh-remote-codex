import test from 'node:test'
import assert from 'node:assert/strict'
import { registerScheduleAutomation } from '../../src/schedule/automation.js'

function capture() {
  const calls = []
  const ctx = { on(name, listener, options) { calls.push({ name, listener, options }); return () => {} } }
  return { ctx, calls }
}

test('automation task delivery waits for the resolved agent and prepares it in strict mode', async () => {
  const { ctx, calls } = capture()
  assert.equal(calls.length, 0)
  registerScheduleAutomation(ctx, async (agent, options) => { agent.configured = options })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'schedule/resolve-agent')
  assert.deepEqual(calls[0].options, { prepend: true })
  const agent = { id: 'session-a' }
  let nextCalled = false
  const result = await calls[0].listener('session-a', async () => { nextCalled = true; return agent })
  assert.equal(nextCalled, true)
  assert.equal(result, agent)
  assert.deepEqual(agent.configured, { strict: true })
})

test('automation task delivery fails instead of falling back when remote preparation fails', async () => {
  const { ctx, calls } = capture()
  registerScheduleAutomation(ctx, async () => { throw new Error('remote unavailable') })
  const agent = { id: 'session-a' }
  await assert.rejects(
    () => calls[0].listener('session-a', async () => agent),
    /automation task target session-a is unavailable: remote unavailable/,
  )
})

test('automation task delivery does not prepare an agent that could not be resolved', async () => {
  const { ctx, calls } = capture()
  let configured = false
  registerScheduleAutomation(ctx, async () => { configured = true })
  await assert.rejects(
    () => calls[0].listener('session-b', async () => { throw new Error('session missing') }),
    /session missing/,
  )
  assert.equal(configured, false)
})

test('automation task hook validates its inputs', () => {
  assert.throws(() => registerScheduleAutomation(undefined, async () => {}), /Host context/)
  assert.throws(() => registerScheduleAutomation({ on() {} }, undefined), /configurator/)
})
