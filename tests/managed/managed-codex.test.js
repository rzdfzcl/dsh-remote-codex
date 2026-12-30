import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID,randomBytes } from 'node:crypto'
import { startHostedTaskDaemon } from '../../src/hosted/hosted-task-daemon.js'
import { createHostedTaskClient } from '../../src/hosted/hosted-task-client.js'
import { controlCodexThreadGoal, openHostedAppServerConnection } from '../../src/remote/remote-projects.js'
import { closeAllApprovalBridges, ensureApprovalBridge } from '../../src/codex/codex-approvals.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { openQueue } from '../../src/managed/managed-queue.mjs'
import { openServer } from '../../src/managed/managed-worker.mjs'

// Opt in because the test uses a locally installed Codex binary. All model
// responses come from the loopback fixture, with a fresh, unsigned-in home.
for (const hosted of [false,true,'goal']) test(hosted === 'goal'
  ? 'real Codex Goal continues on one approval socket with the original client open'
  : hosted
  ? 'hosted daemon runs a real isolated Codex WebSocket turn and recovers its reply without replay'
  : 'Codex stdio worker survives queue-client exit and persists an exact readable turn', {
  skip: process.env.DSH_TEST_CODEX !== '1', timeout:90000,
}, async t => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()),'dsh-codex-smoke-'))
  const home = join(root,'codex')
  const project = join(root,'project')
  const task = randomUUID()
  const cwd = join(root,'dsh-task-' + task)
  const dir = join(root,'.dsh-remote-codex')
  mkdirSync(home)
  mkdirSync(project)
  const reply = '离线任务已完成 ✓'
  const pauseConfirmed = Promise.withResolvers()
  let count = 0
  const fixture = createServer(async (req,res) => {
    for await (const chunk of req) { /* discard requests, never log input */ }
    if (!req.url.endsWith('/responses')) return res.writeHead(404).end()
    count++
    // Hold the continuation until the first client pauses it, so a slow test
    // host cannot accidentally trigger another automatic Goal turn.
    if (hosted === 'goal' && count > 1) await pauseConfirmed.promise
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    const emit = (type,data) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
    const response = { id:'resp_local',object:'response',created_at:Math.floor(Date.now()/1000),output:[] }
    const item = { id:'msg_local',type:'message',role:'assistant',content:[] }
    emit('response.created',{response:{...response,status:'in_progress'}})
    emit('response.output_item.added',{output_index:0,item})
    await sleep(200)
    emit('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:reply})
    item.content.push({type:'output_text',text:reply,annotations:[]})
    emit('response.output_item.done',{output_index:0,item})
    emit('response.completed',{response:{...response,status:'completed',output:[item],
      usage:{input_tokens:10,output_tokens:5,total_tokens:15}}})
    res.end()
  })
  fixture.listen(0,'127.0.0.1')
  await once(fixture,'listening')
  let worker,reader,queue,daemon
  const oldHome = process.env.CODEX_HOME
  const oldProtocols = process.env.GIT_ALLOW_PROTOCOL
  // A fresh CLI profile can otherwise launch marketplace clones during the
  // smoke test and retain the temporary checkout after the server exits.
  process.env.GIT_ALLOW_PROTOCOL = 'file'
  process.env.CODEX_HOME = home
  t.after(async () => {
    pauseConfirmed.resolve()
    if (oldProtocols===undefined) delete process.env.GIT_ALLOW_PROTOCOL
    else process.env.GIT_ALLOW_PROTOCOL=oldProtocols
    if (oldHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = oldHome
    await daemon?.close()
    closeAllApprovalBridges()
    reader?.close()
    queue?.db.close()
    if (worker && worker.exitCode === null && !worker.signalCode) {
      const exit = once(worker,'exit')
      worker.kill()
      await exit
    }
    fixture.closeAllConnections()
    fixture.close()
    // Windows can retain a helper's working directory after the RPC pipe closes.
    await rm(root,{recursive:true,force:true,maxRetries:22,retryDelay:100})
  })
  writeFileSync(join(home,'config.toml'),[
    'model = "gpt-5.1-codex"',
    'model_provider = "fixture"',
    '[analytics]',
    'enabled = false',
    '[model_providers.fixture]',
    'name = "Local fixture"',
    'base_url = "http://127.0.0.1:'+fixture.address().port+'/v1"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
  ].join('\n'))
  const git = (...args) => execFileSync('git',args,{cwd:project,windowsHide:true,stdio:'pipe'})
  git('init','-b','main')
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-m','initial')
  if (hosted) {
    const reserve=createServer()
    reserve.listen(0,'127.0.0.1')
    await once(reserve,'listening')
    const appServerPort=reserve.address().port
    await new Promise(done=>reserve.close(done))
    assert.notEqual(appServerPort,17890)
    const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>
      ['PATH','SYSTEMROOT','WINDIR','PATHEXT','COMSPEC','LANG','LC_ALL','TEMP','TMP'].includes(name.toUpperCase())))
    Object.assign(env,{HOME:root,USERPROFILE:root,CODEX_HOME:home,XDG_CONFIG_HOME:root,XDG_RUNTIME_DIR:home,GIT_ALLOW_PROTOCOL:'file'})
    worker=spawn(process.env.DSH_CODEX_BIN || 'codex',['app-server','--listen','ws://127.0.0.1:'+appServerPort],
      {env,cwd:project,windowsHide:true,stdio:'ignore'})
    for (let n=0;n<60;n++) {
      assert.equal(worker.exitCode,null)
      try {reader=await openHostedAppServerConnection(appServerPort);break} catch {await sleep(150)}
    }
    assert.ok(reader)
    if (hosted === 'goal') {
      const {thread} = await reader.request('thread/start', {cwd:project, sandbox:'read-only', approvalPolicy:'never'})
      const threadId = thread.id
      await reader.request('turn/start', {threadId, input:[{type:'text',text:'Return the fixture text'}]})
      let initialStatus
      for (let i=0;i<100;i++) {
        await sleep(100)
        const result = await reader.request('thread/read', {threadId, includeTurns:true})
        initialStatus = result.thread.turns.at(-1)?.status
        if (initialStatus === 'completed') break
      }
      assert.equal(initialStatus,'completed')
      assert.equal(count,1)
      await reader.request('thread/goal/set', {threadId, objective:'Return the fixture text', status:'paused', origin:'user'})
      const calls = []
      const connectGoal = async (_,id,options) => {
        const conn = await openHostedAppServerConnection(appServerPort, options)
        return {close:conn.close,request(method,params) {
          calls.push(method)
          return conn.request(method,params)
        }}
      }
      const goal = await controlCodexThreadGoal({},threadId,'resume',undefined,activate =>
        ensureApprovalBridge('goal',{},threadId,true,connectGoal,undefined,activate))
      assert.equal(goal.status,'active')
      assert.deepEqual(calls,['thread/goal/set','thread/resume'])
      for (let n=0;n<100 && count===1;n++) await sleep(50)
      await reader.request('thread/goal/set',{threadId,status:'paused',origin:'user'})
      pauseConfirmed.resolve()
      assert.equal(count,2)
      assert.equal((await reader.request('thread/goal/get',{threadId})).goal.status,'paused')
      return
    }
    const secrets={KEY:randomBytes(32).toString('base64'),TOKEN:randomBytes(32).toString('hex')}
    const config={schemaVersion:1,serverId:'fixture',stateRoot:join(root,'hosted'),port:0,appServerPort,
      intervalMs:150,keyRef:'KEY',projects:[{id:'repo',sourceRoot:project,taskRoot:join(root,'tasks'),actor:'owner',
        tokenRef:'TOKEN',actions:['read','enqueue']}]}
    const observations=[]
    async function connect(){
      daemon=await startHostedTaskDaemon(config,{readSecret:key=>secrets[key],async connect(port,options){
        const conn=await openHostedAppServerConnection(port,{...options,onNotification(message){
          if(message.method==='turn/completed')observations.push(['notification',message.params.turn.status])
          options.onNotification(message)
        }})
        return {close:()=>conn.close(),async request(method,args){
          const result=await conn.request(method,args)
          if(method==='thread/read')observations.push([result.thread.status?.type,result.thread.turns.at(-1)?.status])
          return result
        }}
      }})
      return createHostedTaskClient({port:daemon.port,token:secrets.TOKEN})
    }
    const first=await connect()
    const input={input:[{type:'text',text:'Return the fixture text'}]}
    const {id}=await first.enqueue('repo',task,input)
    let row
    for(let n=0;n<150;n++){
      await sleep(150)
      row=await first.read('repo',id)
      if (['failed','completed','cancelled'].includes(row.status))break
    }
    if (row.status==='cancelled') {
      await sleep(1500)
      const {thread}=await reader.request('thread/read',{threadId:row.threadId,includeTurns:true})
      observations.push(['later',thread.status?.type,thread.turns.find(turn=>turn.id===row.turnId)?.status])
    }
    assert.equal(row.status,'completed',JSON.stringify({count,observations}))
    await daemon.close()
    const next=await connect()
    assert.equal((await next.enqueue('repo',task,input)).id,id)
    assert.equal((await next.read('repo',id)).turnId,row.turnId)
    assert.ok((await next.events('repo',id)).some(e=>e.item?.text===reply))
    assert.equal(count,1)
    return
  }
  git('worktree','add','-b','dsh/task-'+task,cwd,'HEAD')
  mkdirSync(dir,{mode:0o700})
  writeFileSync(join(dir,'environments.json'),JSON.stringify({schema:1,projects:[{
    project,version:'smoke-v1',runtime:'node@'+process.versions.node,network:'host',trustedHost:true,
    lockfiles:[],setup:['node','-e',"require('node:fs').writeFileSync('smoke.input','ready')"],
    test:['node','-e',"require('node:assert').equal(require('node:fs').readFileSync('smoke.input','utf8'),'ready')"],
  }]}))
  const env = { ...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:home }
  for (const name of Object.keys(env)) if (/API_KEY|AUTH_TOKEN|OPENAI_BASE_URL/.test(name)) delete env[name]
  const script = file => fileURLToPath(new URL(file,import.meta.url))
  const input = JSON.stringify({ op:'submit', project,cwd,nonce:randomUUID(),prompt:'Return the fixture text',
    sandbox:'workspace-write',approval:'never' })
  const { id } = JSON.parse(execFileSync(process.execPath,[script('../../src/managed/managed-queue.mjs')],{
    env,input,encoding:'utf8',windowsHide:true,stdio:'pipe',
  }))
  worker = spawn(process.execPath,[script('../../src/managed/managed-worker.mjs')],{env,windowsHide:true,stdio:'ignore'})
  queue = openQueue(dir)
  let page
  for (let n=0;n<150;n++) {
    await sleep(150)
    assert.equal(worker.exitCode,null)
    page = queue.command({op:'read',project,id})
    if (['completed','failed','unknown','interrupted'].includes(page.job.phase)) break
  }
  assert.equal(page.job.phase,'completed',JSON.stringify({count,events:page.events}))
  assert.deepEqual(page.events.filter(e=>e.kind==='environment/result').map(e=>[e.data.stage,e.data.status]),
    [['setup','passed'],['test','passed']])
  assert.equal(count,1)
  assert.ok(page.job.turn)
  assert.ok(page.job.thread)
  assert.equal(JSON.stringify(page.events).includes(reply),false)
  reader = openServer(cwd,()=>{},()=>{})
  await reader.request('initialize',{clientInfo:{name:'dsh-test-reader',version:'1.0.0'}})
  reader.send({method:'initialized'})
  const {thread} = await reader.request('thread/read',{threadId:page.job.thread,includeTurns:true})
  const turn = thread.turns.find(row=>row.id===page.job.turn)
  assert.equal(turn?.status,'completed')
  assert.equal(turn.items.find(item=>item.type==='agentMessage')?.text,reply)
})
