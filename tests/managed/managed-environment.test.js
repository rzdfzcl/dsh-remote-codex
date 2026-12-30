import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { openQueue } from '../../src/managed/managed-queue.mjs'
import { startWorker } from '../../src/managed/managed-worker.mjs'
import { projectProfile,prepareEnvironment,stepCommand } from '../../src/managed/managed-environment.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()),'dsh-environment-'))
  const project = join(dir,'project')
  const cwd = join(dir,'task')
  mkdirSync(project)
  mkdirSync(cwd)
  const lock = value => writeFileSync(join(cwd,'package-lock.json'),value)
  lock('dependencies-v1')
  const profile = { project, version:'fixture-v1', runtime:'node@'+process.versions.node,
    trustedHost:true,network:'host',lockfiles:['package-lock.json'],
    setup:['node','-e',"require('node:fs').writeFileSync(process.env.DSH_TASK_CACHE+'/input','ok')"],
    test:['node','-e',"if(require('node:fs').readFileSync(process.env.DSH_TASK_CACHE+'/input','utf8')!=='ok') process.exit(1)"] }
  const configure = overrides => writeFileSync(join(dir,'environments.json'),
    JSON.stringify({schema:1,projects:[{ ...profile,...overrides }]}))
  configure({})
  const queue = openQueue(dir)
  let stop,starts=0
  const start = (onTurn=()=>{}) => {
    stop = startWorker(dir,{ interval:15, verify(){},connect:()=>({
      close(){},send(){},
      async request(method) {
        if (method==='thread/start') return {thread:{id:'thread',cwd,turns:[]}}
        if (method==='turn/start') {
          starts++
          onTurn()
          return {turn:{id:'t'+starts,status:'completed'}}
        }
      },
    }) })
  }
  t.after(()=>{
    stop?.()
    queue.db.close()
    rmSync(dir,{recursive:true,force:true,maxRetries:5})
  })
  const command = body=>queue.command({project,...body})
  const submit = (sandbox='workspace-write')=>command({op:'submit',cwd,nonce:randomUUID(),prompt:'secret prompt',sandbox}).id
  async function wait(id,phase) {
    for (let n=0;n<300;n++) {
      const job=queue.get(id)
      if (job.phase===phase) return command({op:'read',id})
      await sleep(20)
    }
    assert.fail('Expected '+phase+', got '+queue.get(id).phase)
  }
  return { project,dir,cwd,lock,configure,start,submit,wait,command,queue,starts:()=>starts }
}

const metadata = page=>page.events.find(row=>row.kind==='environment/ready').data
const results = page=>page.events.filter(row=>row.kind==='environment/result').map(row=>row.data)

test('real setup and test reuse the dependency cache only for matching inputs',async t=>{
  const { start,submit,wait,lock,configure } = fixture(t)
  start()
  const first = await wait(submit(),'completed')
  assert.deepEqual(results(first).map(r=>[r.stage,r.status]),[['setup','passed'],['test','passed']])
  const cold=metadata(first)
  assert.equal(cold.warm,false)
  const warm=metadata(await wait(submit(),'completed'))
  assert.equal(warm.warm,true)
  assert.equal(warm.key,cold.key)
  lock('dependencies-v2')
  const changed=metadata(await wait(submit(),'completed'))
  assert.equal(changed.warm,false)
  assert.notEqual(changed.key,warm.key)
  configure({version:'fixture-v2'})
  const newer=metadata(await wait(submit(),'completed'))
  assert.notEqual(newer.key,changed.key)
  assert.equal(newer.warm,false)
})

test('setup failure blocks prompt submission and check failure preserves the actual completed turn',async t=>{
  const { configure,start,submit,wait,starts,command } = fixture(t)
  const failed = ['node','-e',"console.error('SECRET_DONT_LOG');process.exit(12)"]
  configure({setup:failed})
  start()
  const first = await wait(submit(),'failed')
  assert.equal(starts(),0)
  assert.equal(results(first)[0].code,12)
  configure({test:failed})
  const second = await wait(submit(),'completed')
  assert.equal(second.job.turn,'t1')
  assert.equal(results(second)[1].status,'failed')
  assert.equal(results(second)[1].code,12)
  const overview=command({op:'overview'})
  assert.equal(overview.rows[0].progress.test.code,12)
  assert.equal(overview.rows[0].progress.environment.version,'fixture-v1')
  assert.doesNotMatch(JSON.stringify(overview),/SECRET_DONT_LOG|secret prompt/)
  assert.doesNotMatch(JSON.stringify([first,second]),/SECRET_DONT_LOG|secret prompt/)
})

