import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readCodexThreads } from '../../src/remote/remote-projects.js'

const target = { host: 'mock.invalid', command: 'codex' }

function mockServer(t, respond) {
  const methods = []
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: t.mock.fn(),
  })
  child.stdin.on('data', chunk => {
    const { method, id, params } = JSON.parse(chunk.toString())
    methods.push(method)
    if (!id) return
    const reply = method === 'initialize' ? { result: {} } : respond(method, params, child)
    if (reply) child.stdout.write(JSON.stringify({ id, ...reply }) + '\n')
  })
  const spawn = t.mock.method(childProcess, 'spawn', () => child)
  syncBuiltinESMExports()
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports() })
  return { methods, child }
}

for (const stalled of ['thread/read', 'thread/turns/list', 'thread/goal/get']) {
  test('stdio deadline ends the batch during ' + stalled, { timeout: 2000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const waiting = Promise.withResolvers()
    const { methods, child } = mockServer(t, (method, params) => {
      if (method === stalled) return waiting.resolve()
      if (method === 'thread/read') return { result: { thread: { id: params.threadId, turns: [] } } }
      return { result: { data: [] } }
    })
    const query = readCodexThreads(target, ['first', 'second'], { timeoutMs: 30 })
    await waiting.promise
    const before = methods.slice()
    t.mock.timers.tick(30)
    await assert.rejects(query, /timed out after 30 ms/)
    child.emit('close')
    assert.deepEqual(methods, before)
    assert.equal(child.kill.mock.callCount(), 1)
    assert.ok(child.stdin.writableEnded)
  })
}

for (const failure of ['close', 'pipe']) {
  test('stdio ' + failure + ' ends the batch without sending a Goal query', { timeout: 2000 }, async t => {
    const { methods, child } = mockServer(t, (method, params, proc) => {
      if (failure === 'close') proc.emit('close')
      else proc.stdin.emit('error', new Error('broken pipe'))
    })
    await assert.rejects(readCodexThreads(target, ['first', 'second'], { timeoutMs: 50 }), /exited|broken pipe/)
    assert.deepEqual(methods, ['initialize', 'initialized', 'thread/read'])
    assert.equal(child.kill.mock.callCount(), 1)
  })
}

test('per-thread errors and unsupported Goals still allow later threads to load', async t => {
  mockServer(t, (method, params) => {
    if (method === 'thread/goal/get') return { error: { message: 'unsupported method' } }
    if (params.threadId === 'missing') return { error: { message: 'not found' } }
    return { result: { thread: { id: params.threadId, cwd: '/repo', turns: [{ id: 't', items: [] }] } } }
  })
  const result = await readCodexThreads(target, ['missing', 'present'])
  assert.equal(result.threads[0].id, 'present')
  assert.deepEqual(result.errors, [{ threadId: 'missing', error: 'not found' }])
  assert.equal(result.goalErrors.length, 2)
})
