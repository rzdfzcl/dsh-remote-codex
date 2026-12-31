import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, realpathSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { openQueue } from '../../src/managed/managed-queue.mjs'
import { startWorker } from '../../src/managed/managed-worker.mjs'
import { chooseIsolation, enterTask, taskStatus, checkpointEvents } from '../../src/tasks/task-workspaces.js'
import { submitManaged, managedStatus, projectOperation } from '../../src/managed/managed-client.js'
import { syncManagedReplies, mappedRemoteThread } from '../../src/codex/codex-sessions.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'dsh-worker-'))
  const project = join(dir,'project')
  const q = openQueue(dir)
  let stop
  t.after(() => { stop?.(); q.db.close(); rmSync(dir,{recursive:true,force:true}) })
  const command = args => q.command({ project, ...args })
  const submit = (cwd = join(dir,randomUUID())) => command({ op:'submit', prompt:'private prompt', cwd, nonce:randomUUID() })
  const calls = []
  let notify, serverStatus = 'inProgress'
  const connect = (cwd,receive) => {
    notify = (method,params = {},id) => receive({ method,id,params:{ threadId:'th',turnId:'turn',...params } })
    return {
      close(){}, send(message) { calls.push(message) },
      async request(method, params) {
        calls.push({method,params})
        if (method === 'turn/start') {
          notify('item/started',{ item:{ type:'commandExecution',id:'cmd',command:'private command' } })
          return { turn:{ id:'turn',status:'inProgress' } }
        }
        if (method === 'thread/start') return { thread:{ id:'th',cwd,turns:[] } }
        if (method.startsWith('thread/')) return { thread:{ id:'th',cwd,turns:[{ id:'turn',status:serverStatus }] } }
      },
    }
  }
  const start = (options={}) => { stop = startWorker(dir,{ limit:1, connect, verify(){}, interval:10,...options }) }
  async function waitFor(id,phase) {
    for (let i=0;i<100;i++) {
      if (q.get(id).phase === phase) return
      await sleep(10)
    }
    assert.equal(q.get(id).phase,phase)
  }
  return { dir,project,q,command,submit,start,stop:()=>stop(),calls,notify:(...args)=>notify(...args),
    setStatus:value=>{ serverStatus=value },waitFor }
}

test('expired approvals fail closed and duplicate server requests cannot reopen them',async t=>{
  const {submit,start,waitFor,notify,calls,command}=setup(t)
  const {id}=submit()
  start({approvalMs:150})
  await waitFor(id,'running')
  const request=()=>notify('item/commandExecution/requestApproval',{command:'example'},123)
  request()
  const [{token}]=command({op:'read',id}).approvals
  await waitFor(id,'running')
  assert.equal(calls.find(call=>call.id===123).result.decision,'decline')
  request()
  assert.throws(()=>command({op:'answer',id,token,decision:'accept'}),/unavailable/)
  const result=command({op:'read',id})
  assert.deepEqual(result.approvals,[])
  assert.equal(result.events.filter(e=>e.kind==='approvalExpired').length,1)
})

test('submission survives client exit, deduplicates and scopes events to the project',t => {
  const { dir,project,q,command } = setup(t)
  const args = { op:'submit', nonce:randomUUID(), cwd:dir, prompt:'private prompt' }
  const client = openQueue(dir)
  const { id } = client.command({ ...args,project })
  client.db.close()
  assert.equal(command(args).id,id)
  assert.throws(()=>command({ ...args,prompt:'edited' }),/reused/)
  assert.throws(()=>command({ ...args,nonce:randomUUID() }),/UNIQUE/)
  assert.throws(()=>command({ op:'read',id,project:dir }),/unavailable/)
  assert.equal(command({ op:'cancel',id }).phase,'cancelled')
  assert.equal(q.claim(1),undefined)
  const events = command({ op:'read',id }).events
  assert.deepEqual(events.map(e=>e.kind),['queued','cancelRequested','cancelled'])
  assert.deepEqual(command({ op:'read',id,after:events[0].seq }).events,events.slice(1))
  assert.doesNotMatch(JSON.stringify(events),/private/)
})