test('invalid, changed, and read-only incompatible profiles fail before running code',async t=>{
  const { configure,start,submit,wait,starts } = fixture(t)
  const job=submit()
  configure({version:'unexpected'})
  start()
  assert.ok((await wait(job,'failed')).events.some(row=>row.data.reason==='profileMismatch'))
  await wait(submit('read-only'),'failed')
  for (const options of [{trustedHost:false},{lockfiles:['../outside']},{network:'none'},{test:['sh','-c','true']}]) {
    configure(options)
    const page=await wait(submit(),'failed')
    assert.ok(page.events.some(row=>row.data.reason==='invalidProfile'))
  }
  assert.equal(starts(),0)
})

test('cancelling setup waits for the command to terminate and never starts Codex',async t=>{
  const { configure,start,submit,wait,command,starts } = fixture(t)
  configure({setup:['node','-e','setTimeout(()=>{},30000)']})
  const id=submit()
  start()
  await wait(id,'setup')
  command({op:'cancel',id})
  const page=await wait(id,'cancelled')
  assert.equal(results(page)[0].status,'cancelled')
  assert.equal(starts(),0)
})

test('a timed out setup cannot occupy a worker slot indefinitely',async t=>{
  const { configure,start,submit,wait,starts }=fixture(t)
  configure({setup:['node','-e','setTimeout(()=>{},30000)'],timeoutMs:250})
  start()
  const page=await wait(submit(),'failed')
  assert.equal(results(page)[0].status,'timeout')
  assert.equal(starts(),0)
  configure({})
  await wait(submit(),'completed')
  assert.equal(starts(),1)
})

test('host steps do not inherit worker secrets and a project cannot choose an unrelated cache', t=>{
  const {dir,project,cwd}=fixture(t)
  const profile=projectProfile(dir,project)
  const environment=prepareEnvironment(dir,{project,cwd},profile.digest)
  const {env}=stepCommand(environment,{cwd},'setup')
  assert.equal(env.DSH_TASK_CACHE,environment.cache)
  assert.equal(env.npm_config_cache,environment.cache)
  assert.equal(env.CODEX_HOME,undefined)
  assert.equal(env.OPENAI_API_KEY,undefined)
  assert.equal(projectProfile(dir,cwd),null)
})

test('test phase catches an altered lockfile and never reports stale results as passing',async t=>{
  const { start,submit,wait,lock }=fixture(t)
  start(()=>lock('different'))
  const page=await wait(submit(),'completed')
  assert.equal(results(page)[1].status,'inputsChanged')
})

test('container image and network policy are fixed and tests have read-only mounts',t=>{
  const { dir,cwd,project,configure }=fixture(t)
  const runtime='node@sha256:'+'f'.repeat(64)
  configure({runtime:'registry.example.org/node@sha256:'+'f'.repeat(64),trustedHost:false,network:'setup-only'})
  const job={ id:randomUUID(),cwd,project }
  const profile=projectProfile(dir,project)
  const env=prepareEnvironment(dir,job,profile.digest)
  const setup=stepCommand(env,job,'setup')
  const check=stepCommand(env,job,'test')
  assert.equal(setup.binary,'docker')
  assert.equal(setup.args[setup.args.indexOf('--network')+1],'bridge')
  assert.equal(check.args[check.args.indexOf('--network')+1],'none')
  assert.equal(check.args.filter(x=>x.endsWith(',readonly')).length,2)
  assert.ok(check.args.includes('--pull=never'))
  assert.ok(check.args.includes('registry.example.org/'+runtime))
  assert.ok(!check.args.includes('--privileged'))
})

test('a dependency update while queued prevents a stale environment from being used',async t=>{
  const { submit,lock,start,wait,starts }=fixture(t)
  const id=submit()
  lock('new dependency')
  start()
  const page=await wait(id,'failed')
  assert.equal(page.events.at(-2).data.reason,'profileMismatch')
  assert.equal(starts(),0)
})

for (const phase of ['setup','testing']) test('restart never repeats partially executed '+phase, async t=>{
  const { queue,start,submit,wait,starts }=fixture(t)
  const id=submit()
  queue.claim(1)
  queue.atomic(()=>queue.change(id,phase,'thread','turn'))
  start()
  const page=await wait(id,phase==='testing'?'completed':'failed')
  assert.equal(results(page)[0].status,'interrupted')
  assert.equal(results(page)[0].stage,phase==='testing'?'test':'setup')
  assert.equal(starts(),0)
})

