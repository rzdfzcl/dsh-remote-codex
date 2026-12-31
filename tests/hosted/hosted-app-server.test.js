import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostedAppServerTransport, hostedClientMessageId } from '../../src/hosted/hosted-app-server.js'
import { openHostedAppServerConnection } from '../../src/remote/remote-projects.js'

function fixture(overrides = {}) {
  const calls = []
  const connections = []
  let threadStatus = 'idle', turnStatus = 'inProgress', threadCwd = '/repo'
  const transport = createHostedAppServerTransport({
    loadRequest: requestId => ({ requestId, model: 'model', effort: 'high', input: [{ type: 'text', text: 'authorized input' }] }),
    onServerRequest() { throw new Error('Test requires manual approval') },
    async connect(port, callbacks) {
      const conn = {
        close() { callbacks.onClose() },
        async request(method, args) {
          calls.push({ method, args })
          if (method === 'thread/start' || method === 'thread/resume') {
            return { thread: { id: args.threadId || 'thread', cwd: threadCwd, status: { type: threadStatus } } }
          }
          if (method === 'turn/start') return { turn: { id: 'turn' } }
          if (method === 'thread/read') return { thread: { id: args.threadId, cwd: threadCwd, status: { type: threadStatus }, turns: [{ id: 'old', status: 'completed' }, { id: 'turn', status: turnStatus }] } }
          if (method === 'turn/interrupt') return {}
          throw new Error('Unknown method')
        },
      }
      connections.push(conn)
      return conn
    },
    ...overrides,
  })
  const task = { id: 'task', requestId: 'request', workspace: '/repo' }
  return { transport, task, calls, connections, setThreadStatus: s => { threadStatus = s }, setTurnStatus: s => { turnStatus = s }, setThreadCwd: s => { threadCwd = s } }
}

test('hosted transport starts exactly one prepared turn and uses matching request input', async t => {
  const f = fixture()
  t.after(() => f.transport.close())
  const identity = await f.transport.prepare(f.task)
  const task = { ...f.task, ...identity }
  assert.deepEqual(await f.transport.startTurn(task), { threadId: 'thread', turnId: 'turn' })
  assert.deepEqual(f.calls.map(x => x.method), ['thread/start', 'turn/start'])
  assert.deepEqual(f.calls[1].args.input, [{ type: 'text', text: 'authorized input' }])
  assert.equal(f.calls[1].args.model,'model')
  assert.match(f.calls[1].args.clientUserMessageId,/^[0-9a-f-]{36}$/)
  await assert.rejects(() => f.transport.startTurn(task), /no longer connected/)
})

test('on reconnect the transport only resumes and reads the exact recorded turn', async t => {
  const f = fixture()
  t.after(() => f.transport.close())
  const task = { ...f.task, ...await f.transport.prepare(f.task) }
  Object.assign(task, await f.transport.startTurn(task))
  f.connections[0].close()
  f.setThreadStatus('active')
  assert.equal((await f.transport.readTurn(task)).status, 'inProgress')
  assert.deepEqual(f.calls.map(x => x.method), ['thread/start', 'turn/start', 'thread/read', 'thread/resume', 'thread/read'])
  assert.equal((await f.transport.readTurn({ ...task, turnId: 'unknown' })).status, 'unknown')
  f.setTurnStatus('interrupted')
  assert.equal((await f.transport.readTurn({...task,cancelRequested:true})).status, 'cancelled')
  await f.transport.interrupt(task)
  assert.deepEqual(f.calls.at(-1), { method: 'turn/interrupt', args: { threadId: 'thread', turnId: 'turn' } })
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1)
})

test('one early interrupted snapshot cannot finalize a new turn or replay its input',async t=>{
  let time=0
  const f=fixture({now:()=>time})
  t.after(()=>f.transport.close())
  const task={...f.task,...await f.transport.prepare(f.task)}
  Object.assign(task,await f.transport.startTurn(task))
  const read=async()=>(await f.transport.readTurn(task)).status
  f.setTurnStatus('interrupted')
  assert.equal(await read(),'unknown')
  time=500
  assert.equal(await read(),'unknown')
  f.setTurnStatus('inProgress')
  assert.equal(await read(),'inProgress')
  time=2000
  f.setTurnStatus('interrupted')
  assert.equal(await read(),'unknown')
  time=3600
  assert.equal(await read(),'cancelled')
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1)
})

test('ambiguous or busy preparation cannot send a turn or open a different thread', async t => {
  const f = fixture()
  t.after(() => f.transport.close())
  f.setThreadStatus('active')
  await assert.rejects(() => f.transport.prepare({ ...f.task, threadId: 'existing' }), /already active/)
  assert.deepEqual(f.calls.map(c => c.method), ['thread/read'])
  assert.equal(f.calls[0].args.threadId, 'existing')
})

