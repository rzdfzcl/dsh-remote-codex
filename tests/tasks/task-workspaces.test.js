import test from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chooseIsolation, enterTask, taskStatus, inspectTask, reviewTask, changeTask, checkpointEvents, checkpointSubmission } from '../../src/tasks/task-workspaces.js'
import { registerServerApi } from '../../src/server/server-api.js'
import { writeWorkspaceMeta,serverWorkspaceDir } from '../../src/server/server-config.js'
import { sharedThreadStore } from '../../src/codex/codex-threads.js'
import { RemoteCodexAdapter } from '../../src/codex/codex-bridge.js'
import { sessionProjectDirectory } from '../../src/codex/codex-sessions.js'
import { installRemoteFiles } from '../../src/server/remote-files.js'

function setup(t) {
  // Git expands Windows 8.3 aliases in --show-toplevel.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh task-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(root, { recursive: true, force: true })
  })
  const repo = join(root, 'project')
  mkdirSync(repo)
  const target = { serverId: 'test', remotePath: repo, isWindows: process.platform === 'win32' }
  const run = async (_, { cwd, args }) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
    return { code: r.status, stdout: r.stdout, stderr: r.stderr }
  }
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'file'), 'base')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-m', 'base')
  writeFileSync(join(repo, 'file'), 'dirty')
  return { target, git, run, start: (id, opts = {}) => enterTask(id, target, { run, ...opts }) }
}

test('preview reads the worktree belonging to the session that edited the file', async t => {
  const { target, start } = setup(t)
  chooseIsolation('edit', target, true)
  const lease = await start('edit')
  t.after(() => lease.release())
  const server = { id: target.serverId, host: 'example.org', dirName: 'test' }
  const ctx = { fiber: { entry: { options: { config: { servers: [server] } } } } }
  const workspaceRoot = join(serverWorkspaceDir(server), 'project')
  writeWorkspaceMeta(workspaceRoot, server, { path: target.remotePath })
  const files = { read() {}, config: { maxLines: 10 } }
  t.after(installRemoteFiles(ctx, files, (remote, req) => readFileSync(join(remote.remotePath, req.path), 'utf8')))
  writeFileSync(join(lease.cwd, 'file'), 'edited')
  const scope = { workspaceRoot, sessionId: 'edit' }
  assert.equal(await files.read(scope, 'file'), 'edited')
  assert.equal(await files.read(scope, join(lease.cwd, 'file')), 'edited')
  assert.equal(await files.read({ workspaceRoot, sessionId: 'direct' }, 'file'), 'dirty')
})

test('separate branches preserve the source and resume the original dirty worktree', async t => {
  const { target, start, run, git } = setup(t)
  for (const id of ['a', 'b']) chooseIsolation(id, target, true)
  const [a, b] = await Promise.all([start('a'), start('b')])
  assert.notEqual(a.cwd, b.cwd)
  assert.equal(sessionProjectDirectory('a', target, { remoteCwd: a.cwd }), a.cwd)
  assert.throws(() => sessionProjectDirectory('a', target, { remoteCwd: b.cwd }), /directory changed/)
  assert.equal(readFileSync(join(a.cwd, 'file'), 'utf8'), 'base')
  writeFileSync(join(a.cwd, 'file'), 'solution A')
  writeFileSync(join(b.cwd, 'file'), 'solution B')
  writeFileSync(join(a.cwd, 'new.txt'), 'new')
  assert.equal(readFileSync(join(target.remotePath, 'file'), 'utf8'), 'dirty')
  const changes = await inspectTask('a', target, run)
  assert.match(changes.diff, /solution A/)
  assert.doesNotMatch(changes.diff, /solution B/)
  assert.match(changes.untracked, /new.txt/)
  assert.equal(taskStatus('a').base, git('rev-parse', 'HEAD'))
  a.release(true)
  assert.equal(taskStatus('a').completed, true)
  b.release()
  assert.throws(() => chooseIsolation('a', target, false))
  const again = await start('a')
  a.release()
  assert.equal(taskStatus('a').phase, 'executing')
  assert.equal(taskStatus('a').completed, false)
  assert.equal(again.cwd, a.cwd)
  again.release()
  git('-C', a.cwd, 'switch', '-c', 'other')
  await assert.rejects(start('a'), /branch/i)
})

