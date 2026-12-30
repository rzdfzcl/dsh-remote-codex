import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHostedDshConnection } from '../../../src/hosted/dsh/hosted-dsh-registration.js'
import { registerHostedDshPanel } from '../../../src/hosted/dsh/hosted-dsh-panel-registration.js'

test('DSH connection route derives identity from authentication and rejects injected binding', async ()=>{
  let route, calls=[]
  const connection={fetch:{register(value){route=value;return ()=>{}}}}
  registerHostedDshConnection(connection,{async request(...args){calls.push(args);return []}},
    request=>request.headers.get('authorization')==='verified'?'owner':null)
  const send=(body,credential)=>route.fetch(new Request('https://example.invalid/api',{method:'POST',headers:{authorization:credential},body:JSON.stringify(body)}))
  assert.equal((await send({workspaceId:'w',action:'list',args:[]},'wrong')).status,401)
  assert.equal((await send({workspaceId:'w',action:'list',args:[],token:'injected'},'verified')).status,400)
  assert.equal(calls.length,0)
  const response=await send({workspaceId:'w',action:'list',args:[]},'verified')
  assert.equal(response.status,200)
  assert.deepEqual(calls,[['owner','w','list',[]]])
})
test('DSH project menu is opt-in for a configured remote project; overlay registered natively',()=>{
  let menu,overlay
  const ctx={
    effect(fn){fn()},
    contextMenus:{register(value){menu=value}},
    slots:{inject(name,fn){fn()},register(value,component){overlay={value,component}}},
  }
  registerHostedDshPanel({ctx,React:{createElement(){}},invoke(){},resolveProject(target){return target?.configured?{workspaceId:'w',projectId:'p'}:null},
    readCursor(){},applyEvents(){}})
  assert.equal(menu.target,'workspace')
  assert.deepEqual(menu.resolve({configured:false}),[])
  assert.equal(menu.resolve({configured:true})[0].label,'托管任务')
  menu.resolve({configured:true})[0].run()
  assert.equal(overlay.value.name,'shell.overlay')
  assert.equal(typeof overlay.component,'function')
})
