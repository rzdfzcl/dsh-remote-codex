import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCodexPrompt, resolveConversation } from '../../src/codex/codex-bridge.js'
import { createThreadStore } from '../../src/codex/codex-threads.js'
import { rememberRemoteTurn } from '../../src/codex/codex-sessions.js'
import assert from 'node:assert/strict'
import { runAppTurn, closeTurnConnections, registerTurnInbox, turnSnapshot } from '../../src/codex/codex-turns.js'
import { resolveCodexPermissions } from '../../src/server/dsh-sync.js'
import { activityRecorder } from '../../src/codex/codex-activity.js'
import { listApprovalRequests, decideApprovalRequest } from '../../src/codex/codex-approvals.js'

function fixture(t, start, extra = {}) {
  t.after(closeTurnConnections)
  const calls = []
  let socket
  const send = (method, params = {}) => socket.onNotification({ method, params: { threadId: 'th', turnId: 't', ...params } })
  const done = () => send('turn/completed', { turn: { id: 't', status: 'completed' } })
  const connect = async (_, options) => {
    socket = options
    return {
      close() {},
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'turn/interrupt') return extra.onInterrupt?.()
        if (method === 'turn/steer') return extra.onSteer?.(params, { send, done })
        if (method === 'thread/read') return extra.onRead?.(params) || { thread: { id: 'th', cwd: '/app', turns: [
          { id: 't', status: 'interrupted' },
        ] } }
        if (method === 'thread/start' || method === 'thread/resume') {
          return extra.onOpen?.(method) || { thread: { id: 'th', cwd: '/app', turns: [] } }
        }
        if (method === 'turn/start') {
          await start({ send, done, socket })
          return { turn: { id: 't', status: 'inProgress' } }
        }
      },
    }
  }
  const run = () => Array.fromAsync(runAppTurn({
    sessionId: 's', target: { serverId: 'server', remotePath: '/app' }, prompt: 'hi',
    connect, onThread() {}, onComplete() {}, ...extra,
  }))
  return { calls, run }
}

test('a thread cannot be resumed into a different or unverified project', async t => {
  for (const cwd of [undefined, '/App', '/other/app', '/app/task']) {
    const { run, calls } = fixture(t, assert.fail, {
      threadId: 'th', onRead: () => ({ thread: { id: 'th', cwd } }),
    })
    await assert.rejects(run(), /workspace mismatch/)
    assert.deepEqual(calls.map(c => c.method), ['thread/read'])
    closeTurnConnections()
  }
})

test('start without a directory requires a matching read before sending the prompt', async t => {
  const { run, calls } = fixture(t, ({ done }) => done(), {
    onOpen: () => ({ thread: { id: 'th' } }),
    onRead: () => ({ thread: { id: 'th', cwd: '/app', turns: [] } }),
  })
  await run()
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'thread/read', 'turn/start', 'thread/unsubscribe'])
})

test('a reconnect with no directory evidence cannot reactivate a mapped thread', async t => {
  const { run, calls } = fixture(t, ({ socket }) => socket.onClose(), {
    target: { serverId: 'server', remotePath: '/app', mappingId: 'grant' },
    onRead: () => ({ thread: { id: 'th', turns: [{ id: 't', status: 'inProgress' }] } }),
  })
  await assert.rejects(run(), /workspace mismatch/)
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'turn/start', 'thread/read'])
  assert.equal(turnSnapshot('s').status, 'unknown')
})