test('transport requires trusted loader, exact request id, approval handler and loopback port', async () => {
  assert.throws(() => createHostedAppServerTransport(), /required/)
  const f = fixture({ loadRequest: () => ({ requestId: 'wrong', input: [{ type: 'text', text: 'not authorized' }] }) })
  await assert.rejects(() => f.transport.prepare(f.task), /unavailable/)
  assert.equal(f.connections.length, 0)
  await assert.rejects(() => openHostedAppServerConnection('example.com'), /Invalid loopback/)
  await f.transport.close()
})

test('a missing directory must be confirmed before a hosted turn or resume', async t => {
  const f = fixture()
  t.after(() => f.transport.close())
  f.setThreadCwd(undefined)
  await assert.rejects(f.transport.prepare(f.task), /workspace mismatch/)
  await assert.rejects(f.transport.prepare({ ...f.task, threadId: 'existing' }), /workspace mismatch/)
  assert.deepEqual(f.calls.map(c => c.method), ['thread/start', 'thread/read', 'thread/read'])
})

test('a hosted start can recover the original Windows directory by a read-only lookup', async t => {
  const calls = []
  const f = fixture({ async connect() {
    return { close() {}, async request(method) {
      calls.push(method)
      if (method === 'thread/start') return { thread: { id: 'thread' } }
      if (method === 'thread/read') return { thread: { id: 'thread', cwd: '//?/C:/WORK/repo/', turns: [] } }
      throw new Error('Unexpected write')
    } }
  } })
  t.after(() => f.transport.close())
  assert.deepEqual(await f.transport.prepare({ ...f.task, workspace: 'c:/work/repo' }), { threadId: 'thread' })
  assert.deepEqual(calls, ['thread/start', 'thread/read'])
})

test('a prepared request cannot start a different round or workspace', async t => {
  for (const change of [{ requestId: 'other' }, { workspace: '/other' }]) {
    const f = fixture()
    t.after(() => f.transport.close())
    const identity = await f.transport.prepare(f.task)
    await assert.rejects(f.transport.startTurn({ ...f.task, ...identity, ...change }), /no longer connected/)
    assert.deepEqual(f.calls.map(c => c.method), ['thread/start'])
  }
})

for (const scenario of ['last', 'duplicate', 'cycle', 'offline', 'wrongThread', 'malformed']) {
  test('hosted metadata-only recovery: ' + scenario, async t => {
    const task = { id: 'task', requestId: 'req', workspace: '/repo', threadId: 'thread' }
    const marker = { type: 'userMessage', clientId: hostedClientMessageId(task) }
    const calls = []
    const f = fixture({ async connect() {
      return { close() {}, async request(method, params) {
        calls.push(method)
        if (method === 'thread/read') return { thread: { id: 'thread', cwd: '/repo' } }
        assert.equal(method, 'thread/turns/list')
        assert.equal(params.threadId, 'thread')
        assert.equal(params.itemsView, 'full')
        if (!params.cursor) return { data: [{ id: 'first', items: scenario === 'last' ? [] : [marker] }], nextCursor: 'more' }
        assert.equal(params.cursor, 'more')
        if (scenario === 'offline') throw new Error('disconnected')
        if (scenario === 'malformed') return { data: null }
        if (scenario === 'wrongThread') return { threadId: 'elsewhere', data: [] }
        if (scenario === 'cycle') return { data: [], nextCursor: 'more' }
        return { data: [{ id: 'last', items: [marker] }] }
      } }
    } })
    t.after(() => f.transport.close())
    const pending = f.transport.findSubmittedTurn(task)
    if (scenario === 'last') assert.deepEqual(await pending, { threadId: 'thread', turnId: 'last' })
    else if (scenario === 'duplicate') assert.equal(await pending, null)
    else await assert.rejects(pending, /history|disconnected/)
    assert.deepEqual(calls, ['thread/read', 'thread/turns/list', 'thread/turns/list'])
  })
}

test('a hosted subscription rechecks its workspace before an interrupt', async t => {
  const f = fixture()
  t.after(() => f.transport.close())
  const task = { ...f.task, ...await f.transport.prepare(f.task) }
  Object.assign(task, await f.transport.startTurn(task))
  f.setThreadCwd('/other')
  await assert.rejects(f.transport.interrupt(task), /workspace mismatch/)
  assert.equal(f.calls.at(-1).method, 'thread/read')
  assert.ok(!f.calls.some(c => c.method === 'turn/interrupt'))
})

