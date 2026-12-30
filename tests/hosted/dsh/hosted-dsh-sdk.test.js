// Uses the actual published DSH Connection SDK when installed in the test
// environment. No DSH/Codex login, provider call or external service.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {registerHostedDshConnection} from '../../../src/hosted/dsh/hosted-dsh-registration.js'
import {verifiedConnectionVersion,installConfiguredHostedDsh} from '../../../src/hosted/dsh/hosted-dsh-configured.js'
let sdk,Context
try {
  const require=createRequire(import.meta.url)
  sdk=require('@deepseek-ai/dsh-client-connection')
  ;({Context}=require('@deepseek-ai/cordis'))
}catch{}
test('published DSH rc2 owner-only route rejects guest before plugin receives request',{skip:!sdk||!Context},async t=>{
  assert.equal(verifiedConnectionVersion(),'0.4.0-rc.2')
  const ctx=new Context()
  const fiber=ctx.plugin(pluginCtx=>{
    new sdk.ConnectionAuthentication(pluginCtx)
    new sdk.HostConnectionService(pluginCtx,[])
  })
  await fiber.await()
  t.after(()=>fiber.dispose())
  const connection=ctx.get('connection')
  let called=0
  const dispose=registerHostedDshConnection(connection,{async request(){called++;return [{id:'verified'}]}},()=>({kind:'owner'}))
  t.after(()=>dispose())
  const shared=connection.createSharedFetchHandler('/api')
  const guest=connection.createPeer({principal:{kind:'test-guest',guest:'hosted'}})
  const request=()=>new Request('http://host/api/dsh-remote-codex/hosted-task',{method:'POST',body:JSON.stringify({workspaceId:'w',action:'list',args:[]})})
  assert.equal((await shared.fetch(request(),guest)).status,403)
  assert.equal(called,0)
  const owner=await shared.fetch(request(),connection.browserPeer)
  assert.equal(owner.status,200)
  assert.deepEqual(await owner.json(),{ok:true,result:[{id:'verified'}]})
  assert.equal(called,1)
})

test('actual DSH Context installs configured hosted plugin and dispatches owner-only routes',{skip:!sdk||!Context},async t=>{
  const ctx=new Context()
  const root=ctx.plugin(pluginCtx=>{
    new sdk.ConnectionAuthentication(pluginCtx)
    new sdk.HostConnectionService(pluginCtx,[])
    pluginCtx.provide('workspaceRegistry',{
      get:id=>id==='w'?{defaultEnvironmentId:'env'}:null,
      environments:{mainDirectory:()=>'/workspace'},
    })
  })
  await root.await()
  t.after(()=>root.dispose())
  const plugin=ctx.plugin(pluginCtx=>{installConfiguredHostedDsh(pluginCtx,{
    configPath:'/operator/bindings.json',
    loadBindings:()=>({schemaVersion:1,bindings:[{workspaceId:'w',serverId:'s',remotePath:'/remote',projectId:'p',remotePort:17891,tokenRef:'HOSTED_TOKEN'}]}),
    readMeta:()=>({serverId:'s',remotePath:'/remote'}),
    resolveTarget:async()=>({serverId:'s',host:'host'}),
    readSecret:()=> 'test-token',
    createProxy:policy=>({
      async request(identity,id,action){
        if(!policy.authorizeWorkspace(identity,{workspaceId:id,action}))throw new Error('denied')
        return [{id:'task'}]
      },async close(){},
    }),
  })})
  await plugin.await()
  t.after(()=>plugin.dispose())
  const connection=ctx.get('connection'),shared=connection.createSharedFetchHandler('/api')
  const owner=await shared.fetch(new Request('http://host/api/dsh-remote-codex/hosted-bindings'),connection.browserPeer)
  assert.equal(owner.status,200)
  assert.deepEqual(await owner.json(),{ok:true,bindings:[{workspaceId:'w',projectId:'p'}]})
  const guest=connection.createPeer({principal:{kind:'test-guest',guest:'hosted'}})
  assert.equal((await shared.fetch(new Request('http://host/api/dsh-remote-codex/hosted-bindings'),guest)).status,403)
})
