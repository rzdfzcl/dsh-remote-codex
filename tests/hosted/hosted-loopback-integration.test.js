// Optional on systems with the ws dev dependency. Exercises an actual local
// WebSocket/HTTP transport with a controlled fake Codex app-server, not a real
// authenticated Codex instance or external server.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { startHostedTaskDaemon } from '../../src/hosted/hosted-task-daemon.js'
import { createHostedTaskClient } from '../../src/hosted/hosted-task-client.js'
let WebSocketServer
try {({WebSocketServer}=createRequire(import.meta.url)('ws'))} catch{}
async function until(fn,description) {
  for(let i=0;i<100;i++){const result=await fn();if(result)return result;await sleep(50)}
  throw new Error('Timed out waiting for '+description)
}
test('real loopback HTTP and WebSocket transport reconnect after daemon restart without replay', {skip:!WebSocketServer}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-loopback-')),source=join(root,'source')
  mkdirSync(source)
  function git(...args){const r=spawnSync('git',args,{cwd:source,encoding:'utf8'});assert.equal(r.status,0,r.stderr)}
  git('init','-b','main');git('config','user.name','Test');git('config','user.email','test@example.invalid')
  writeFileSync(join(source,'file'),'base');git('add','.');git('commit','-m','base')
  const wss=new WebSocketServer({host:'127.0.0.1',port:0})
  await new Promise(resolve=>wss.once('listening',resolve))
  let starts=0,approvalResponse,thread
  wss.on('connection',socket=>{
    const send=value=>socket.send(JSON.stringify({jsonrpc:'2.0',...value}))
    socket.on('message',bytes=>{
      const value=JSON.parse(bytes.toString())
      if(value.id===98765&&!value.method){
        approvalResponse=value.result
        send({method:'serverRequest/resolved',params:{threadId:'thread',turnId:'turn',requestId:98765}})
        return
      }
      if(value.id===undefined)return
      const reply=result=>send({id:value.id,result})
      if(value.method==='initialize'){reply({});return}
      if(value.method==='thread/start'){
        thread={id:'thread',cwd:value.params.cwd,status:{type:'idle'},turns:[]}
        reply({thread});return
      }
      if(value.method==='turn/start'){
        starts++
        const turn={id:'turn',status:'inProgress',items:[{id:'msg',type:'agentMessage',text:'working',status:'completed'}]}
        thread.turns=[turn];thread.status={type:'active'}
        reply({turn})
        send({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:turn.items[0]}})
        send({id:98765,method:'item/commandExecution/requestApproval',params:{threadId:'thread',turnId:'turn',command:'npm test',cwd:thread.cwd}})
        return
      }
      if(value.method==='thread/read'||value.method==='thread/resume'){reply({thread});return}
      send({id:value.id,error:{code:-32601,message:'unsupported'}})
    })
  })
  const secrets={KEY:randomBytes(32).toString('base64'),TOKEN:randomBytes(32).toString('hex')}
  const config={schemaVersion:1,serverId:'test',stateRoot:join(root,'state'),port:0,appServerPort:wss.address().port,
    intervalMs:100,keyRef:'KEY',projects:[{id:'project',sourceRoot:source,taskRoot:join(root,'tasks'),actor:'owner',
      tokenRef:'TOKEN',actions:['read','enqueue','cancel','readApproval','decideApproval']}]}
  const daemons=[]
  async function start(){
    const daemon=await startHostedTaskDaemon(config,{readSecret:ref=>secrets[ref]})
    daemons.push(daemon)
    return {daemon,client:createHostedTaskClient({port:daemon.port,token:secrets.TOKEN})}
  }
  t.after(async()=>{
    for(const daemon of daemons)await daemon.close()
    for(const client of wss.clients)client.terminate()
    await new Promise(resolve=>wss.close(resolve))
    rmSync(root,{recursive:true,force:true})
  })
  const first=await start()
  const task=await first.client.enqueue('project','request',{input:[{type:'text',text:'authorized task'}]})
  const approval=await until(async()=> (await first.client.approvals('project',task.id))[0],'pending approval')
  await first.client.decideApproval('project',task.id,approval.requestId,'allowOnce')
  await until(()=>approvalResponse,'approval result')
  assert.deepEqual(approvalResponse,{decision:'accept'})
  await until(async()=> (await first.client.read('project',task.id)).status==='running','resolved running turn')
  await first.daemon.close()
  assert.equal(starts,1)
  const second=await start()
  await until(async()=> (await second.client.read('project',task.id)).connection==='connected','reconciled turn')
  assert.equal((await second.client.read('project',task.id)).turnId,'turn')
  assert.equal(starts,1)
  thread.turns[0].status='completed';thread.status={type:'idle'}
  thread.turns[0].items[0].text='complete'
  await until(async()=> (await second.client.read('project',task.id)).status==='completed','terminal task')
  const events=await second.client.events('project',task.id)
  assert.ok(events.some(e=>e.item?.text==='complete'))
  assert.equal(starts,1)
})