test('queue cancellation and duplicate starts cannot consume a slot', async t => {
  const { target, start } = setup(t)
  for (const id of ['one', 'two', 'three']) chooseIsolation(id, target, true)
  const first = await start('one', { limit: 1 })
  await assert.rejects(start('one'), /busy/)
  const controller = new AbortController()
  const second = start('two', { limit: 1, signal: controller.signal })
  const third = start('three', { limit: 1 })
  assert.equal(taskStatus('three').position, 2)
  controller.abort()
  await assert.rejects(second, { name: 'AbortError' })
  assert.equal(taskStatus('three').position, 1)
  first.release()
  const last = await third
  last.release()
  const plain = await start('plain')
  assert.equal(plain.cwd, target.remotePath)
  plain.release()
})

test('task route binds to the session project and protects existing threads', async t => {
  const { target, start } = setup(t)
  const cwd = join(process.env.DSH_HOME, 'marker')
  const server = { id: target.serverId, host: 'example.invalid', remotePath: target.remotePath }
  writeWorkspaceMeta(cwd, server, { path: target.remotePath })
  let handler
  const ctx = {
    fiber: { entry: { options: { config: { servers: [server] } } } },
    get(name) {
      if (name === 'sessions') return { get: id => id === 'project' && { header: { cwd } } }
      if (name === 'connection') return { fetch: { register(route) {
        if (route.path === '/api/dsh-remote-codex/task') handler = route.fetch
      } } }
    },
    inject(names, fn) { if (names.includes('connection')) fn(this) },
    effect(fn) { fn() },
  }
  registerServerApi(ctx)
  const request = (body, id = 'project') => handler(new Request(
    'http://localhost/api/dsh-remote-codex/task?sessionId=' + id,
    body ? { method: 'POST', body: JSON.stringify(body) } : {}))
  assert.equal((await request({ enabled: true }, 'local')).status, 400)
  if (!process.env.DSH_REMOTE_CODEX_MANAGED_SERVERS) {
    assert.equal((await request(undefined,'project&overview=1')).status,403)
    assert.equal((await request({op:'cancel',confirmed:true},'project&overview=1&job=other')).status,403)
  }
  assert.equal((await request({ enabled: 'true' })).status, 400)
  const enabled = await (await request({ enabled: true, root: 'ignored' })).json()
  assert.equal(enabled.task.root, target.remotePath)
  assert.equal((await (await request({ enabled: false })).json()).task, null)
  await request({ enabled: true })
  assert.equal((await request(undefined, 'project&changes=1')).status, 409)
  const lease = await start('project')
  assert.equal((await (await request()).json()).task.phase, 'executing')
  assert.equal((await request({ enabled: false })).status, 400)
  lease.release(true)
  assert.equal((await (await request()).json()).task.completed, true)
  const invalid = await request({ op:'commit', confirmed:true, token:'invented', paths:['file'] })
  assert.equal(invalid.status,400)
  assert.match((await invalid.json()).error,/review/)

  // A changed project must stop the adapter before any SSH submission.
  writeWorkspaceMeta(cwd, server, { path: target.remotePath + '-changed' })
  const stream = new RemoteCodexAdapter(ctx).stream({ sessionId: 'project',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] })
  await assert.rejects(stream.next(), /project changed/)
  assert.equal(taskStatus('project').active, false)
  writeWorkspaceMeta(cwd, server, { path: target.remotePath })
  sharedThreadStore().set('project', 'existing')
  assert.equal((await request({ enabled: true })).status, 409)
  assert.equal((await (await request()).json()).available, true)
})