test('a session imported after startup resumes its original thread with only the follow-up', async t => {
  const old = process.env.DSH_HOME
  const home = process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'codex-import-'))
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const target = { serverId: 'server', remotePath: '/app' }
  const threads = createThreadStore()
  const importer = createThreadStore()
  importer.set('s', 'th')
  importer.set('another', 'second')
  await rememberRemoteTurn('s', target, 'th', 'old')
  assert.equal(threads.get('s'), undefined)
  const { threadId } = resolveConversation('s', target, threads)
  const prompt = buildCodexPrompt(['old', 'answer', 'continue'].map((text, i) => ({
    role: i === 1 ? 'assistant' : 'user', content: [{ type: 'text', text }],
  })), Boolean(threadId))
  const { run, calls } = fixture(t, ({ done }) => done(), {
    threadId, prompt, onThread: id => threads.set('s', id),
  })
  await run()
  assert.deepEqual(calls[0], { method: 'thread/read', params: { threadId: 'th', includeTurns: false } })
  assert.equal(calls[1].method, 'thread/resume')
  assert.equal(calls[1].params.threadId, 'th')
  assert.deepEqual(calls[2].params.input, [{ type: 'text', text: 'continue' }])
  assert.equal(createThreadStore().get('another'), 'second')
  assert.equal(threads.get('s'), 'th')
  threads.delete('s')
  assert.equal(resolveConversation('s', target, threads).threadId, 'th')
  assert.equal(resolveConversation('new', target, threads).threadId, undefined)
  assert.throws(() => resolveConversation('s', { ...target, serverId: 'other' }, threads), /binding changed/)
  assert.throws(() => resolveConversation('s', { ...target, remotePath: '/other' }, threads), /directory changed/)
  threads.set('s', 'different')
  assert.throws(() => resolveConversation('s', target, threads), /binding changed/)
})

test('reattaching after unload streams a fast reply without starting another turn', async t => {
  let completed
  const { run, calls } = fixture(t, assert.fail, {
    threadId: 'th', resumeTurnId: 't', idleMs: 1000,
    onRead: () => ({ thread: { id: 'th', cwd: '/app', turns: [{ id: 't', status: 'inProgress' }] } }),
    onSteer(params, { send, done }) {
      assert.equal(params.expectedTurnId, 't')
      send('item/completed', { item: { type: 'agentMessage', id: 'answer', text: 'done' } })
      done()
    },
    onComplete(thread, turn) { completed = [thread, turn] },
  })
  const events = await run()
  assert.deepEqual(events.map(e => e.type), ['item.completed', 'turn.completed'])
  assert.equal(events[0].item.text, 'done')
  assert.deepEqual(completed, ['th', 't'])
  assert.deepEqual(calls.map(c => c.method), ['thread/read', 'thread/resume', 'thread/read', 'turn/steer', 'thread/unsubscribe'])
  assert.deepEqual(calls[1].params, { threadId: 'th' })
})

test('lost steering acknowledgement during reattachment never retries the prompt', async t => {
  const { run, calls } = fixture(t, assert.fail, {
    threadId: 'th', resumeTurnId: 't',
    onRead: () => ({ thread: { id: 'th', cwd: '/app', turns: [{ id: 't', status: 'inProgress' }] } }),
    onSteer() { throw new Error('lost acknowledgement') },
  })
  await assert.rejects(run(), /lost acknowledgement/)
  assert.deepEqual(calls.map(c => c.method), ['thread/read', 'thread/resume', 'thread/read', 'turn/steer', 'thread/unsubscribe'])
})

test('reattaching never submits input to a replacement turn', async t => {
  const { run, calls } = fixture(t, assert.fail, {
    threadId: 'th', resumeTurnId: 't',
    onRead: () => ({ thread: { id: 'th', cwd: '/app', turns: [{ id: 'new', status: 'inProgress' }] } }),
  })
  await assert.rejects(run(), { code: 'TURN_CHANGED' })
  assert.deepEqual(calls.map(c => c.method), ['thread/read', 'thread/resume', 'thread/read', 'thread/unsubscribe'])
})

test('resuming a loaded thread applies the live DSH selection to each turn', async t => {
  const session = { id: 's', preset: 'danger-full-access' }
  const services = {
    agents: new Map([['s', { session }]]),
    permissionPresets: {
      current: s => s.preset,
      resolve: sandbox => ({ sandbox, approval: sandbox === 'danger-full-access' ? 'never' : 'ask' }),
    },
    sessionProjections: { stateOf: () => ({ sandbox: 'read-only', approval: 'ask' }) },
  }
  const read = () => resolveCodexPermissions({ get: k => services[k] }, 's', { sandbox: 'read-only' })
  const permissions = read()
  const { run, calls } = fixture(t, ({ done }) => done(), { threadId: 'th', permissions })
  await run()
  session.preset = 'workspace-write'
  Object.assign(permissions, read())
  await run()
  assert.deepEqual(calls.filter(c => ['thread/resume', 'turn/start'].includes(c.method))
    .map(c => c.params.approvalsReviewer), ['user', 'user', 'user', 'user'])
  const turns = calls.filter(c => c.method === 'turn/start')
  assert.deepEqual(turns.map(c => [c.params.sandboxPolicy, c.params.approvalPolicy]), [
    [{ type: 'dangerFullAccess' }, 'never'],
    [{ type: 'workspaceWrite' }, 'on-request'],
  ])
})