test('real loopback lost turn/start reply reconciles a server-echoed clientId without replay',{skip:!WebSocketServer},async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-correlation-')),source=join(root,'source')
  mkdirSync(source)
  function git(...args){const r=spawnSync('git',args,{cwd:source,encoding:'utf8'});assert.equal(r.status,0,r.stderr)}
  git('init','-b','main');git('config','user.name','Test');git('config','user.email','test@example.invalid')
  writeFileSync(join(source,'file'),'base');git('add','.');git('commit','-m','base')
  const wss=new WebSocketServer({host:'127.0.0.1',port:0})
  await new Promise(resolve=>wss.once('listening',resolve))
  let starts=0,thread,allowRecovery=false,finalPages=0
  wss.on('connection',socket=>{
    socket.on('message',bytes=>{
      const m=JSON.parse(bytes.toString())
      if(m.id===undefined)return
      const reply=result=>socket.send(JSON.stringify({jsonrpc:'2.0',id:m.id,result}))
      if(m.method==='initialize')return reply({})
      if(m.method==='thread/start'){
        thread={id:'thread',cwd:m.params.cwd,status:{type:'idle'},turns:[]}
        return reply({thread})
      }
      if(m.method==='turn/start'){
        starts++
        assert.equal(typeof m.params.clientUserMessageId,'string')
        thread.turns=[{id:'turn',status:'inProgress',items:[{id:'msg',type:'userMessage',clientId:m.params.clientUserMessageId}]}]
        thread.status={type:'active'}
        // Server accepted the turn but its reply was never delivered.
        socket.terminate()
        return
      }
      if(m.method==='thread/read'||m.method==='thread/resume'){
        return reply({thread:{...thread,turns:[]}})
      }
      if(m.method==='thread/turns/list'){
        if(!allowRecovery)return reply({data:[]})
        assert.equal(m.params.threadId,'thread')
        assert.equal(m.params.itemsView,'full')
        if(!m.params.cursor)return reply({data:[{id:'old',status:'completed',items:[]}],nextCursor:'last'})
        assert.equal(m.params.cursor,'last')
        finalPages++
        return reply({data:thread.turns,nextCursor:null})
      }
    })
  })
  const secrets={KEY:randomBytes(32).toString('base64'),TOKEN:randomBytes(32).toString('hex')}
  const config={schemaVersion:1,serverId:'test',stateRoot:join(root,'state'),port:0,appServerPort:wss.address().port,
    intervalMs:100,keyRef:'KEY',projects:[{id:'project',sourceRoot:source,taskRoot:join(root,'tasks'),actor:'owner',
      tokenRef:'TOKEN',actions:['read','enqueue','cancel']}]}
  const daemons=[]
  async function start(){
    const daemon=await startHostedTaskDaemon(config,{readSecret:ref=>secrets[ref]})
    daemons.push(daemon);return {daemon,client:createHostedTaskClient({port:daemon.port,token:secrets.TOKEN})}
  }
  t.after(async()=>{
    for(const d of daemons)await d.close()
    for(const c of wss.clients)c.terminate()
    await new Promise(resolve=>wss.close(resolve))
    rmSync(root,{recursive:true,force:true})
  })
  const first=await start()
  const task=await first.client.enqueue('project','request',{input:[{type:'text',text:'accepted once'}]})
  await until(async()=> (await first.client.read('project',task.id)).status==='unconfirmed','unconfirmed after lost reply')
  await first.daemon.close()
  assert.equal(starts,1)
  allowRecovery=true
  const second=await start()
  await until(async()=> (await second.client.read('project',task.id)).turnId==='turn','authoritative correlation')
  assert.equal(starts,1)
  thread.turns[0].status='completed'
  thread.status={type:'idle'}
  await until(async()=> (await second.client.read('project',task.id)).status==='completed','terminal task')
  assert.ok(finalPages >= 2)
  assert.equal(starts,1)
})