test('two clients share stable task history with project-scoped pages and no prompt or pending command',async t=>{
  const { dir,project,command,submit,start,waitFor,notify }=setup(t)
  const second = { command(args) {
    const client=openQueue(dir)
    try { return client.command(args) } finally { client.db.close() }
  } }
  const taskId=randomUUID()
  const cwd=join(dir,'dsh-task-'+taskId)
  const branch='dsh/task-'+taskId
  const base='a'.repeat(40)
  const args={op:'submit',nonce:randomUUID(),cwd,branch,base,prompt:'secret prompt',thread:'shared'}
  const first=command(args)
  assert.ok(first.taskId)
  assert.throws(()=>command({...args,cwd:join(dir,'other'),base:null,branch:null,nonce:randomUUID()}),/active task/)
  command({op:'cancel',id:first.id})
  assert.throws(()=>command({...args,base:'b'.repeat(40),nonce:randomUUID()}),/baseline/)
  const next=command({...args,thread:null,nonce:randomUUID()})
  assert.equal(next.taskId,first.taskId)
  assert.notEqual(next.id,first.id)
  for(let i=0;i<25;i++) submit()
  start()
  await waitFor(next.id,'running')
  notify('item/commandExecution/requestApproval',{command:'secret command'},9)
  const page=second.command({op:'overview',project})
  assert.equal(page.workerOnline,true)
  assert.equal(page.rows.length,25)
  const older=second.command({op:'overview',project,before:page.next})
  assert.deepEqual(older.rows.map(row=>row.id),[next.id,first.id])
  assert.equal(older.rows[0].pending,1)
  assert.equal(older.rows[0].phase,'waiting')
  assert.equal(older.rows[0].base,base)
  assert.equal(older.rows[0].branch,branch)
  assert.equal(older.next,null)
  assert.doesNotMatch(JSON.stringify(older),/secret|payload|nonce/)
  assert.deepEqual(second.command({op:'overview',project:dir}).rows,[])
  assert.throws(()=>second.command({op:'overview',project,before:-1}),/Invalid page/)
})

test('project inspector binds approvals, cancellation and descending activity to one receipt',async t=>{
  const {dir,project,q,submit,start,waitFor,notify,calls}=setup(t)
  const first=submit()
  const other=submit()
  const query=new URLSearchParams({job:first.id,task:first.taskId})
  const run=async(target,args)=>q.command({...args,project:target.remotePath})
  const inspect=(action,params=query,path=project)=>projectOperation({remotePath:path},params,action,run)
  start()
  await waitFor(first.id,'running')
  for(let n=0;n<125;n++)q.event(first.id,'item/completed',{type:'fileChange',id:String(n)})
  notify('item/commandExecution/requestApproval',{command:'git status'},17)
  const page=await inspect()
  assert.equal(page.events.length,100)
  assert.equal(page.events[0].kind,'waiting')
  assert.equal(page.more,true)
  const earlier=await inspect(undefined,new URLSearchParams({...Object.fromEntries(query),before:page.events.at(-1).seq}))
  assert.equal(earlier.more,false)
  assert.equal(earlier.events.at(-1).kind,'queued')
  const all=[...page.events,...earlier.events].map(e=>e.seq)
  assert.deepEqual(all,q.db.prepare('SELECT seq FROM events WHERE job=? ORDER BY seq DESC').all(first.id).map(e=>e.seq))
  const [approval]=page.approvals
  const answer={op:'answer',token:approval.token,decision:'accept',confirmed:true}
  const cancel={op:'cancel',confirmed:true}
  const mismatched=new URLSearchParams({job:other.id,task:first.taskId})
  await assert.rejects(inspect(undefined,mismatched),/binding/)
  await assert.rejects(inspect(cancel,mismatched),/binding/)
  await assert.rejects(inspect(answer,query,dir),/unavailable/)
  await assert.rejects(inspect({...answer,id:other.id}),/confirmed/)
  await assert.rejects(inspect({...cancel,confirmed:false}),/confirmed/)
  await assert.rejects(inspect({...answer,decision:'acceptForSession'}),/Invalid/)
  await assert.rejects(inspect({op:'submit',confirmed:true}),/confirmed/)
  await assert.rejects(inspect(answer,new URLSearchParams({job:other.id,task:other.taskId})),/unavailable/)
  assert.equal(q.get(first.id).phase,'waiting')
  await inspect(answer)
  await waitFor(first.id,'running')
  assert.equal(calls.find(c=>c.id===17).result.decision,'accept')
  await assert.rejects(inspect(answer),/unavailable/)
  await inspect(cancel)
  assert.equal(q.get(first.id).cancel,1)
  assert.equal(q.get(other.id).phase,'queued')
  assert.equal(q.get(other.id).cancel,0)
  assert.equal((await inspect()).events[0].kind,'cancelRequested')
})

