import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openHostedTaskStore } from '../../src/hosted/hosted-task-store.js'
import { hostedItemSnapshot,createHostedItemRecorder } from '../../src/hosted/hosted-item-events.js'

test('canonical tool and encrypted visible message events survive restart without raw output or duplicate snapshots',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-events-')),path=join(root,'tasks.sqlite'),key=randomBytes(32)
  let store=openHostedTaskStore(path,{eventKey:key})
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const task=store.enqueue('req',{serverId:'remote',projectId:'repo',workspace:'/repo'})
  const lease = store.claimNext('remote',1).lease;store.submissionIntent(task.id, 'thread', lease)
  let recorder=createHostedItemRecorder({store,serverId:'remote'})
  recorder.notify({method:'item/started',params:{threadId:'thread',turnId:'turn',item:{id:'cmd',type:'commandExecution',command:'secret=hidden-command'}}})
  store.acknowledge(task.id,'thread','turn')
  const items=[{id:'cmd',type:'commandExecution',status:'completed',aggregatedOutput:'hidden-output'},
    {id:'msg',type:'agentMessage',text:'verified result password=hidden-password',status:'completed'}]
  recorder.snapshot(store.getTask(task.id),{id:'turn',status:'completed',items})
  const first=store.eventsAfter(task.id).filter(e=>e.type==='remoteItemSnapshot')
  assert.equal(first.length,3)
  assert.equal(first[0].item.text,null)
  assert.equal(first.at(-1).item.text,'verified result password=[redacted]')
  for(const file of readdirSync(root)){
    const bytes=readFileSync(join(root,file))
    for(const value of ['hidden-command','hidden-output','hidden-password','verified result'])assert.equal(bytes.includes(Buffer.from(value)),false)
  }
  store.close()
  store=openHostedTaskStore(path,{eventKey:key})
  recorder=createHostedItemRecorder({store,serverId:'remote'})
  recorder.snapshot(store.getTask(task.id),{id:'turn',status:'completed',items})
  assert.deepEqual(store.eventsAfter(task.id).filter(e=>e.type==='remoteItemSnapshot'),first)
  recorder.notify({method:'item/started',params:{threadId:'thread',turnId:'wrong',item:{id:'bad',type:'agentMessage',text:'wrong'}}})
  assert.equal(store.eventsAfter(task.id).filter(e=>e.type==='remoteItemSnapshot').length,3)
})
test('redaction excludes raw commands, reasoning, credentials and arbitrary item types',()=>{
  assert.equal(hostedItemSnapshot({id:'r',type:'reasoning',text:'hidden'},'completed').text,null)
  assert.equal(hostedItemSnapshot({id:'c',type:'commandExecution',command:'hidden'},'completed').text,null)
  assert.equal(hostedItemSnapshot({id:'x',type:'unknown',text:'hidden'},'completed'),null)
  assert.equal(hostedItemSnapshot({id:'m',type:'agentMessage',text:'Bearer abcdefghijkl'},'completed').text,'Bearer [redacted]')
})

test('visible message redaction covers common real token syntax and multiline private keys',()=>{
 const input='github_pat_abcdefghijklmnop ghp_abcdefghijklmnop sk-proj-abcdefghijklmnop xoxb-abcdefghijklmnop AKIAABCDEFGHIJKLMNOP '+
  'https://person:credential@example.invalid '+
  '{"token": "two word secret", "api_key": "other value"}\n'+
  '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-material\n-----END OPENSSH PRIVATE KEY-----'
 const value=hostedItemSnapshot({id:'a',type:'agentMessage',text:input},'completed').text
 for(const secret of ['github_pat_', 'ghp_', 'sk-proj-', 'xoxb-', 'AKIA','person:credential','two word secret','other value','private-material'])assert.equal(value.includes(secret),false)
 assert.match(value,/redacted/)
 const long=hostedItemSnapshot({id:'b',type:'agentMessage',text:'x'.repeat(1000001)},'completed').text
 assert.equal(long,'[message omitted: too large]')
})
