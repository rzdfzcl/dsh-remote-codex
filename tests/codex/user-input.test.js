import test from 'node:test'
import assert from 'node:assert/strict'
import {
  attachTurnApprovals, ensureApprovalBridge, closeAllApprovalBridges, listApprovalRequests, decideApprovalRequest,
} from '../../src/codex/codex-approvals.js'
import { REQUEST_CLEARED, questionText } from '../../src/remote/remote-projects.js'

const questions = [
  { id: 'scope', question: 'Scope?', options: [{ label: 'All' }, { label: 'One' }] },
  { id: 'path', question: 'Path?', options: null },
]

function fixture(t) {
  let callbacks
  ensureApprovalBridge('session', {}, 'thread', true, async (_, thread, options) => {
    callbacks = options
    return { request: async () => ({}), close() {} }
  })
  t.after(closeAllApprovalBridges)
  assert.equal(callbacks.existingOnly, true)
  return callbacks
}

test('multi-question input remains pending until every answer is valid', async t => {
  const rpc = fixture(t)
  const response = rpc.onServerRequest({
    id: 0, method: 'item/tool/requestUserInput', params: { threadId: 'thread', questions },
  })
  const [card] = listApprovalRequests('session')
  assert.equal(card.kind, 'userInput')
  assert.deepEqual(card.questions, questions)
  const submit = answers => decideApprovalRequest('session', card.id, 'answer', answers)
  for (const answers of [{ scope: 'All' }, { scope: 'invalid', path: '/' }]) {
    assert.throws(() => submit(answers), { code: 'APPROVAL_INVALID_DECISION' })
  }
  submit({ scope: 'All', path: '/' })
  assert.deepEqual(await response, { answers: { scope: { answers: ['All'] }, path: { answers: ['/'] } } })
  assert.throws(() => submit({}), { code: 'APPROVAL_NOT_FOUND' })
})

test('remote resolution clears only the matching question without sending another reply', async t => {
  const rpc = fixture(t)
  const response = rpc.onServerRequest({ id: 7, method: 'tool/requestUserInput', params: { questions } })
  const resolve = requestId => rpc.onNotification({
    method: 'serverRequest/resolved', params: { threadId: 'thread', requestId },
  })
  resolve(8)
  assert.equal(listApprovalRequests('session').length, 1)
  resolve(7)
  assert.deepEqual(listApprovalRequests('session'), [])
  assert.equal(await response, REQUEST_CLEARED)
})

test('CLI and history show questions but omit unrelated tool arguments', () => {
  assert.equal(questionText({ type: 'request_user_input', questions }), 'Scope?\n- All\n- One\n\nPath?')
  const args = JSON.stringify({ questions: [{ title: 'Scope?', options: ['All'] }] })
  assert.equal(questionText({ name: 'request_user_input_async', arguments: args }), 'Scope?\n- All')
  assert.equal(questionText({ name: 'exec', arguments: args }), '')
})

function nativeFixture(t, services) {
  const agent = { id: 's', session: {} }
  const ctx = { get: key => key === 'agents' ? { get: id => id === agent.id ? agent : null } : services[key] }
  const bridge = attachTurnApprovals('s', 'th', async () => ({}), ctx)
  t.after(() => bridge.close())
  const request = (method, params, id = 1) => bridge.request({
    id, method: 'item/' + method, params: { threadId: 'th', turnId: 'turn', ...params },
  })
  return { bridge, agent, request, cards: () => listApprovalRequests('s') }
}

test('native approval routes one-time command and turn permissions, never escalating scope', async t => {
  const calls = []
  const replies = ['allowed-once', 'rejected', 'allowed-once', 'cancelled']
  const { agent, request, cards } = nativeFixture(t, {
    approval: { async request(req) { calls.push(req); return replies.shift() } },
  })
  const command = () => request('commandExecution/requestApproval', { command: 'npm test', cwd: '/repo' })
  const first = command()
  assert.deepEqual(cards(), [])
  assert.deepEqual(await first, { decision: 'accept' })
  assert.equal(calls[0].agent, agent)
  assert.match(calls[0].reason, /npm test.*repo/)
  assert.deepEqual(await command(), { decision: 'decline' })
  const permissions = { network: { enabled: true } }
  assert.deepEqual(await request('permissions/requestApproval', { permissions }), { permissions, scope: 'turn' })
  assert.deepEqual(await command(), { decision: 'cancel' })
  assert.deepEqual(cards(), [])
})

test('native answers are matched by question id and protocol-only fields stay out of DSH', async t => {
  let sent
  const { request, cards } = nativeFixture(t, {
    userQuestions: { async ask(req) {
      sent = req.questions
      return { answers: [{ id: 'path', selected: [], custom: '/tmp' }, { id: 'scope', selected: ['One'] }] }
    } },
  })
  const reply = await request('tool/requestUserInput', {
    questions: questions.map(q => ({ ...q, intent: { kind: 'plan-review' } })),
  })
  assert.equal(sent[0].intent, undefined)
  assert.deepEqual(reply, { answers: { scope: { answers: ['One'] }, path: { answers: ['/tmp'] } } })
  assert.deepEqual(cards(), [])
})

test('unsupported decisions, secret input, invalid answers and unavailable services keep one fallback', async t => {
  let calls = 0
  const { request, cards } = nativeFixture(t, {
    approval: { async request() { calls++; return 'unavailable' } },
    userQuestions: { async ask() { calls++; return { answers: [] } } },
  })
  for (const extended of [true, false]) {
    const result = request('commandExecution/requestApproval', {
      command: 'pwd', ...(extended ? { availableDecisions: ['accept', 'acceptForSession', 'decline'] } : {}),
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(cards().length, 1)
    decideApprovalRequest('s', cards()[0].id, 'decline')
    assert.deepEqual(await result, { decision: 'decline' })
  }
  for (const isSecret of [true, false]) {
    const result = request('tool/requestUserInput', { questions: [{ id: 'x', question: 'Value?', isSecret }] })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(cards().length, 1)
    decideApprovalRequest('s', cards()[0].id, 'answer', { x: 'value' })
    await result
  }
  assert.equal(calls, 2)
})

test('remote resolution and disconnect abort native prompts and discard late responses', async t => {
  const waits = []
  const { request, bridge, cards } = nativeFixture(t, {
    approval: { request: ({ signal }) => new Promise(resolve => waits.push({ signal, resolve })) },
  })
  const ask = id => request('commandExecution/requestApproval', { command: 'pwd' }, id)
  const first = ask(0)
  const second = ask(1)
  bridge.notify({ method: 'serverRequest/resolved', params: { threadId: 'th', requestId: 0 } })
  assert.equal(await first, REQUEST_CLEARED)
  assert.equal(waits[0].signal.aborted, true)
  assert.equal(waits[1].signal.aborted, false)
  bridge.close()
  await assert.rejects(second, /closed/)
  assert.equal(waits[1].signal.aborted, true)
  for (const w of waits) w.resolve('allowed-once')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(cards(), [])
})