test('worker keeps the slot through cancellation, approves once and advances FIFO on terminal event',async t => {
  const { dir,q,submit,command,start,waitFor,notify,calls } = setup(t)
  const { id } = submit()
  const second = submit()
  start()
  assert.throws(()=>startWorker(dir),/already running/)
  await waitFor(id,'running')
  notify('item/commandExecution/requestApproval',{command:'git status'},123)
  const { approvals,events } = command({ op:'read',id })
  assert.doesNotMatch(JSON.stringify(events),/private/)
  const answer = { op:'answer',id,token:approvals[0].token,decision:'accept' }
  command(answer)
  assert.throws(()=>command(answer),/unavailable/)
  await waitFor(id,'running')
  assert.equal(calls.filter(c=>c.id===123).length,1)
  command({ op:'cancel',id })
  await sleep(50)
  assert.equal(calls.filter(c=>c.method==='turn/interrupt').length,1)
  assert.equal(q.get(second.id).phase,'queued')
  notify('turn/completed',{ turn:{ id:'turn',status:'interrupted' } })
  await waitFor(second.id,'running')
  assert.equal(q.get(id).phase,'interrupted')
})

test('restart reconciles exact turn without repeating the prompt',async t => {
  const { submit,start,stop,setStatus,waitFor,calls } = setup(t)
  const { id } = submit()
  start()
  await waitFor(id,'running')
  stop()
  setStatus('completed')
  start()
  await waitFor(id,'completed')
  assert.equal(calls.filter(c=>c.method==='turn/start').length,1)
})

for (const scenario of ['completed', 'moved', 'duplicate', 'changedOnResume']) {
  test('known managed turn checks its original history before resume: ' + scenario, { timeout: 5000 }, async t => {
    const { q, submit, start, waitFor, command } = setup(t)
    const { id, cwd } = submit()
    q.claim(1)
    q.atomic(() => q.change(id, 'running', 'th', 'original'))
    const calls = []
    const checked = Promise.withResolvers()
    start({ connect: () => ({
      send() {}, close() { checked.resolve() },
      async request(method, params) {
        calls.push(method)
        if (method === 'initialize') return {}
        if (method === 'thread/read') return { thread: { id: 'th', cwd: scenario === 'moved' ? join(cwd, 'other') : cwd } }
        if (method === 'thread/resume') return { thread: { id: 'th', cwd: join(cwd, 'other') } }
        if (method !== 'thread/turns/list') throw new Error('Unexpected operation')
        const turn = { id: 'original', status: scenario === 'changedOnResume' ? 'inProgress' : 'completed' }
        if (params.cursor) return { data: [turn] }
        return { data: scenario === 'duplicate' ? [turn] : [{ id: 'earlier' }], nextCursor: 'last' }
      },
    }) })
    await checked.promise
    await waitFor(id, scenario === 'completed' ? 'completed' : 'unknown')
    assert.equal(q.get(id).turn, 'original')
    const expected = ['initialize', 'thread/read']
    if (scenario !== 'moved') expected.push('thread/turns/list', 'thread/turns/list')
    if (scenario === 'changedOnResume') expected.push('thread/resume')
    assert.deepEqual(calls, expected)
    assert.equal(command({ op: 'read', id }).events.filter(e => e.kind === 'unknown').length, 1)
  })
}

