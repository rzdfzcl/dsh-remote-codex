import test from 'node:test'
import assert from 'node:assert/strict'
import { installConfiguredHostedDsh } from '../../../src/hosted/dsh/hosted-dsh-configured.js'
function fixture(){
  let routes=[],policy,warnings=[],closed=false
  const registry={get:id=>id==='w'?{defaultEnvironmentId:'env'}:null,environments:{mainDirectory:()=>'/workspace'}}
  const connection={fetch:{register(route){routes.push(route);return async()=>{}}}}
  const ctx={logger:{warn:value=>warnings.push(value)},inject(_,fn){fn(this)},get:key=>key==='connection'?connection:registry,effect(fn){fn()}}
  const options={
    configPath:'/configured/bindings.json',version:()=> '0.4.0-rc.2',
    loadBindings:()=>({schemaVersion:1,bindings:[{workspaceId:'w',serverId:'s',remotePath:'/remote',projectId:'p',remotePort:17891,tokenRef:'HOSTED_TOKEN'}]}),
    readMeta:()=>({serverId:'s',remotePath:'/remote'}),
    resolveTarget:async()=>({serverId:'s',host:'host',remotePath:'/remote'}),readSecret:async()=> 'private',
    createProxy(opts){policy=opts;return{async request(identity,workspaceId,action){
      if(!opts.authorizeWorkspace(identity,{workspaceId,action}))throw new Error('denied')
      const binding=await opts.resolveBinding(identity,workspaceId)
      assert.equal(binding.token,'private')
      return [{id:'task'}]
    },async close(){closed=true}}}
  }
  return {ctx,options,routes,warnings,get policy(){return policy}}
}
test('opt-in configured DSH route only installs for verified owner-only version and exposes no credentials',async()=>{
  const f=fixture()
  assert.equal(installConfiguredHostedDsh(f.ctx,{...f.options,configPath:''}),false)
  assert.equal(installConfiguredHostedDsh(f.ctx,{...f.options,version:()=> '0.3.0'}),false)
  assert.equal(f.routes.length,0)
  assert.equal(installConfiguredHostedDsh(f.ctx,f.options),true)
  const list=f.routes.find(r=>r.path.endsWith('hosted-bindings'))
  const data=await(await list.fetch()).json()
  assert.deepEqual(data,{ok:true,bindings:[{workspaceId:'w',projectId:'p'}]})
  const route=f.routes.find(r=>r.path.endsWith('hosted-task'))
  const send=(workspaceId)=>route.fetch(new Request('https://local.invalid/',{method:'POST',body:JSON.stringify({workspaceId,action:'list',args:[]})}))
  assert.deepEqual(await(await send('w')).json(),{ok:true,result:[{id:'task'}]})
  assert.equal((await send('other')).status,400)
  assert.equal(f.policy.authorizeWorkspace({kind:'verified-dsh-owner'},{workspaceId:'w',action:'list'}),false)
})
test('workspace marker mismatch disables binding even when supplied workspace id exists',async()=>{
  const f=fixture()
  installConfiguredHostedDsh(f.ctx,{...f.options,readMeta:()=>({serverId:'other',remotePath:'/remote'})})
  const list=f.routes.find(r=>r.path.endsWith('hosted-bindings'))
  assert.deepEqual(await(await list.fetch()).json(),{ok:true,bindings:[]})
})
test('changed project during async target resolution cannot retrieve the hosted secret',async()=>{
  const f=fixture()
  let reads=0
  installConfiguredHostedDsh(f.ctx,{...f.options,resolveTarget:async()=>({serverId:'s',remotePath:'/another'}),
    readSecret:()=>{reads++;return 'private'}})
  const route=f.routes.find(r=>r.path.endsWith('hosted-task'))
  const result=await route.fetch(new Request('https://local.invalid/',{method:'POST',
    body:JSON.stringify({workspaceId:'w',action:'list',args:[]})}))
  assert.equal(result.status,400)
  assert.equal(reads,0)
})
