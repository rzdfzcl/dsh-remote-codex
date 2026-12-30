import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostedDshProxy, createHostedDshBrowserClient } from '../../../src/hosted/dsh/hosted-dsh-proxy.js'

test('DSH proxy authenticates each workspace action, keeps token host-side and reuses exact tunnel', async t => {
  const calls = [], tunnels = []
  const proxy = createHostedDshProxy({
    authorizeWorkspace(context, request) { return context==='owner' && request.workspaceId==='workspace' },
    resolveBinding() { return {serverId:'server',projectId:'remote-project',target:{serverId:'server',host:'host'},remotePort:17891,token:'private-token'} },
    async openTunnel(target,port) { tunnels.push({target,port,closed:false}); const item=tunnels.at(-1); return {port:12345,close(){item.closed=true}} },
    createClient({port,token}) {
      assert.equal(port,12345); assert.equal(token,'private-token')
      return { async settings(project){calls.push(['settings',project]);return {projectId:project}}, async list(project) { calls.push(['list',project]); return [] },
        async enqueue(project,requestId,payload) { calls.push(['enqueue',project,requestId,payload]); return {id:'task'} } }
    },
  })
  t.after(()=>proxy.close())
  await assert.rejects(()=>proxy.request('other','workspace','list'),/denied/)
  assert.equal(tunnels.length,0)
  const browser = createHostedDshBrowserClient(request=>proxy.request('owner',request.workspaceId,request.action,request.args),'workspace')
  // Browser cannot override the trusted remote project id, even if it passes
  // one as the normal client argument.
  assert.equal((await browser.settings('evil-project')).projectId,'remote-project')
  await browser.list('evil-project')
  await browser.enqueue('evil-project','request',{input:[{type:'text',text:'hello'}]})
  assert.equal(tunnels.length,1)
  assert.deepEqual(calls,[['settings','remote-project'],['list','remote-project'],['enqueue','remote-project','request',{input:[{type:'text',text:'hello'}]}]])
  await proxy.close()
  assert.equal(tunnels[0].closed,true)
})

test('uncertain mutation is never retried, next explicit read reconnects', async t => {
  let tunnels=0, calls=0
  const proxy=createHostedDshProxy({
    authorizeWorkspace:()=>true, resolveBinding:()=>({serverId:'s',projectId:'p',target:{serverId:'s',host:'h'},remotePort:123,token:'x'}),
    openTunnel:async()=>{tunnels++;return {port:456,close(){}}},
    createClient:()=>({async cancel(){calls++;throw new Error('lost reply')},async list(){return []}}),
  })
  t.after(()=>proxy.close())
  await assert.rejects(()=>proxy.request('owner','w','cancel',['task']),/not confirmed/)
  assert.equal(calls,1)
  await proxy.request('owner','w','list')
  assert.equal(tunnels,2)
})

test('stale project selection cannot open a tunnel to a newly bound project',async t=>{
  let opened=0
  const proxy=createHostedDshProxy({authorizeWorkspace:()=>true,
    resolveBinding:()=>({serverId:'s',projectId:'new',target:{serverId:'s',host:'h'},remotePort:123,token:'x'}),
    openTunnel:async()=>{opened++;throw new Error('unexpected')},
  })
  t.after(()=>proxy.close())
  await assert.rejects(proxy.request('owner','workspace','enqueue',['id',{}],'previous'),/project changed/)
  assert.equal(opened,0)
})