test('status pages capture terminal-only activity and token counts without command output or prompts',async t => {
  const { submit,command,start,waitFor,notify } = setup(t)
  const { id } = submit()
  const other = submit()
  assert.equal(command({ op:'read',id:other.id }).job.position,2)
  start()
  await waitFor(id,'running')
  for (let n=0;n<203;n++) notify('item/completed',{
    item:{ type:'commandExecution',id:'tool-'+n,command:'private',aggregatedOutput:'private' },
  })
  notify('thread/tokenUsage/updated',{ tokenUsage:{ last:{ inputTokens:130,outputTokens:45,cachedInputTokens:80 } } })
  notify('turn/completed',{ turn:{ id:'turn',status:'completed',items:[
    { type:'commandExecution',id:'tool-202' },{ type:'agentMessage',id:'reply',text:'private' },
  ] } })
  const events = []
  for (let page=0;page<3;page++) {
    const data = command({ op:'read',id,after:events.at(-1)?.seq || 0 })
    assert.equal(data.more,page < 2)
    events.push(...data.events)
  }
  assert.equal(events.filter(e=>e.kind==='item/completed').length,204)
  assert.equal(events.at(-3).data.outputTokens,45)
  assert.equal(events.at(-2).data.id,'reply')
  assert.equal(events.at(-1).kind,'completed')
  assert.doesNotMatch(JSON.stringify(events),/private/)
})

test('only undispatched work is requeued on restart, lost acknowledgement stays unknown',async t => {
  const { q,submit,start,waitFor,calls } = setup(t)
  const { id } = submit()
  q.claim(1)
  q.atomic(()=>q.change(id,'submitting','th'))
  const next = submit()
  start()
  await waitFor(id,'unknown')
  assert.equal(q.get(next.id).phase,'queued')
  assert.equal(calls.length,0)
  assert.equal(q.get(id).receiptIssue,'legacy')
})

