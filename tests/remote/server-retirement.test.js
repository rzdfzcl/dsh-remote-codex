import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import {
  createRetirementMonitor, inspectServers, retirementGuard, retireIdleServer,
} from '../../src/remote/persistent-server.js'

const old = { port: 17890, pid: 580, stamp: '638400000000000020', current: false }
const fresh = { port: 17891, pid: 581, stamp: '222', current: true, retired: [old] }
const empty = { data: [], nextCursor: null }
const self = { name: 'app.requests.in_flight', value: 1 }
const idle = { process: { id: old.pid }, gauges: [self] }

async function simulate({ page = empty, diagnostics = idle, between, peer = 40113, last = true } = {}) {
  const events = []
  let options, second = false, cancelled = false
  const open = async (target, config) => {
    options = config
    assert.equal(options.onServerRequest, undefined)
    options.onNotification({ method: 'remoteControl/status/changed' })
    return {
      request: async method => {
        events.push(method)
        if (method === 'thread/loaded/list') return second ? page : empty
        if (method === 'server/diagnostics') return second ? diagnostics : idle
        throw new Error('unexpected RPC')
      },
      close: () => events.push('close'),
    }
  }
  const result = await retireIdleServer({}, old, open, {
    cancelled: () => cancelled,
    async wait() {
      events.push('grace')
      second = true
      await between?.(options, () => { cancelled = true })
    },
    async guard(_, server, expected) {
      assert.deepEqual(server, old)
      events.push(expected ? 'verify peer ' + expected : 'peer')
      return expected ? last : peer
    },
  })
  return { result, events }
}

test('only a stable empty server with the same sole observer can retire', async () => {
  const {result, events} = await simulate({ between: o => o.onNotification({method:'account/updated'}) })
  assert.equal(result, true)
  assert.deepEqual(events, ['thread/loaded/list','server/diagnostics','peer','grace',
    'thread/loaded/list','server/diagnostics','verify peer 40113','close'])
  assert.equal((await simulate({peer:false})).result, false)
  assert.equal((await simulate({last:false})).result, false)
})

test('offline Goals, approvals, active turns, ambiguous pagination and unknown activity veto exit', async () => {
  const gauges = ['app.server_requests.pending','core.turns.active','core.threads.live',
    'app.requests.queued','unknown.activity'].map(name => ({diagnostics: {
      ...idle, gauges:[self,{name,value:1}],
    }}))
  for (const params of [...gauges, {page:{data:['offline-goal'],nextCursor:null}},
    {page:{data:[],nextCursor:'next'}}, {page:{}}, {diagnostics:{...idle,process:{id:581}}},
    {diagnostics:{...idle,gauges:[]}}, {diagnostics:{...idle,gauges:[{...self,value:2}]}}]) {
    const {result,events} = await simulate(params)
    assert.equal(result,false)
    assert.equal(events.includes('verify peer 40113'),false)
    assert.equal(events.at(-1),'close')
  }
})

test('activity, approval arrival, transport failures and unload during grace abort the attempt', async () => {
  for (const between of [
    o => o.onNotification({method:'thread/goal/updated'}),
    o => o.onObservedRequest(), o => o.onClose(), (_,cancel) => cancel(),
    () => { throw new Error('SSH disconnected') },
  ]) {
    const {result,events} = await simulate({between})
    assert.equal(result,false)
    assert.deepEqual(events.slice(-2),['grace','close'])
  }
})

test('unknown ownership and mismatching launch receipts cannot authorize retirement', async () => {
  const run = async () => ({exitCode:0,stdout:[
    'DSH_VERSION 2', 'DSH_SERVER 17890 580 0','DSH_OWNED 17890 100 234',
    'DSH_SERVER 17891 581 1','DSH_OWNED 17891 581 123',
    'DSH_SERVER 17892 582 0','DSH_OWNED 17892 582 638400000000000020',
  ].join('\n')})
  const selected = await inspectServers({},'codex',0,run)
  assert.deepEqual(selected.retired, [{...old, pid:582,port:17892,version:'2'}])
  let opens=0
  assert.equal(await retireIdleServer({}, {port:17890,pid:580}, () => {opens++}),false)
  assert.equal(opens,0)
  for (const invalid of [{stamp:'bad'}, {port:17906}, {pid:0}]) {
    assert.equal(await retirementGuard({}, {...old,...invalid}, 123, () => assert.fail()), false)
  }
})

test('busy generations retry, deduplicate concurrent upgrades and stop when PID is reused', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let calls = 0, inventory = [old]
  const monitor = createRetirementMonitor(null, {
    retryMs:100, inspect: async (_, command) => command ? fresh : inventory,
    retire:async () => {calls++; return false},
  })
  t.after(monitor.close)
  const submit = () => monitor.connect({}, 'codex', async s => s.port)
  assert.deepEqual(await Promise.all([submit(),submit()]), [17891,17891])
  assert.equal(calls,1)
  t.mock.timers.tick(130)
  await tick()
  assert.equal(calls,2)
  inventory = [{...old,stamp:'2222'}]
  t.mock.timers.tick(130)
  await tick()
  assert.equal(calls,2)
  await submit()
  monitor.close()
  t.mock.timers.tick(130)
  await tick()
  assert.equal(calls,3)
})

test('a full pool only retries allocation once after a confirmed exit', async () => {
  for (const idle of [true,false]) {
    let scans=0, submits=0
    const monitor=createRetirementMonitor(null,{
      inspect:async () => {
        if (++scans===1) return inspectServers({},'codex',0,async () => ({
          exitCode:3,stdout:'DSH_VERSION 2\nDSH_SERVER 17890 580 0\nDSH_OWNED 17890 580 123\nDSH_FULL\n',
        }))
        return {...fresh, retired:[]}
      },
      retire:async () => idle,
    })
    const result=monitor.connect({},'codex',async () => ++submits)
    if (idle) assert.equal(await result,1)
    else await assert.rejects(result,{code:'DSH_FULL'})
    assert.equal(scans,idle ? 2 : 1)
    assert.equal(submits,idle ? 1 : 0)
    monitor.close()
  }
})
