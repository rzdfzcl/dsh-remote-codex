import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { startHostedTaskDaemon } from '../../src/hosted/hosted-task-daemon.js'
import { createHostedTaskClient } from '../../src/hosted/hosted-task-client.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-daemon-'))
  const sourceRoot = join(root, 'source')
  mkdirSync(sourceRoot)
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: sourceRoot, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init','-b','main'); git('config','user.name','Test'); git('config','user.email','test@example.invalid')
  writeFileSync(join(sourceRoot,'file'),'base'); git('add','.'); git('commit','-m','base')
  writeFileSync(join(sourceRoot,'file'),'dirty')
  const secrets = { DSH_TEST_KEY: randomBytes(32).toString('base64'), DSH_TEST_TOKEN: randomBytes(32).toString('hex') }
  const config = {
    schemaVersion: 1, serverId:'remote', stateRoot:join(root,'state'),port:0,intervalMs:10000,keyRef:'DSH_TEST_KEY',
    projects:[{ id:'repo',sourceRoot,taskRoot:join(root,'tasks'),actor:'owner',tokenRef:'DSH_TEST_TOKEN',actions:['read','enqueue','cancel'] }],
  }
  const services = []
  t.after(async () => { for (const service of services) await service.close(); rmSync(root,{recursive:true,force:true,maxRetries:5}) })
  return { config, secrets, sourceRoot, async start(options={}) {
    // A restart immediately claims queued work. Never let a fixture discover
    // a developer's live Codex listener on the daemon's default port.
    const service = await startHostedTaskDaemon(config,{ readSecret: ref => secrets[ref],
      connect:async()=>{throw new Error('No app-server configured for this fixture')},...options })
    services.push(service)
    return service
  } }
}

test('host daemon starts loopback, isolates a task, authorizes project and keeps source dirty edits', async t => {
  const f = setup(t)
  const daemon = await f.start()
  const client = createHostedTaskClient({ port:daemon.port,token:f.secrets.DSH_TEST_TOKEN })
  const task = await client.enqueue('repo','req',{input:[{type:'text',text:'authorized'}]})
  assert.equal(task.status,'queued')
  await assert.rejects(()=>client.changes('repo',task.id),/403/)
  assert.match(task.branch,/^dsh\/task-/)
  assert.equal(readFileSync(join(task.workspace,'file'),'utf8'),'base')
  assert.equal(readFileSync(join(f.sourceRoot,'file'),'utf8'),'dirty')
  assert.equal((await client.enqueue('repo','req',{input:[{type:'text',text:'authorized'}]})).id,task.id)
  await assert.rejects(() => client.list('unauthorized'), /403/)
  await daemon.close()
  const restarted = await f.start()
  const next = createHostedTaskClient({port:restarted.port,token:f.secrets.DSH_TEST_TOKEN})
  assert.equal((await next.read('repo',task.id)).id,task.id)
})

test('daemon rejects plaintext config secret and overlapping project tokens', async t => {
  const f = setup(t)
  await assert.rejects(() => startHostedTaskDaemon({...f.config, token:'plaintext'}, {readSecret: ref=>f.secrets[ref]}), /configuration/)
  f.config.projects.push({...f.config.projects[0],id:'other'})
  await assert.rejects(() => f.start(), /distinct token/)
})