test('a known hosted turn must be unique across all pages before completion', async t => {
  let duplicate = false
  const turn = { id: 'original', status: 'completed', items: [] }
  const f = fixture({ async connect() {
    return { close() {}, async request(method, params) {
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id: 'th', cwd: '/repo' } }
      assert.equal(method, 'thread/turns/list')
      if (params.cursor) return { data: [turn] }
      return { data: duplicate ? [turn] : [{ id: 'old' }], nextCursor: 'more' }
    } }
  } })
  t.after(() => f.transport.close())
  const task = { ...f.task, threadId: 'th', turnId: 'original' }
  assert.equal((await f.transport.readTurn(task)).status, 'completed')
  duplicate = true
  assert.equal((await f.transport.readTurn(task)).status, 'unknown')
})

test('existing task workspace is verified before any resume or start', async t => {
  const f = fixture()
  t.after(() => f.transport.close())
  f.setThreadCwd('/some-other-worktree')
  await assert.rejects(() => f.transport.prepare({ ...f.task, threadId: 'existing' }), /workspace mismatch/)
  assert.deepEqual(f.calls.map(c => c.method), ['thread/read'])
})

test('service/store/adapter integration keeps the original remote turn after restart', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openHostedTaskStore } = await import('../../src/hosted/hosted-task-store.js')
  const { createHostedTaskService } = await import('../../src/hosted/hosted-task-service.js')
  const root = mkdtempSync(join(tmpdir(), 'dsh-appserver-integration-'))
  const path = join(root, 'tasks.sqlite')
  let store = openHostedTaskStore(path)
  const f = fixture()
  let service = createHostedTaskService({ store, transport: f.transport, serverId: 'remote', concurrency: 1 })
  t.after(async () => {
    await service.stop()
    await f.transport.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const task = store.enqueue('request-1', { serverId: 'remote', projectId: 'repo', workspace: '/repo' })
  const queued = store.enqueue('request-2', { serverId: 'remote', projectId: 'repo', workspace: '/repo2' })
  const dispatched = (await service.tick()).dispatched[0]
  assert.equal(dispatched.id, task.id)
  assert.equal(dispatched.turnId, 'turn')
  await service.stop()
  f.connections[0].close()
  store.close()
  store = openHostedTaskStore(path)
  service = createHostedTaskService({ store, transport: f.transport, serverId: 'remote', concurrency: 1 })
  f.setThreadStatus('active')
  assert.equal((await service.tick()).dispatched.length, 0)
  assert.equal(store.getTask(queued.id).status, 'queued')
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1)
  assert.equal(store.getTask(task.id).turnId, 'turn')
  f.setTurnStatus('completed')
  f.setThreadStatus('idle')
  // Let preparation of the second task fail explicitly in this mock rather than
  // suggesting a second real workspace was tested.
  await service.tick()
  assert.equal(store.getTask(task.id).status, 'completed')
})

test('versioned environment must be prepared and match before opening app-server', async t => {
  const failed = fixture()
  t.after(() => failed.transport.close())
  await assert.rejects(() => failed.transport.prepare({ ...failed.task, environmentVersion: 'fingerprint' }), /not available/)
  assert.equal(failed.connections.length, 0)
  const f = fixture({ prepareEnvironment: async () => ({ cacheKey: 'wrong' }) })
  t.after(() => f.transport.close())
  await assert.rejects(() => f.transport.prepare({ ...f.task, environmentVersion: 'fingerprint' }), /mismatch/)
  assert.equal(f.connections.length, 0)
})

test('missing start acknowledgement is recoverable only by a unique authoritative client message marker', async t=>{
  let turns=[],cwd='/repo'
  const f=fixture({async connect(_port,cb){return{close(){cb.onClose()},async request(method,{threadId}){
    if (method === 'thread/turns/list') return { data: [] }
    assert.equal(method,'thread/read')
    return {thread:{id:threadId,cwd,turns}}
  }}}})
  t.after(()=>f.transport.close())
  const task={...f.task,serverId:'remote',threadId:'thread'}
  const marker=hostedClientMessageId(task)
  assert.notEqual(marker,hostedClientMessageId({...task,requestId:'different'}))
  const precise={id:'matched',items:[{type:'userMessage',clientId:marker}]}
  turns=[{id:'old',items:[{type:'userMessage',clientId:'other'}]}]
  assert.equal(await f.transport.findSubmittedTurn(task),null)
  turns.push(precise)
  assert.deepEqual(await f.transport.findSubmittedTurn(task),{threadId:'thread',turnId:'matched'})
  turns.push({...precise,id:'duplicate'})
  assert.equal(await f.transport.findSubmittedTurn(task),null)
  turns.pop()
  cwd='/wrong'
  await assert.rejects(()=>f.transport.findSubmittedTurn(task),/workspace mismatch/)
  cwd=undefined
  assert.equal(await f.transport.findSubmittedTurn(task),null)
})