test('task center discovers managed project markers without chat and refuses stale server selections',async t=>{
  const {target}=setup(t)
  const previous=process.env.DSH_REMOTE_CODEX_MANAGED_SERVERS
  process.env.DSH_REMOTE_CODEX_MANAGED_SERVERS='test'
  t.after(()=>{
    if(previous===undefined)delete process.env.DSH_REMOTE_CODEX_MANAGED_SERVERS
    else process.env.DSH_REMOTE_CODEX_MANAGED_SERVERS=previous
  })
  const server={id:'test',name:'Primary',host:'example.invalid',remotePath:target.remotePath,dirName:'test',privateKeyPath:'private-key-path'}
  const disabled={...server,id:'disabled',dirName:'disabled'}
  for (const item of [server,disabled]){
    const cwd=join(serverWorkspaceDir(item),'repo')
    mkdirSync(cwd,{recursive:true})
    writeWorkspaceMeta(cwd,item,{path:item.remotePath})
  }
  let handler
  const ctx={
    fiber:{entry:{options:{config:{servers:[server,disabled]}}}},
    get(name){
      if(name==='connection')return {fetch:{register(route){
        if(route.path==='/api/dsh-remote-codex/task')handler=route.fetch
      }}}
      if(name==='sessions')throw new Error('Must not need a chat session')
    },
    inject(names,fn){if(names.includes('connection'))fn(this)},
    effect(fn){fn()},
  }
  registerServerApi(ctx)
  const get=query=>handler(new Request('http://localhost/api/dsh-remote-codex/task?'+query))
  const {projects}=await (await get('projects=1')).json()
  assert.equal(projects.length,1)
  assert.equal(projects[0].remotePath,target.remotePath)
  assert.doesNotMatch(JSON.stringify(projects),/private-key-path|codex-workspaces/)
  const query='projectKey='+projects[0].key+'&overview=1'
  const invalid=await get(query+'&before=-1')
  assert.equal(invalid.status,400)
  assert.match((await invalid.json()).error,/cursor/)
  assert.equal((await get('projectKey=arbitrary&overview=1')).status,403)
  server.host='replacement.invalid'
  assert.equal((await get(query)).status,403)
  process.env.DSH_REMOTE_CODEX_MANAGED_SERVERS=''
  assert.deepEqual((await (await get('projects=1')).json()).projects,[])
})

test('delivery confirmation is bound to a session, single use and mutually exclusive with execution', async t=>{
  const { target,start } = setup(t)
  chooseIsolation('delivery',target,true)
  const lease = await start('delivery')
  const data = { head:'a'.repeat(40),signature:'reviewed',repo:'demo/repo' }
  const { token } = await reviewTask('delivery',target,async ()=>data)
  const confirm = { op:'publish',token,confirmed:true,head:'ignored',repo:'ignored' }
  const idle = async ()=>{}
  await assert.rejects(changeTask('delivery',target,confirm,idle),/busy/)
  lease.release(true)
  await assert.rejects(changeTask('delivery',target,{ ...confirm,confirmed:false },idle),/Confirmation/)
  await assert.rejects(changeTask('other',target,confirm,idle),/review/)
  const result = await changeTask('delivery',target,confirm,idle,async (_,task,op)=>{
    assert.equal(op.head,data.head)
    assert.equal(op.repo,data.repo)
    await assert.rejects(start('delivery'),/busy/)
    return {sha:op.head,url:'https://github.com/demo/repo/pull/7'}
  })
  assert.equal(taskStatus('delivery').delivery.url,result.url)
  assert.equal(taskStatus('delivery').active,false)
  await assert.rejects(changeTask('delivery',target,confirm,idle),/review/)
  const retry = await reviewTask('delivery',target,async ()=>data)
  await assert.rejects(changeTask('delivery',target,{ ...confirm,token:retry.token },async ()=>{
    throw new Error('Remote task still running')
  }),/still running/)
  assert.equal(taskStatus('delivery').active,false)
})