test('early notifications are scoped to the acknowledged turn and item snapshots reconcile', async t => {
  const { run, calls } = fixture(t, ({ send, done }) => {
    for (const other of [{ threadId: 'other' }, { turnId: 'old' }, {}]) {
      send('item/agentMessage/delta', { ...other, itemId: 'msg', delta: 'ok' })
    }
    send('item/completed', { item: { id: 'msg', type: 'agentMessage', text: 'ok!' } })
    send('turn/diff/updated', { diff: '+line' })
    done()
  }, { images: ['/tmp/x'], model: 'm', effort: 'high', permissions: { sandbox: 'read-only' } })
  const events = await run()
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'turn/start', 'thread/unsubscribe'])
  assert.equal(calls[0].params.sandbox, 'read-only')
  assert.deepEqual(calls[1].params.sandboxPolicy, { type: 'readOnly' })
  assert.equal(calls[1].params.input[1].path, '/tmp/x')
  assert.deepEqual(events.filter(e => e.item).map(e => e.item.text), ['ok', 'ok!'])
  assert.equal(events.at(-1).type, 'turn.completed')
  assert.deepEqual(turnSnapshot('s'), { threadId: 'th', turnId: 't', status: 'completed' })
})

test('abort during turn/start interrupts the acknowledged id once', async t => {
  const controller = new AbortController()
  const { run, calls } = fixture(t, () => controller.abort(), { signal: controller.signal })
  await assert.rejects(run(), { name: 'AbortError' })
  assert.deepEqual(calls.at(-3), { method: 'turn/interrupt', params: { threadId: 'th', turnId: 't' } })
  assert.equal(calls.at(-2).method, 'thread/read')
  assert.equal(turnSnapshot('s').status, 'interrupted')
})

test('lost interrupt and unrelated terminal turn leave remote outcome unknown', async t => {
  const controller = new AbortController()
  const { run } = fixture(t, () => controller.abort(), {
    signal: controller.signal,
    onInterrupt() { throw new Error('disconnected') },
    onRead: () => ({ thread: { id: 'th', turns: [
      { id: 'other', status: 'interrupted' }, { id: 't', status: 'inProgress' },
    ] } }),
  })
  await assert.rejects(run(), { name: 'AbortError' })
  assert.equal(turnSnapshot('s').status, 'unknown')
})

test('a turn completing before cancellation stays completed', async t => {
  const controller = new AbortController()
  const { run } = fixture(t, () => controller.abort(), {
    signal: controller.signal,
    onRead: () => ({ thread: { id: 'th', turns: [{ id: 't', status: 'completed' }] } }),
  })
  await assert.rejects(run(), { name: 'AbortError' })
  assert.equal(turnSnapshot('s').status, 'completed')
})

test('ambiguous turn/start failure cannot fall through to exec', async t => {
  const { run } = fixture(t, () => { throw new Error('lost ack') })
  await assert.rejects(run(), /lost ack/)
  assert.equal(turnSnapshot('s').status, 'unknown')
})

test('ordinary turn routes approvals and clears them at completion', async t => {
  const { run } = fixture(t, async ({ socket, done }) => {
    const response = socket.onServerRequest({ method: 'item/commandExecution/requestApproval', id: 3,
      params: { threadId: 'th', turnId: 't', command: 'pwd' } })
    const [approval] = listApprovalRequests('s')
    decideApprovalRequest('s', approval.id, 'accept')
    assert.deepEqual(await response, { decision: 'accept' })
    done()
  })
  await run()
  assert.deepEqual(listApprovalRequests('s'), [])
})

