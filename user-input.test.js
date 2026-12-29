import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ensureApprovalBridge, closeAllApprovalBridges, listApprovalRequests, decideApprovalRequest,
} from './codex-approvals.js'
import { REQUEST_CLEARED, questionText } from './remote-projects.js'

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
