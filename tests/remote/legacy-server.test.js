import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import evidence from '../../src/remote/server-evidence.cjs'
import { inspectServers, retirementGuard, retireIdleServer } from '../../src/remote/persistent-server.js'

const stamp = '638400000000000010'
const server = { port:17890, pid:580, legacy:true, stamp }
const uuid = 'pid:580:11111111-2222-3333-4444-555555555555'
const start = Number(BigInt(stamp)/10000000n-62135596800n)

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(),'dsh-adopt-'))
  const logs = new DatabaseSync(join(home,'logs_2.sqlite'))
  const goals = new DatabaseSync(join(home,'goals_1.sqlite'))
  t.after(() => {
    logs.close()
    goals.close()
    rmSync(home,{recursive:true,force:true})
  })
  logs.exec('CREATE TABLE logs(ts INTEGER, process_uuid TEXT, target TEXT, thread_id TEXT, feedback_log_body TEXT)')
  goals.exec('CREATE TABLE thread_goals(thread_id TEXT, status TEXT)')
  function request(client='dsh-remote-codex', time=start+3, owner=uuid) {
    logs.prepare('INSERT INTO logs VALUES(?,?,?,?,?)').run(time,owner,'codex_core','thread',
      'app_server.request{rpc.method="thread/resume" app_server.client_name="'+client+'"}')
  }
  return { home, logs, goals, request }
}

test('legacy adoption requires a unique DSH launch near the OS start time and no foreign client', t => {
  const {home,request,logs} = fixture(t)
  const prove = () => evidence.startupEvidence(home,580,stamp)
  assert.throws(prove,/unique/)
  request('dsh-remote-codex',start+31)
  assert.throws(prove,/unique/)
  request()
  assert.equal(prove(),uuid)
  assert.throws(() => evidence.startupEvidence(home,581,stamp), /unique/)
  request('foreign-client')
  assert.throws(prove,/non-DSH/)
  logs.exec('DELETE FROM logs')
  request()
  request('dsh-remote-codex',start+4,uuid.replace('1111','3333'))
  assert.throws(prove,/unique/)
})

test('an active but unloaded Goal vetoes retirement, including after log rotation', t => {
  const {home,request,goals,logs} = fixture(t)
  request()
  goals.exec("INSERT INTO thread_goals VALUES ('thread','active')")
  assert.deepEqual(evidence.goalSummary(home,580),{protected:1,active:1})
  logs.exec("UPDATE logs SET process_uuid='pid:999:unrelated'")
  assert.equal(evidence.goalSummary(home,580,true).protected,1)
  logs.exec('DELETE FROM logs')
  assert.equal(evidence.goalSummary(home,580).protected,1)
  goals.exec("UPDATE thread_goals SET status='unrecognized'")
  assert.equal(evidence.goalSummary(home,580,true).protected,1)
  goals.exec("UPDATE thread_goals SET status='complete'")
  assert.equal(evidence.goalSummary(home,580,true).protected,0)
  const ambiguous = new DatabaseSync(join(home,'goals_2.sqlite'))
  ambiguous.close()
  assert.throws(() => evidence.goalSummary(home,580,true), /ambiguous/)
})

test('legacy inventory binds adoption to exact PID and port and excludes the current generation', async () => {
  const run = async () => ({exitCode:0,stdout:[
    'DSH_VERSION 2','DSH_SERVER 17890 580 0','DSH_ADOPTED 17890 580 '+stamp,
    'DSH_SERVER 17891 999 0','DSH_ADOPTED 17891 580 '+stamp,
    'DSH_SERVER 17892 123 1','DSH_ADOPTED 17892 123 456',
  ].join('\n')})
  const result = await inspectServers({isWindows:true},'codex',0,run)
  assert.deepEqual(result.retired,[{...server,current:false,version:'2'}])
  assert.equal((await inspectServers({},'codex',0,run)).retired.length,0)
})