test('resume recovers a missed completion without submitting a second prompt', async t => {
  t.after(closeTurnConnections)
  const methods = []
  const connect = async (_, options) => ({
    close() {},
    async request(method) {
      methods.push(method)
      if (method === 'thread/start') return { thread: { id: 'th' } }
      if (method === 'turn/start') {
        options.onClose()
        return { turn: { id: 't' } }
      }
      if (method === 'thread/resume') return { thread: { id: 'th', turns: [
        { id: 't', status: 'completed', items: [{ id: 'msg', type: 'agentMessage', text: 'recovered' }] },
      ] } }
    },
  })
  const events = await Array.fromAsync(runAppTurn({ sessionId: 's', target: {}, prompt: 'hi',
    connect, onThread() {}, onComplete() {} }))
  assert.equal(events[0].item.text, 'recovered')
  assert.deepEqual(methods, ['thread/start', 'turn/start', 'thread/resume', 'thread/unsubscribe'])
})

test('disconnect after final answer checks the exact saved turn before any server inspection', async t => {
  const item = { id: 'answer', type: 'agentMessage', phase: 'finalAnswer', text: 'done' }
  const { run, calls } = fixture(t, ({ send, socket }) => {
    send('item/completed', { item })
    socket.onClose()
  }, {
    async recoverTerminal(_, threadId, id) {
      assert.deepEqual([threadId, id], ['th', 't'])
      return { id, status: 'completed', items: [item] }
    },
  })
  const events = await run()
  assert.deepEqual(events.map(e => e.type), ['item.completed', 'turn.completed'])
  assert.deepEqual(calls.map(c => c.method), ['thread/start', 'turn/start'])
})

test('a timeout during reconnect recovers a saved result without resubmitting', async t => {
  t.after(closeTurnConnections)
  let connections = 0
  const connect = async (_, options) => {
    if (++connections > 1) throw Object.assign(new Error('inspection timed out'), { code: 'TIMEOUT' })
    return { close() {}, async request(method) {
      if (method === 'thread/start') return { thread: { id: 'th' } }
      if (method === 'turn/start') {
        options.onClose()
        return { turn: { id: 't' } }
      }
    } }
  }
  const run = status => Array.fromAsync(runAppTurn({
    sessionId: 's', target: {}, prompt: 'once', connect, onThread() {},
    onComplete() {},
    async recoverTerminal() { return { id: 't', status, error: { message: 'remote failure' } } },
  }))
  assert.equal((await run('completed')).at(-1).type, 'turn.completed')
  assert.equal(connections, 2)
  connections = 0
  await assert.rejects(run('failed'), /remote failure/)
  assert.equal(connections, 2)
  assert.equal(turnSnapshot('s').status, 'failed')
})

test('two simultaneous threads share a transport and isolate tool output', async t => {
  t.after(closeTurnConnections)
  let count = 0
  const connect = async (_, options) => {
    count++
    return {
      close() {},
      async request(method, { threadId }) {
        if (method === 'thread/resume') return { thread: { id: threadId } }
        if (method === 'turn/start') {
          const send = (method, params) => options.onNotification({ method, params: { threadId, turnId: 't', ...params } })
          send('item/started', { item: { type: 'commandExecution', command: threadId, id: 'cmd' } })
          send('item/commandExecution/outputDelta', { itemId: 'cmd', delta: threadId })
          send('item/completed', { item: { type: 'commandExecution', id: 'cmd', status: 'completed' } })
          send('turn/completed', { turn: { id: 't', status: 'completed' } })
          return { turn: { id: 't' } }
        }
      },
    }
  }
  await Promise.all(['a', 'b'].map(threadId => Array.fromAsync(runAppTurn({
    sessionId: threadId, threadId, target: {}, prompt: 'hi', connect, onThread() {}, onComplete() {},
    activity: {
      itemEvent(item, complete, output) { if (complete) assert.equal(output, threadId) },
      finish() {},
    },
  }))))
  assert.equal(count, 1)
  for (const id of ['a', 'b']) assert.equal(turnSnapshot(id).threadId, id)
})

test('idle timeout interrupts the remote task', async t => {
  const { run, calls } = fixture(t, () => {}, { idleMs: 10 })
  await assert.rejects(run(), /idle timeout/)
  assert.equal(calls.filter(c => c.method === 'turn/interrupt').length, 1)
})

