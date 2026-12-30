import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { Script } from 'node:vm'
import { openQueue } from '../../src/managed/managed-queue.mjs'
import { accessStore,accessServer } from '../../src/managed/managed-access.mjs'

async function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'dsh-access-'))
  const q=openQueue(dir)
  const access=accessStore(q)
  const server=accessServer(q)
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    q.db.close()
    rmSync(dir,{recursive:true,force:true,maxRetries:4})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const url='http://127.0.0.1:'+server.address().port
  const post=(grant,op,body={},headers={})=>fetch(url+'/api/'+op,{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+grant.key,...headers},
    body:JSON.stringify(body)
  })
  const project=join(dir,'project')
  const submit=(path=project,cwd=join(dir,randomUUID()))=>q.command({
    op:'submit',nonce:randomUUID(),project:path,cwd,prompt:'private prompt'
  })
  const issue=(role,taskId)=>access.issue({actor:'alice',role,taskId,project})
  return {q,project,url,post,submit,issue,access}
}

test('console serves a nonce-bound page, checks origin, rejects credentials in URL and supports revocation',async t=>{
  const {q,url,post,issue,access}=await setup(t)
  const page=await fetch(url)
  const html=await page.text()
  const [,nonce,code]=html.match(/<script nonce="([^"]+)">([\s\S]+?)<\/script>/)
  new Script(code)
  assert.ok(page.headers.get('content-security-policy').includes("script-src 'nonce-"+nonce+"'"))
  assert.equal(page.headers.get('cache-control'),'no-store')
  assert.equal((await fetch(url+'/?key=test')).status,404)
  const viewer=issue('viewer')
  assert.equal((await post(viewer,'overview',{},{Origin:'http://example.invalid'})).status,403)
  assert.equal((await post(viewer,'overview',{},{Authorization:''})).status,401)
  assert.equal((await post(viewer,'grant')).status,404)
  assert.equal((await post(viewer,'overview')).status,200)
  access.revoke(viewer.id)
  assert.equal((await post(viewer,'overview')).status,401)
  const expired=issue('operator')
  q.db.prepare('UPDATE access_grants SET expires=0 WHERE id=?').run(expired.id)
  assert.equal((await post(expired,'overview')).status,401)
  assert.ok(!JSON.stringify(q.db.prepare('SELECT * FROM access_grants').all()).includes(viewer.key))
})

test('task grants follow subsequent turns but cannot read siblings, other projects, or impersonate operators',async t=>{
  const {q,post,submit,issue,project}=await setup(t)
  const first=submit()
  q.command({op:'cancel',project,id:first.id})
  const follow=submit(project,first.cwd)
  const other=submit()
  const foreign=submit(join(project,'sub'))
  const viewer=issue('viewer',first.taskId)
  const overview=await (await post(viewer,'overview')).json()
  assert.deepEqual(overview.rows.map(r=>r.id),[follow.id,first.id])
  assert.equal((await post(viewer,'overview',{project:foreign.project})).status,403)
  assert.equal((await post(viewer,'read',{id:other.id})).status,403)
  assert.equal((await post(issue('operator'),'cancel',{id:foreign.id})).status,403)
  assert.equal((await post(viewer,'cancel',{id:follow.id,role:'operator'})).status,403)
  assert.equal((await post(viewer,'cancel',{id:follow.id})).status,403)
  assert.equal(q.get(follow.id).phase,'queued')
  for(let i=0;i<105;i++)q.event(follow.id,'item/started',{type:'commandExecution'})
  const page=await (await post(viewer,'read',{id:follow.id})).json()
  assert.equal(page.more,true)
  assert.equal(page.job.cwd,undefined)
  const backfill=await (await post(viewer,'read',{id:follow.id,after:page.events.at(-1).seq})).json()
  assert.equal(backfill.events.length,6)
  assert.equal(backfill.more,false)
  assert.equal((await post(issue('operator',follow.taskId),'cancel',{id:follow.id})).status,200)
  assert.equal(q.get(follow.id).phase,'cancelled')
})