test('configured runner plans a pinned environment before queueing and runs setup before actual turn',async t=>{
  const f=setup(t)
  f.config.intervalMs=100
  f.config.projects[0].environment={image:'registry.example.invalid/node@sha256:'+'a'.repeat(64),
    config:{schemaVersion:1,version:'1',runtime:{name:'node',version:'24.24.0'},setup:[['npm','ci']],test:[['node','--test']],network:'setupOnly'}}
  const calls=[]
  const daemon=await f.start({
    runnerFactory:async()=>({networkIsolation:true,workspaceIsolation:true,
      async probeRuntime(){return{platform:'linux',arch:'amd64',version:'24.24.0'}},
      async run(command){calls.push(command.phase+':'+command.network);return{exitCode:0}}}),
    connect:async(_,opts)=>({close(){opts.onClose()},async request(method,args){
      if(method==='thread/start'){calls.push('thread');return{thread:{id:'thread',cwd:args.cwd}}}
      if(method==='turn/start'){calls.push('turn');return{turn:{id:'turn'}}}
      if(method==='thread/read')return{thread:{id:'thread',turns:[{id:'turn',status:'inProgress'}]}}
      return{}
    }}),
  })
  const client=createHostedTaskClient({port:daemon.port,token:f.secrets.DSH_TEST_TOKEN})
  const task=await client.enqueue('repo','with-env',{input:[{type:'text',text:'work'}]})
  assert.match(task.environmentVersion,/^[a-f0-9]{64}$/)
  for(let i=0;i<50;i++){
    if(calls.includes('turn'))break
    await new Promise(resolve=>setTimeout(resolve,50))
  }
  assert.deepEqual(calls.slice(0,4),['setup:allow','test:deny','thread','turn'])
})

test('reconnecting a prepared task rechecks its lockfiles without running setup twice', async t => {
  const f = setup(t)
  f.config.intervalMs = 100
  f.config.projects[0].environment = {
    image: 'registry.example.invalid/node@sha256:' + 'a'.repeat(64),
    config: {
      schemaVersion: 1, version: '1', runtime: { name: 'node', version: '24.24.0' },
      setup: [['npm', 'ci']], lockfiles: ['file'],
    },
  }
  let cwd, setups = 0, connections = 0
  const daemon = await f.start({
    runnerFactory: async () => ({
      networkIsolation: true, workspaceIsolation: true,
      async probeRuntime() { return { platform: 'linux', arch: 'amd64', version: '24.24.0' } },
      async run(command) { setups++; cwd = command.cwd; return { exitCode: 0 } },
    }),
    async connect() {
      connections++
      writeFileSync(join(cwd, 'file'), 'changed while disconnected')
      throw new Error('offline')
    },
  })
  const client = createHostedTaskClient({ port: daemon.port, token: f.secrets.DSH_TEST_TOKEN })
  let task = await client.enqueue('repo', 'retry', { input: [{ type: 'text', text: 'work' }] })
  for (let i = 0; i < 50 && task.status !== 'failed'; i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    task = await client.read('repo', task.id)
  }
  assert.equal(task.status, 'failed')
  assert.equal(task.turnId, null)
  assert.equal(setups, 1)
  assert.equal(connections, 1)
})

test('project settings expose only permitted capabilities and bounded safe config metadata',async t=>{
  const f=setup(t)
  f.config.projects[0].environment={image:'registry.example.invalid/node@sha256:'+'a'.repeat(64),
    config:{schemaVersion:1,version:'v1',runtime:{name:'node',version:'24.24.0'},setup:[['npm','ci']],network:'setupOnly'}}
  f.config.projects[0].delivery={repository:'example/repo',baseBranch:'main',githubTokenRef:'PRIVATE_REFERENCE'}
  const daemon=await f.start()
  const client=createHostedTaskClient({port:daemon.port,token:f.secrets.DSH_TEST_TOKEN})
  const summary=await client.settings('repo')
  assert.equal(summary.capabilities.enqueue,true)
  assert.equal(summary.capabilities.readApproval,false)
  assert.equal(summary.delivery,null)
  assert.deepEqual(summary.environment,{runtime:{name:'node',version:'24.24.0'},version:'v1',network:'setupOnly'})
  for(const privateValue of ['PRIVATE_REFERENCE','DSH_TEST_TOKEN','registry.example','npm','sourceRoot','taskRoot'])
    assert.equal(JSON.stringify(summary).includes(privateValue),false)
  await assert.rejects(()=>client.settings('other'),/403/)
  await daemon.close()
  f.config.projects[0].actions.push('deliverPreview','deliver')
  const authorized=await f.start()
  const next=createHostedTaskClient({port:authorized.port,token:f.secrets.DSH_TEST_TOKEN})
  const delivery=(await next.settings('repo')).delivery
  assert.deepEqual(delivery,{repository:'example/repo',baseBranch:'main'})
  assert.equal(JSON.stringify(delivery).includes('PRIVATE_REFERENCE'),false)

})