test('only pre-submission unavailability allows fallback', async t => {
  const { run } = fixture(t, () => {}, { connect: async () => { throw new Error('unavailable') } })
  assert.deepEqual(await run(), [])
  const iterator = runAppTurn({ target: {}, sessionId: 's', connect: async () => { throw new Error('offline') } })
  assert.deepEqual(await iterator.next(), { value: false, done: true })
})

test('turn cursors serialize concurrent updates and ignore duplicate completions', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { rememberRemoteTurn, mappedRemoteThread } = await import('../../src/codex/codex-sessions.js')
  const previous = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'dsh-turn-test-'))
  process.env.DSH_HOME = dir
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const target = { serverId: 'server', remotePath: '/app' }
  await rememberRemoteTurn('s', target, 'thread', 'b', true)
  assert.equal(mappedRemoteThread('s').pendingTurnId, 'b')
  assert.deepEqual(mappedRemoteThread('s').knownRemoteTurnIds, [])
  await Promise.all(['a', 'b', 'a'].map(id => rememberRemoteTurn('s', target, 'thread', id)))
  assert.deepEqual(mappedRemoteThread('s').knownRemoteTurnIds, ['a', 'b'])
  assert.equal(mappedRemoteThread('s').pendingTurnId, undefined)
})

test('metadata-only thread snapshots page through full items once per cursor', async () => {
  const { hydrateThread } = await import('../../src/remote/remote-projects.js')
  const cursors = []
  const result = await hydrateThread(async (method, params) => {
    assert.equal(method, 'thread/turns/list')
    assert.equal(params.itemsView, 'full')
    cursors.push(params.cursor)
    return { data: [{ id: params.cursor || 'first' }], nextCursor: 'next' }
  }, 'th', { thread: { id: 'th' } })
  assert.deepEqual(cursors, [undefined, 'next'])
  assert.deepEqual(result.turns.map(t => t.id), ['first', 'next'])
})

test('total deadline applies while items keep arriving', async t => {
  const { run, calls } = fixture(t, ({ send }) => {
    const timer = setInterval(() => send('item/agentMessage/delta', { itemId: 'a', delta: 'x' }), 5)
    t.after(() => clearInterval(timer))
  }, { idleMs: 500, totalMs: 40 })
  await assert.rejects(run(), /total timeout/)
  assert.equal(calls.filter(c => c.method === 'turn/interrupt').length, 1)
})

test('remote error and interruption are distinct terminal states', async t => {
  for (const status of ['failed', 'interrupted']) {
    const { run } = fixture(t, ({ send }) => {
      send('turn/completed', { turn: { id: 't', status, error: { message: 'test failure' } } })
    })
    if (status === 'failed') await assert.rejects(run(), /test failure/)
    else assert.equal((await run()).at(-1).type, 'turn.interrupted')
    assert.equal(turnSnapshot('s').status, status)
    closeTurnConnections()
  }
})

test('closing a paused stream interrupts the turn before unsubscribing', async t => {
  t.after(closeTurnConnections)
  const calls = []
  const controller = new AbortController()
  const connect = async (_, socket) => ({
    close() {},
    async request(method, params) {
      calls.push(method)
      if (method === 'thread/resume' && calls.filter(m => m === 'turn/interrupt').length === 2) {
        return { thread: { id: 'th', turns: [{ id: 'second', status: 'inProgress' }] } }
      }
      if (method.startsWith('thread/')) return { thread: { id: 'th', turns: [] } }
      if (method === 'turn/start') {
        const id = params.input[0].text
        socket.onNotification({ method: 'item/agentMessage/delta', params: {
          threadId: 'th', turnId: id, itemId: 'msg', delta: id,
        } })
        if (id === 'next') socket.onNotification({ method: 'turn/completed', params: {
          threadId: 'th', turn: { id, status: 'completed' },
        } })
        return { turn: { id, status: 'inProgress' } }
      }
      if (method === 'turn/interrupt') {
        socket.onNotification({ method: 'turn/completed', params: {
          threadId: 'th', turn: { id: params.turnId, status: 'interrupted' },
        } })
        return new Promise(() => {}) // lost RPC reply
      }
    },
  })
  const run = options => runAppTurn({ target: {}, sessionId: 's', connect, onThread() {}, onComplete() {}, ...options })
  const first = run({ prompt: 'first' })
  await first.next()
  await first.return()
  assert.equal(turnSnapshot('s').status, 'interrupted')
  const second = run({ prompt: 'second', threadId: 'th', signal: controller.signal })
  await second.next()
  controller.abort()
  const next = run({ prompt: 'next', threadId: 'th' })
  assert.equal((await next.next()).value.item.text, 'next')
  await second.return()
  assert.equal(turnSnapshot('s').status, 'running')
  assert.equal((await Array.fromAsync(next)).at(-1).type, 'turn.completed')
  assert.deepEqual(calls, [
    'thread/start', 'turn/start', 'turn/interrupt', 'thread/unsubscribe',
    'thread/resume', 'turn/start', 'turn/interrupt', 'thread/unsubscribe',
    'thread/resume', 'thread/read', 'turn/start', 'thread/unsubscribe',
  ])
})