test('approval details are restricted and decisions expire, are attributable and cannot replay',async t=>{
  const {q,post,submit,issue}=await setup(t)
  const {id,taskId}=submit()
  const viewer=issue('viewer')
  const approver=issue('approver',taskId)
  const token=randomUUID()
  const insert=q.db.prepare('INSERT INTO approvals(token,job,detail) VALUES(?,?,?)')
  const detail={requestId:'1',method:'approval',command:'private command',choices:['accept','decline','cancel']}
  q.change(id,'waiting')
  insert.run(token,id,JSON.stringify({...detail,expiresAt:Date.now()+60000}))
  const expired=randomUUID()
  insert.run(expired,id,JSON.stringify({...detail,expiresAt:Date.now()-1}))
  const body={id,token,decision:'accept'}
  assert.doesNotMatch(await (await post(viewer,'read',{id})).text(),/private|token/)
  assert.equal((await post(viewer,'answer',body)).status,403)
  assert.equal((await post(approver,'answer',{...body,token:expired})).status,409)
  assert.equal((await post(approver,'answer',{...body,decision:'cancel'})).status,403)
  const {approvals}=await (await post(approver,'read',{id})).json()
  assert.equal(approvals.length,1)
  assert.deepEqual(approvals[0].choices,['accept','decline'])
  assert.equal((await post(approver,'answer',body)).status,200)
  assert.equal((await post(approver,'answer',body)).status,409)
  const {events}=await (await post(viewer,'read',{id})).json()
  assert.equal(events.at(-1).data.actor,'access:alice')
  const audit=q.db.prepare("SELECT * FROM access_audit WHERE action='answer'").all()
  assert.equal(audit.filter(a=>a.outcome==='ok').length,1)
  assert.equal(audit.filter(a=>a.outcome==='denied').length,4)
  for(const secret of [token,approver.key,'private'])assert.ok(!JSON.stringify({audit,events}).includes(secret))
})

test('only SSH may record deliveries and each browser grant sees links for its own tasks',async t=>{
  const {q,project,post,issue,submit}=await setup(t)
  const uuid=randomUUID()
  const binding={project,nonce:randomUUID(),branch:'dsh/task-'+uuid,cwd:join(project,'dsh-task-'+uuid),base:'b'.repeat(40)}
  const {id,taskId}=q.command({...binding,op:'submit',prompt:'test'})
  const receipt={...binding,id,sha:'a'.repeat(40),url:'https://github.com/demo/repo/pull/42'}
  const viewer=issue('viewer',taskId)
  const other=issue('operator',submit().taskId)
  assert.throws(()=>q.command({...receipt,op:'delivery'}),/Invalid delivery/)
  q.change(id,'completed')
  assert.equal((await post(issue('operator'),'delivery',receipt)).status,404)
  q.command({...receipt,op:'delivery'})
  const info=await (await post(viewer,'overview')).json()
  assert.equal(info.rows[0].progress.delivery.url,receipt.url)
  assert.equal((await (await post(viewer,'read',{id})).json()).events.at(-1).data.sha,receipt.sha)
  assert.doesNotMatch(await (await post(other,'overview')).text(),/github.com/)
  assert.equal((await post(other,'read',{id})).status,403)
})

test('console script connects to the live service, confirms cancellation and clears the session',async t=>{
  const {url,submit,issue,q}=await setup(t)
  const job=submit()
  const grant=issue('operator',job.taskId)
  const html=await (await fetch(url)).text()
  const code=html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1]
  class Element {
    children=[]
    append(child){this.children.push(child)}
    replaceChildren(){this.children=[];this.textContent=''}
    setAttribute(){}
    focus(){}
  }
  const elements=Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(m=>[m[1],new Element()]))
  elements.workspace.hidden=true
  let confirm=false
  const requests=[]
  new Script(code).runInNewContext({
    document:{getElementById:id=>elements[id],createElement:()=>new Element()},
    fetch(path,options){requests.push(path);return fetch(url+path,options)},
    addEventListener(){},AbortSignal,confirm:()=>confirm,setTimeout(){},clearTimeout(){}
  })
  async function until(check){
    for(let i=0;i<100&&!check();i++)await new Promise(resolve=>setTimeout(resolve,10))
    assert.ok(check(),elements.error.textContent)
  }
  elements.key.value=grant.key
  elements.form.onsubmit({preventDefault(){}})
  await until(()=>elements.history.children.length)
  assert.equal(elements.workspace.hidden,false)
  assert.equal(elements.key.value,'')
  const cancel=elements.detail.children.find(el=>el.className==='danger')
  cancel.onclick()
  assert.equal(requests.length,2)
  confirm=true
  cancel.onclick()
  await until(()=>elements.history.children.length===3)
  assert.equal(q.get(job.id).phase,'cancelled')
  assert.deepEqual(requests,['/api/overview','/api/read','/api/cancel','/api/overview','/api/read'])
  elements.out.onclick()
  assert.equal(elements.workspace.hidden,true)
  assert.equal(elements.history.children.length,0)
  elements.refresh.onclick()
  assert.equal(requests.length,5)
})
