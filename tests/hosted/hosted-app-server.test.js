import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostedAppServerTransport } from '../../src/hosted/hosted-app-server.js'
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
  const { hostedClientMessageId }=await import('../../src/hosted/hosted-app-server.js')
  let turns=[],cwd='/repo'
  const f=fixture({async connect(_port,cb){return{close(){cb.onClose()},async request(method,{threadId}){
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