for (const reject of [false, true]) {
  test('live inbox ' + (reject ? 'preserves rejected input' : 'forwards text once in order'), async t => {
    const message = id => ({ id, source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
    const inbox = { nextStep: [message('early')], nextTurn: [message('queued')] }
    const recorded = []
    let notify, finish
    const session = {
      id: 's',
      append(type, data) {
        if (type === 'agent/inbox/spliced') inbox.nextStep.splice(data.start, data.removedCount)
        else if (type === 'user/message') recorded.push(data.id)
        notify(session, { type, data })
      },
    }
    const ctx = {
      get: () => new Map([['s', { session, inbox }]]),
      on(name, handler) {
        assert.equal(name, 'session/event')
        notify = handler
        return () => { notify = null }
      },
    }
    const dispose = registerTurnInbox(ctx)
    ctx.on = () => { throw new Error('cannot create effect on inactive context') }
    const { run, calls } = fixture(t, ({ done }) => { finish = done }, {
      ctx, idleMs: 1000,
      onSteer(params) {
        assert.equal(params.expectedTurnId, 't')
        assert.equal(params.threadId, 'th')
        if (reject) {
          finish()
          throw new Error('turn closed')
        }
        if (params.input[0].text === 'early') {
          setImmediate(() => {
            const inserted = [message('one'), message('two'), { ...message('image'), content: [{ type: 'image' }] }]
            inbox.nextStep.push(...inserted)
            notify(session, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted } })
          })
        } else if (params.input[0].text === 'two') finish()
      },
    })
    await run()
    assert.deepEqual(calls.filter(c => c.method === 'turn/steer').map(c => c.params.input[0].text),
      reject ? ['early'] : ['early', 'one', 'two'])
    assert.deepEqual(recorded, reject ? [] : ['early', 'one', 'two'])
    assert.deepEqual(inbox.nextStep.map(m => m.id), reject ? ['early'] : ['image'])
    assert.deepEqual(inbox.nextTurn, [message('queued')])
    dispose()
    assert.equal(notify, null)
  })
}