test('managed checks survive reopen and a new submission resets the previous results',async t=>{
  const {target,start}=setup(t)
  chooseIsolation('checks',target,true,true)
  const lease=await start('checks')
  const nonce=checkpointSubmission('checks',target)
  const page={
    job:{ id:'job',project:target.remotePath,cwd:lease.cwd,phase:'completed',thread:'thread',turn:'turn' },
    events:[
      {seq:2,kind:'environment/ready',data:{version:'v2',key:'abc',warm:true}},
      {seq:3,at:10,kind:'environment/result',data:{stage:'setup',status:'passed',code:0}},
      {seq:7,at:20,kind:'environment/result',data:{stage:'test',status:'failed',code:3,elapsed:130,stdout:'private'}},
    ],
  }
  checkpointEvents('checks',target,nonce,0,page)
  lease.release()
  const saved=taskStatus('checks',target)
  assert.equal(saved.progress.environment.version,'v2')
  assert.equal(saved.progress.setup.status,'passed')
  assert.deepEqual(saved.progress.test,{status:'failed',at:20,code:3,elapsed:130})
  assert.equal(saved.receipts[0].phase,'completed')
  const next=await start('checks')
  checkpointSubmission('checks',target)
  assert.equal(taskStatus('checks',target).progress,undefined)
  next.release()
})

test('managed PR receipt survives lost acknowledgement and a follow-up without publishing again',async t=>{
  const {openQueue}=await import('../../src/managed/managed-queue.mjs')
  const {managedStatus}=await import('../../src/managed/managed-client.js')
  let q
  t.after(()=>q?.db.close())
  const {target,start}=setup(t)
  q=openQueue(join(process.env.DSH_HOME,'queue'))
  const id='publication'
  const project=target.remotePath
  const run=async(_,command)=>q.command({...command,project})
  chooseIsolation(id,target,true,true)
  async function submit(){
    const lease=await start(id)
    const nonce=checkpointSubmission(id,target)
    const {base,branch,cwd}=taskStatus(id,target)
    const job=await run(target,{op:'submit',nonce,base,branch,cwd,prompt:'sample'})
    q.change(job.id,'completed')
    lease.release()
    return {nonce,base,branch,cwd,id:job.id}
  }
  const first=await submit()
  const info={head:'a'.repeat(40),signature:'checked',repo:'demo/repo'}
  const {token}=await reviewTask(id,target,async()=>info)
  let publications=0
  const published=await changeTask(id,target,{token,op:'publish',confirmed:true},
    task=>managedStatus(id,target,task,{},run),async()=>{
      publications++
      return {sha:info.head,url:'https://github.com/demo/repo/pull/7'}
    })
  const flush=fn=>managedStatus(id,target,taskStatus(id,target),{},fn)
  const uncertain=await flush(async(target,cmd)=>{
    const result=await run(target,cmd)
    if(cmd.op==='delivery')throw new Error('SSH connection lost after write')
    return result
  })
  assert.equal(uncertain.deliveryPending,true)
  const second=await submit()
  assert.equal((await flush(run)).deliveryPending,false)
  assert.equal(publications,1)
  const rows=(await run(target,{op:'overview'})).rows
  assert.equal(rows[0].id,second.id)
  assert.equal(rows[0].progress.delivery,undefined)
  assert.equal(rows[1].progress.delivery.sha,published.sha)
  assert.equal(rows[1].progress.delivery.url,published.url)
  const events=(await run(target,{op:'read',id:first.id})).events
  assert.equal(events.filter(e=>e.kind==='delivery').length,1)
  for(const invalid of [{id:second.id},{branch:project},{url:'javascript:alert(1)'},{sha:'unknown'}]){
    await assert.rejects(run(target,{op:'delivery',...first,...published,...invalid}),/Invalid delivery/)
  }
})
