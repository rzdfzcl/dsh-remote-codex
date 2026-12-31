import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reconcileHistory, saveHandoff } from '../../src/remote/legacy-handoff.js'
import { readTerminalTurn } from '../../src/remote/remote-projects.js'
import { runAppTurn, closeTurnConnections } from '../../src/codex/codex-turns.js'

function fixture() {
  const calls = []
  const from = {pid:5,port:17890,stamp:'638400000000000010',legacy:true}
  const to = {pid:6,port:17891,stamp:'638400000000000030',version:'2',current:true}
  const goal = {threadId:'th',id:'g',updated:1234000,status:'active'}
  const row = {id:'th',path:'history.jsonl',goal}
  function connection(pid) {
    return {codexHome:'home',userAgent:'codex/2',async request(method,params) {
      calls.push(method)
      if (method === 'thread/loaded/list') return {data:[],nextCursor:null}
      if (method === 'server/diagnostics') return {process:{id:pid},gauges:[{name:'app.requests.in_flight',value:1}]}
      if (method === 'thread/read') return {thread:{id:'th',path:row.path,status:{type:'notLoaded'}}}
      if (method === 'thread/goal/get') return {goal:{threadId:'th',status:'active',updatedAt:1234,objective:'private objective'}}
      if (method === 'thread/turns/list') return {itemsRevision:'v1',
        data:[{id:params.cursor || 'a',status:params.cursor ? 'interrupted' : 'completed'}],
        nextCursor:params.cursor ? null : 'b'}
      throw new Error('Unexpected mutation')
    }}
  }
  return {from,to,source:connection(5),target:connection(6),home:'home',calls,
    state:()=>({writer:false,version:'1'}),inventory:()=>({threads:[row],transient:[]})}
}

test('shared-home handoff preserves interrupted history and active Goal without activation or replay', async t => {
  const args = fixture()
  const result = await reconcileHistory(args)
  assert.deepEqual(result.threads[0].turns,[['a','completed'],['b','interrupted']])
  assert.equal(result.threads[0].goal.status,'active')
  assert.equal(args.calls.some(m=>/resume|start|set|interrupt|approve/.test(m)),false)
  const root=mkdtempSync(join(tmpdir(),'handoff-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=join(root,'receipt')
  saveHandoff(file,result)
  saveHandoff(file,await reconcileHistory(args))
  const original=readFileSync(file,'utf8')
  assert.ok(!original.includes('private objective'))
  result.threads[0].turns.shift()
  assert.throws(()=>saveHandoff(file,result),/disappeared/)
  assert.equal(readFileSync(file,'utf8'),original)
})

test('a changed Goal, in-flight turn, stale cursor, approval, writer or switched destination blocks handoff', async () => {
  for (const [side,method,reply] of [
    ['source','thread/loaded/list',{data:['other'],nextCursor:null}],
    ['source','server/diagnostics',{process:{id:5},gauges:[{name:'app.requests.in_flight',value:1},{name:'app.server_requests.pending',value:1}]}],
    ['target','thread/goal/get',{goal:null}],
    ['target','thread/turns/list',{data:[{id:'b',status:'inProgress'}],nextCursor:null}],
    ['target','thread/turns/list',{data:[{id:'b',status:'completed'}],nextCursor:'b'}],
    ['target','server/diagnostics',{process:{id:99}}],
    ['target','thread/read',{thread:{id:'th',path:'history.jsonl',status:{type:'active'}}}],
  ]) {
    const args=fixture()
    const request=args[side].request
    args[side].request=async (m,p)=>m===method?reply:request(m,p)
    await assert.rejects(reconcileHistory(args))
  }
  const moved=fixture()
  moved.target.codexHome='other'
  await assert.rejects(reconcileHistory(moved))
  let n=0
  await assert.rejects(reconcileHistory({...fixture(),state:()=>({writer:n++>0})}))
  await assert.rejects(reconcileHistory({...fixture(),changed:()=>true}))
})

test('only one exact terminal turn can be recovered through a read-only fallback',async () => {
  const turn={id:'a',status:'completed',items:[]}
  await assert.rejects(readTerminalTurn({remotePath:'/app'},'th','a',async (_,work)=>work(async ()=>({
    thread:{id:'th',cwd:'/other',turns:[turn]},
  }))),/directory changed/)
  for (const data of [[turn],[turn,turn],[{...turn,id:'b'}],[{...turn,status:'inProgress'}]]) {
    const calls=[]
    const result=await readTerminalTurn({},'th','a',async (_,work)=>work(async method=>{
      calls.push(method)
      return method==='thread/read'?{thread:{id:'th'}}:{data,nextCursor:null}
    }))
    assert.equal(result,data.length===1 && data[0]===turn?turn:null)
    assert.deepEqual(calls,['thread/read','thread/turns/list'])
  }
})

test('lost connection after a submitted turn completes on an unloaded generation never repeats the prompt',async t=>{
  t.after(closeTurnConnections)
  const calls=[]
  const connect=async (_,options)=>{
    if(calls.length) throw Object.assign(new Error('unloaded'),{code:'THREAD_UNAVAILABLE'})
    return {close(){},async request(method){
      calls.push(method)
      if(method==='thread/start')return {thread:{id:'th'}}
      if(method==='turn/start'){options.onClose();return {turn:{id:'a'}}}
    }}
  }
  const events=await Array.fromAsync(runAppTurn({sessionId:'s',target:{},prompt:'once',connect,onThread(){},onComplete(){},
    recoverTerminal:async (_,threadId,id)=>{
      assert.equal(threadId,'th')
      assert.equal(id,'a')
      return {id,status:'completed',items:[{id:'m',type:'agentMessage',text:'done'}]}
    }}))
  assert.equal(events[0].item.text,'done')
  assert.equal(events.at(-1).type,'turn.completed')
  assert.deepEqual(calls,['thread/start','turn/start'])
})