test('real read-only Goal check precedes both OS checks and fails closed if a Goal reappears',async t => {
  const {home,goals}=fixture(t)
  const calls=[]
  const run=async (_,command,{input})=>{
    if (command.startsWith('node ')) {
      const child=spawnSync(process.execPath,['--input-type=commonjs','-'], {
        env:{...process.env,CODEX_HOME:home},input,encoding:'utf8',
      })
      calls.push('goals')
      return {exitCode:child.status,stdout:child.stdout}
    }
    const script=Buffer.from(input,'base64').toString('utf16le')
    assert.match(script,/\$legacy=\$true/)
    calls.push('os')
    return {exitCode:0,stdout:'DSH_PEER 45678'}
  }
  const open=async () => ({
    codexHome:home, close(){},
    async request(method) {
      if(method==='thread/loaded/list') return {data:[],nextCursor:null}
      if(method==='server/diagnostics') return {process:{id:580},gauges:[{name:'app.requests.in_flight',value:1}]}
      throw new Error('unexpected RPC')
    },
  })
  const result=await retireIdleServer({isWindows:true},server,open,{
    guard:(t,s,p,_,h,v)=>retirementGuard(t,s,p,run,h,v),
    wait:async ()=>goals.exec("INSERT INTO thread_goals VALUES ('thread','active')"),
  })
  assert.equal(result,false)
  assert.deepEqual(calls,['goals','os','goals'])
  assert.equal(await retirementGuard({isWindows:true},server,45678,run,join(home,'wrong')),false)
  assert.equal(calls.at(-1),'goals')
})

test('only live proof for the exact Goal generation may reach the OS guard, never a stale receipt', async t => {
  const {home,goals}=fixture(t)
  goals.exec("ALTER TABLE thread_goals ADD COLUMN goal_id TEXT; ALTER TABLE thread_goals ADD COLUMN updated_at_ms INTEGER; INSERT INTO thread_goals VALUES ('th','active','g',1234)")
  const goal={threadId:'th',id:'g',status:'active',updated:1234}
  const proof={source:server,target:{pid:2288,port:17891,stamp:'638400000000000030'},threads:[{id:'th',goal,writer:false}]}
  let checks=0
  const run=async (_,command,{input})=>{
    if (command.startsWith('node ')) {
      const child=spawnSync(process.execPath,['--input-type=commonjs','-'], {
        env:{...process.env,CODEX_HOME:home},input,encoding:'utf8',
      })
      return {exitCode:child.status,stdout:child.stdout}
    }
    const script=Buffer.from(input,'base64').toString('utf16le')
    assert.match(script,/\$newPid=2288/)
    checks++
    return {exitCode:0,stdout:'DSH_PEER 45678'}
  }
  const verify=cb=>retirementGuard({isWindows:true},server,0,run,home,()=>true,cb)
  assert.equal(await verify(),false)
  assert.equal(await verify(async()=>proof),45678)
  proof.threads[0].writer=true
  assert.equal(await verify(async()=>proof),false)
  proof.threads[0].writer=false
  goals.exec("UPDATE thread_goals SET goal_id='other'")
  assert.equal(await verify(async()=>proof),false)
  assert.equal(checks,1)
})

test('missing task history is a blocker except for a prewarm that exited without a turn', t=>{
  const {home,logs,goals,request}=fixture(t)
  request()
  goals.exec('ALTER TABLE thread_goals ADD COLUMN goal_id TEXT; ALTER TABLE thread_goals ADD COLUMN updated_at_ms INTEGER')
  const state=new DatabaseSync(join(home,'state_5.sqlite'))
  state.exec("CREATE TABLE threads(id TEXT,rollout_path TEXT);INSERT INTO threads VALUES ('thread','history')")
  state.close()
  const put=logs.prepare('INSERT INTO logs VALUES(?,?,?,?,?)')
  put.run(start,uuid,'codex_core::session::startup_prewarm','other','prewarm')
  assert.throws(()=>evidence.migrationInventory(home,uuid),/Unresolved/)
  put.run(start+1,uuid,'codex_core::session::handlers','other','Agent loop exited')
  assert.deepEqual(evidence.migrationInventory(home,uuid).transient,['other'])
  put.run(start+2,uuid,'codex_core','other','turn/start')
  assert.throws(()=>evidence.migrationInventory(home,uuid),/Unresolved/)
})