for (const events of [true, false]) {
  test('busy Enter steers new text and screenshots once ' + (events ? 'on insert' : 'without session events'), async t => {
    const text = (id) => ({ id, source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
    const inbox = { nextStep: [], nextTurn: [text('backlog')] }
    const sent = []
    let listener, done
    const session = {
      id: 's',
      append(type, data) {
        if (type === 'agent/inbox/spliced') {
          assert.equal(data.target, 'next-turn')
          assert.equal(data.start, 1)
          inbox.nextTurn.splice(data.start, data.removedCount)
        } else sent.push(data.id)
      },
    }
    const ctx = {
      get: () => new Map([['s', { session, inbox }]]),
      on(_, fn) { listener = fn; return () => { listener = null } },
    }
    const dispose = registerTurnInbox(ctx)
    const { run, calls } = fixture(t, rpc => {
      done = rpc.done
      setImmediate(() => {
        const screenshot = text('fix')
        screenshot.content.unshift({ type: 'image', attachment: 'ref' })
        const inserted = [screenshot, text('now')]
        inbox.nextTurn.push(...inserted)
        if (events) listener({ id: 's' }, { type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted } })
      })
    }, {
      ctx, idleMs: 2500,
      prepareSteerImages: async refs => {
        assert.deepEqual(refs, ['ref'])
        return [{ type: 'image', url: 'data:image/png;base64,eA==' }]
      },
      onSteer({ input }) {
        if (input[0].text === 'now') done()
      },
    })
    await run()
    assert.deepEqual(calls.filter(c => c.method === 'turn/steer').map(c => c.params.input), [
      [{ type: 'image', url: 'data:image/png;base64,eA==' }, { type: 'text', text: 'fix' }],
      [{ type: 'text', text: 'now' }],
    ])
    assert.deepEqual(inbox.nextTurn, [text('backlog')])
    assert.deepEqual(sent, ['fix', 'now'])
    dispose()
    assert.equal(listener, null)
  })
}

for (const phased of [true, false]) {
  test('progress stays between commands and only the final answer enters the assistant stream, phase=' + phased, async t => {
    const timeline = []
    const activity = activityRecorder({}, data => timeline.push(data.progress ? data.text :
      data.result ? data.result.output.split('\n')[0] : data.args.command))
    const { run } = fixture(t, ({ send, done }) => {
      function message(id, text, phase) {
        const item = { type: 'agentMessage', id, ...(phased ? { phase } : {}) }
        send('item/started', { item })
        send('item/agentMessage/delta', { itemId: id, delta: text })
        send('item/completed', { item: { ...item, text } })
      }
      function command(id) {
        const item = { type: 'commandExecution', id, command: id }
        send('item/started', { item })
        send('item/completed', { item: { ...item, aggregatedOutput: id + ' output', exitCode: 0 } })
      }
      message('m1', 'checking', 'commentary')
      command('first')
      message('m2', 'testing', 'commentary')
      command('second')
      message('m2', 'testing', 'commentary')
      message('m3', 'finished', 'final_answer')
      done()
    }, { activity })
    const events = await run()
    assert.deepEqual(timeline, ['checking', 'first', 'first output', 'testing', 'second', 'second output'])
    assert.deepEqual([...new Set(events.filter(e => e.item).map(e => e.item.text))], ['finished'])
    if (phased) assert.equal(events[0].type, 'item.updated')
  })
}

test('a failed attachment does not block later steering and a moved message is retired once', async t => {
  const bad = { id: 'bad', source: { kind: 'user' }, content: [{ type: 'image', attachment: 'bad' }] }
  const good = { id: 'good', source: { kind: 'user' }, content: [{ type: 'text', text: 'now' }] }
  const inbox = { nextStep: [bad, good], nextTurn: [] }
  const recorded = []
  let finish
  const session = { append(type, data) {
    if (type === 'agent/inbox/spliced') {
      assert.deepEqual(data, { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })
      inbox.nextTurn.splice(data.start, data.removedCount)
    } else recorded.push(data.id)
  } }
  const { run, calls } = fixture(t, ({ done }) => { finish = done }, {
    ctx: { get: () => new Map([['s', { session, inbox }]]) },
    prepareSteerImages: async () => { throw new Error('attachment unavailable') },
    idleMs: 1000,
    onSteer() { inbox.nextTurn.push(inbox.nextStep.pop()); finish() },
  })
  await run()
  assert.equal(calls.filter(c => c.method === 'turn/steer').length, 1)
  assert.deepEqual(inbox.nextStep, [bad])
  assert.deepEqual(inbox.nextTurn, [])
  assert.deepEqual(recorded, ['good'])
})

test('a terminal snapshot alone recovers interleaved progress, command and answer', async t => {
  const timeline = []
  const activity = activityRecorder({}, data => timeline.push(data.text || data.name))
  const { run } = fixture(t, ({ send }) => {
    send('turn/completed', { turn: { id: 't', status: 'completed', items: [
      { type: 'agentMessage', id: 'a', text: 'checking' },
      { type: 'commandExecution', id: 'cmd', command: 'pwd', exitCode: 0 },
      { type: 'agentMessage', id: 'b', text: 'done' },
    ] } })
  }, { activity })
  const events = await run()
  assert.deepEqual(timeline, ['checking', 'bash'])
  assert.equal(events[0].item.text, 'done')
  assert.equal(events.at(-1).type, 'turn.completed')
})