test('credential profile rejects paths, unknown stages, literal objects and missing commands',t=>{
  const {configure,submit,queue}=fixture(t)
  for (const credentials of [{setup:'../secret'},{task:'token'},{test:{value:'private'}},{setup:'X=token'},[],null,{}]) {
    configure({credentials})
    assert.equal(queue.get(submit()).phase,'failed')
  }
  configure({test:undefined,credentials:{test:'token'}})
  assert.equal(queue.get(submit()).phase,'failed')
})

test('missing setup credential prevents Codex from starting and hides reference details',async t=>{
  const {configure,start,submit,wait,starts}=fixture(t)
  configure({credentials:{setup:'private-registry'}})
  start()
  const page=await wait(submit(),'failed')
  assert.equal(results(page)[0].status,'credentialUnavailable')
  assert.equal(starts(),0)
  assert.ok(!JSON.stringify(page).includes('private-registry'))
})

test('systemd credential names separate projects and phases, including a shared alias',async t=>{
  const {credentialId,systemdCredential}=await import('../../src/managed/managed-credentials.mjs')
  const {dir,project,cwd,configure}=fixture(t)
  const name=credentialId(project,'setup','registry')
  writeFileSync(join(dir,name),'example')
  assert.equal(systemdCredential(dir,project,'setup','registry').toString(),'example')
  assert.throws(()=>systemdCredential(dir,project,'test','registry'))
  assert.throws(()=>systemdCredential(dir,cwd,'setup','registry'))
  configure({runtime:'node@sha256:'+'e'.repeat(64),trustedHost:false,network:'none',credentials:{setup:'registry'}})
  const job={id:randomUUID(),project,cwd}
  const env=prepareEnvironment(dir,job,projectProfile(dir,project).digest)
  assert.ok(stepCommand(env,job,'setup').args.includes('-i'))
  assert.ok(!stepCommand(env,job,'test').args.includes('-i'))
})

test('OS-backed credential is passed on stdin to setup alone and absent from events and cache',async t=>{
  const {credentialId,storeWindowsCredential}=await import('../../src/managed/managed-credentials.mjs')
  const {createHash}=await import('node:crypto')
  const {readFileSync,readdirSync}=await import('node:fs')
  const {dir,project,configure,submit,start,wait,command}=fixture(t)
  const bytes=Buffer.from(randomUUID()+'\n')
  const digest=createHash('sha256').update(bytes).digest('hex')
  const name=credentialId(project,'setup','registry')
  if(process.platform==='win32'){
    await storeWindowsCredential(dir,project,'setup','registry',bytes)
    const sealed=readFileSync(join(dir,'credentials',name))
    assert.ok(!sealed.includes(bytes))
    writeFileSync(join(dir,'credentials',credentialId(project,'test','registry')),sealed)
  } else if(process.platform==='linux'){
    const old=process.env.CREDENTIALS_DIRECTORY
    t.after(()=>{if(old===undefined)delete process.env.CREDENTIALS_DIRECTORY;else process.env.CREDENTIALS_DIRECTORY=old})
    process.env.CREDENTIALS_DIRECTORY=dir
    writeFileSync(join(dir,name),bytes)
  } else return t.skip('Windows or Linux only')
  const setup=['node','-e',"const input=require('fs').readFileSync(0);if(require('crypto').createHash('sha256').update(input).digest('hex')!=='"+digest+"'||process.env.CREDENTIALS_DIRECTORY)process.exit(1);process.stdout.write(input)"]
  const check=['node','-e',"if(require('fs').readFileSync(0).length)process.exit(1)"]
  configure({credentials:{setup:'registry'},setup,test:check})
  start()
  const page=await wait(submit(),'completed')
  assert.deepEqual(results(page).map(row=>row.status),['passed','passed'])
  const overview=command({op:'overview'})
  assert.ok(!JSON.stringify({page,overview}).includes(bytes.toString().trim()))
  assert.ok(!JSON.stringify({page,overview}).includes('registry'))
  const cache=join(dir,'cache',metadata(page).key)
  assert.deepEqual(readdirSync(cache),['.dsh-ready'])
  assert.equal(readFileSync(join(cache,'.dsh-ready'),'utf8'),'1')
  configure({credentials:{test:'registry'},setup:undefined,test:check})
  const next=await wait(submit(),'completed')
  assert.equal(results(next)[0].status,'credentialUnavailable')
})