test('process exits at turn/start before saving a receipt and recovers without replay',async t=>{
  const {dir,q,submit,start,waitFor}=setup(t)
  const {id,cwd}=submit()
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import { startWorker } from '../../src/managed/managed-worker.mjs'
    import { writeSync } from 'node:fs'
    startWorker(process.argv[1],{verify(){},connect:cwd=>({
      send(){}, close(){},
      async request(method,params){
        if(method==='thread/start') return {thread:{id:'th',cwd}}
        if(method==='turn/start'){
          writeSync(1,params.clientUserMessageId)
          process.exit(9)
        }
      }
    })})
  `,dir],{cwd:new URL('.',import.meta.url),encoding:'utf8',timeout:10000})
  assert.equal(child.status,9,child.stderr)
  assert.equal(q.get(id).phase,'submitting')
  const calls=[]
  start({connect:()=>({
    send(){},close(){},
    async request(method){
      calls.push(method)
      if(method==='thread/read') return {thread:{id:'th',cwd,turns:[
        {id:'actual',status:'completed',items:[{type:'userMessage',clientId:child.stdout}]},
      ]}}
    },
  })})
  await waitFor(id,'completed')
  assert.equal(q.get(id).turn,'actual')
  assert.deepEqual(calls,['initialize','thread/read'])
})

for (const scenario of ['last', 'duplicate', 'cycle', 'offline', 'missingDirectory']) {
  test('managed metadata-only submission recovery: ' + scenario, async t => {
    const { q, submit, start, waitFor } = setup(t)
    const { id, cwd } = submit()
    q.claim(1)
    const marker = randomUUID()
    q.atomic(() => {
      q.db.prepare('INSERT INTO submission_markers(job,marker) VALUES(?,?)').run(id, marker)
      q.change(id, 'submitting', 'th')
    })
    const calls = []
    const item = { type: 'userMessage', clientId: marker }
    start({ connect: () => ({
      close() {}, send() {},
      async request(method, params) {
        calls.push(method)
        if (method === 'initialize') return {}
        if (method === 'thread/read') return { thread: { id: 'th', cwd: scenario === 'missingDirectory' ? null : cwd } }
        if (method !== 'thread/turns/list') throw new Error('Unexpected mutation')
        if (!params.cursor) return { data: [{ id: 'old', status: 'completed', items: scenario === 'last' ? [] : [item] }], nextCursor: 'next' }
        if (scenario === 'cycle') return { data: [], nextCursor: 'next' }
        if (scenario === 'offline') throw new Error('offline')
        return { data: [{ id: 'found', status: 'completed', items: [item] }] }
      },
    }) })
    if (scenario === 'last') {
      await waitFor(id, 'completed')
      assert.equal(q.get(id).turn, 'found')
    } else {
      for (let i = 0; i < 50 && q.get(id).receiptIssue === 'pending'; i++) await sleep(10)
      const job = q.get(id)
      assert.equal(job.phase, 'unknown')
      assert.equal(job.turn, null)
      assert.equal(job.receiptIssue, scenario === 'missingDirectory' ? 'mismatch' : scenario === 'duplicate' ? 'duplicate' : 'unavailable')
    }
    const reads = ['initialize', 'thread/read']
    if (scenario !== 'missingDirectory') reads.push('thread/turns/list', 'thread/turns/list')
    assert.deepEqual(calls, reads)
  })
}

test('managed submission refuses an unverified directory even after re-reading the thread', async t => {
  const { submit, start, waitFor } = setup(t)
  const { id } = submit()
  const calls = []
  start({ connect: () => ({
    close() {}, send() {},
    async request(method) {
      calls.push(method)
      if (method === 'turn/start') throw new Error('unexpected submission')
      return { thread: { id: 'th' } }
    },
  }) })
  await waitFor(id, 'failed')
  assert.deepEqual(calls, ['initialize', 'thread/start', 'thread/read'])
})

for (const scenario of ['unique','none','duplicate','wrongDirectory','wrongThread']) {
  test('lost managed acknowledgement after restart: ' + scenario, async t => {
    const {q,submit,start,stop,waitFor,command}=setup(t)
    const {id,cwd}=submit()
    const calls=[]
    let marker
    const connect=()=>({
      close(){}, send(){},
      async request(method,params) {
        calls.push(method)
        if (method==='thread/start') return {thread:{id:'th',cwd}}
        if (method==='turn/start') {
          marker=params.clientUserMessageId
          throw new Error('lost reply')
        }
        if (method==='thread/read') {
          const message={type:'userMessage',clientId:marker}
          const items=scenario==='none'?[]:scenario==='duplicate'?[message,message]:[message]
          return {thread:{id:scenario==='wrongThread'?'other':'th',cwd:scenario==='wrongDirectory'?join(cwd,'other'):cwd,
            turns:[{id:'matched',status:'completed',items},{id:'latest',status:'completed',items:[]}]}}
        }
      },
    })
    start({connect})
    await waitFor(id,'unknown')
    stop()
    assert.match(marker,/^[a-f0-9-]{36}$/)
    start({connect})
    await sleep(50)
    assert.equal(calls.filter(m=>m==='turn/start').length,1)
    assert.equal(calls.filter(m=>m==='thread/read').length,1)
    assert.ok(!calls.includes('thread/resume'))
    const {job}=command({op:'read',id})
    if (scenario==='unique') {
      assert.equal(job.phase,'completed')
      assert.equal(job.turn,'matched')
    } else {
      assert.equal(job.phase,'unknown')
      assert.equal(job.turn,null)
      assert.equal(job.receiptIssue,scenario.startsWith('wrong')?'mismatch':scenario)
      assert.equal(command({op:'overview'}).rows[0].receiptIssue,job.receiptIssue)
    }
  })
}

test('a separate submitting process exits before a verified Git task runs and another client recovers its receipt',async t => {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()),'dsh managed-'))
  const project = join(home,'project')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let stop
  t.after(() => {
    stop?.()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home,{recursive:true,force:true})
  })
  mkdirSync(project)
  const git = (cwd,args) => execFileSync('git',args,{ cwd,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe'] })
  git(project,['init','-b','main'])
  git(project,['-c','user.email=test@example.org','-c','user.name=Test','commit','--allow-empty','-m','base'])
  const target = { serverId:'host',remotePath:project,isWindows:process.platform === 'win32' }
  const session = randomUUID()
  chooseIsolation(session,target,true,true)
  const lease = await enterTask(session,target,{ run:async (_,{cwd,args}) => ({ code:0,stdout:git(cwd,args) }) })
  const cli = fileURLToPath(new URL('../../src/managed/managed-queue.mjs',import.meta.url))
  const run = async (_,args) => JSON.parse(execFileSync(process.execPath,[cli],{
    windowsHide:true,encoding:'utf8',env:{ ...process.env,USERPROFILE:home,HOME:home },
    input:JSON.stringify({ project,...args }),stdio:['pipe','pipe','pipe'],
  }))
  const options = { prompt:'测试离线提交',permissions:{ sandbox:'read-only',approval:'on-request' } }
  await assert.rejects(submitManaged(session,target,options,async (...args) => {
    const result = await run(...args)
    if (args[1].op === 'submit') throw new Error('lost acknowledgement')
    return result
  }),/unknown/)
  lease.release()
  const task = taskStatus(session,target)
  const read = () => managedStatus(session,target,task,{},run)
  const { job,workerOnline } = await read()
  assert.equal(workerOnline,false)
  assert.equal(job.phase,'queued')
  assert.equal((await run(null,{ op:'list' })).length,1)
  const calls = []
  stop = startWorker(join(home,'.dsh-remote-codex'),{ connect(cwd) {
    return { close(){},send(){},async request(method,params) {
      calls.push({ method,params })
      if (method === 'thread/start') return { thread:{ id:'offline',cwd,turns:[] } }
      if (method === 'turn/start') return { turn:{ id:'receipt',status:'completed' } }
    } }
  } })
  await sleep(10)
  assert.equal((await read()).job.phase,'completed')
  assert.equal((await read()).workerOnline,true)
  assert.equal(calls.find(c=>c.method==='thread/start').params.sandbox,'read-only')
  assert.equal(calls.find(c=>c.method==='turn/start').params.input[0].text,options.prompt)
  assert.equal((await read()).job.turn,'receipt')
  const saved = taskStatus(session,target)
  assert.equal(saved.receipts.length,1)
  const page = await run(null,{ op:'read',id:job.id })
  assert.equal(saved.progress.seq,page.events.at(-1).seq)
  assert.equal(checkpointEvents(session,target,task.nonce,0,page).stale,true)
  assert.throws(() => checkpointEvents(session,target,task.nonce,saved.progress.seq,{
    ...page,events:[{ seq:saved.progress.seq+1,kind:'usage',data:{inputTokens:123} },page.events[0]],
  }),/Out-of-order/)
  assert.deepEqual(taskStatus(session,target).progress,saved.progress)
  const turns = [
    { id:'unrelated',status:'completed',items:[{ type:'agentMessage',text:'unrelated' }] },
    { id:'receipt',status:'completed',items:[
      { type:'userMessage',text:options.prompt },
      { type:'agentMessage',text:'first' },
      { type:'agentMessage',text:'second' },
    ] },
  ]
  const events = []
  const live = { phase:{kind:'running'},session:{
    readEvents:async () => events,
    append(type,data) { events.push({type,data,seq:events.length}) },
  } }
  let flushFailed = true
  const ctx = { get(name) {
    if (name === 'agents') return { get:()=>live }
    if (name === 'sessions') return { async flush() { if (flushFailed) throw new Error('disk unavailable') } }
  } }
  const sync = (cwd=task.cwd) => syncManagedReplies(ctx,session,target,saved,async () => ({
    threads:[{ id:'offline',cwd,turns }],
  }))
  assert.equal(await sync(project),'unavailable')
  assert.equal(await sync(),'deferred')
  assert.equal(events.length,0)
  live.phase = { kind:'idle',lastTurn:1 }
  assert.equal(await sync(),'unavailable')
  assert.equal(mappedRemoteThread(session),undefined)
  flushFailed = false
  assert.deepEqual(await Promise.all([sync(),sync()]),['synced','synced'])
  assert.deepEqual(mappedRemoteThread(session).knownRemoteTurnIds,['receipt'])
  assert.equal(events.filter(e=>e.type==='user/message').length,0)
  assert.deepEqual(events.filter(e=>e.type==='assistant/message').map(e=>e.data.message.content[0].text),['first\n\nsecond'])
  assert.equal(live.phase.lastTurn,2)
})
