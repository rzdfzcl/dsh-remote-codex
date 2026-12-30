import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {setImmediate} from 'node:timers/promises'
import {createHostedBrowserEventCache,installHostedDshBrowser} from '../../../src/hosted/dsh/hosted-dsh-browser-bootstrap.js'
let indexedDB
try{({indexedDB}=createRequire(import.meta.url)('fake-indexeddb'))}catch{}

test('IndexedDB event and cursor writes are atomic, scoped and idempotent', {skip:!indexedDB}, async()=>{
  const cache=createHostedBrowserEventCache(indexedDB,'dsh-hosted-test-'+Date.now())
  assert.equal(await cache.readCursor('workspace','project','task'),0)
  const batch={projectId:'project',taskId:'task',previousCursor:0,cursor:2,events:[{sequence:1},{sequence:2}]}
  await cache.applyEvents('workspace',batch)
  await cache.applyEvents('workspace',batch)
  assert.equal(await cache.readCursor('workspace','project','task'),2)
  assert.equal(await cache.readCursor('other','project','task'),0)
  await assert.rejects(()=>cache.applyEvents('workspace',{...batch,previousCursor:4,cursor:5,events:[{sequence:5}]}),/aborted/)
  assert.equal(await cache.readCursor('workspace','project','task'),2)
  await cache.close()
})
test('browser bootstrap only offers native menu for verified host bindings, with no credential data',async()=>{
  let menu
  const cleanup=[]
  const ctx={effect(fn){const result=fn();if(typeof result==='function')cleanup.push(result)},
    contextMenus:{register(value){menu=value}},slots:{inject(_,fn){fn()},register(){}}}
  const calls=[]
  installHostedDshBrowser(ctx,{createElement(){}},async(method,path)=>{
    calls.push([method,path])
    return {ok:true,bindings:[{workspaceId:'w',projectId:'p',token:'should never use'}]}
  },{indexedDB,pollMs:10000})
  await setImmediate()
  assert.deepEqual(calls,[['GET','/dsh-remote-codex/hosted-bindings']])
  assert.equal(menu.resolve({workspaceId:'w'})[0].label,'托管任务')
  assert.deepEqual(menu.resolve({workspaceId:'unknown'}),[])
  for(const dispose of cleanup)dispose()
})

test('native settings navigation selects the requested project and rejects stale menu actions',async t=>{
  let menu,selection
  const opened=[]
  const ctx={effect(fn){const dispose=fn();if(typeof dispose==='function')t.after(dispose)},
    contextMenus:{register(value){menu=value}},slots:{inject(_,fn){fn()},register(){}},
    settingsNavigation:{open(input){opened.push(input.section)}}}
  const first={workspaceId:'one',projectId:'a'},second={workspaceId:'two',projectId:'b'}
  let bindings=[first,second]
  const hosted=installHostedDshBrowser(ctx,{createElement(){}},async()=>({ok:true,bindings}))
  await setImmediate()
  const stale=menu.resolve(second)[0]
  stale.run()
  hosted.subscribe((items,requested)=>{selection=requested})
  assert.deepEqual(selection,second)
  menu.resolve(first)[0].run()
  assert.deepEqual(selection,first)
  bindings=[first,{...second,projectId:'other'}]
  await hosted.refresh()
  stale.run()
  assert.deepEqual(opened,['remote-codex-tasks','remote-codex-tasks'])
})

test('transient binding discovery outage clears the menu then recovers without restarting DSH',async t=>{
  const {setTimeout:delay}=await import('node:timers/promises')
  let menu,calls=0
  const cleanup=[]
  const ctx={effect(fn){const result=fn();if(typeof result==='function')cleanup.push(result)},
    contextMenus:{register(v){menu=v}},slots:{inject(_,fn){fn()},register(){}}}
  t.after(()=>{for(const dispose of cleanup)dispose()})
  installHostedDshBrowser(ctx,{createElement(){}},async()=>{
    calls++
    if(calls===1)throw new Error('temporary disconnect')
    return {ok:true,bindings:[{workspaceId:'w',projectId:'p'}]}
  },{indexedDB,pollMs:100})
  await setImmediate()
  assert.deepEqual(menu.resolve({workspaceId:'w'}),[])
  for(let i=0;i<20&&calls<2;i++)await delay(30)
  assert.equal(menu.resolve({workspaceId:'w'})[0].label,'托管任务')
})

test('transient IndexedDB failure is retried instead of caching a rejected open promise',{skip:!indexedDB},async()=>{
 let calls=0
 const transient={open(...args){
   calls++
   if(calls===1){const request={};queueMicrotask(()=>request.onerror());return request}
   return indexedDB.open(...args)
 }}
 const cache=createHostedBrowserEventCache(transient,'dsh-retry-cache-'+Date.now())
 await assert.rejects(()=>cache.readCursor('w','p','t'),/Cannot open/)
 assert.equal(await cache.readCursor('w','p','t'),0)
 assert.equal(calls,2)
 await cache.close()
})

test('settings shares the menu binding and rejects stale actions on reassignment',async t=>{
  const cleanup=[],snapshots=[],actions=[]
  let projectId='first',menu
  const ctx={effect(fn){const dispose=fn();if(typeof dispose==='function')cleanup.push(dispose)},
    contextMenus:{register(value){menu=value}},slots:{inject(_,fn){fn()},register(){}}}
  t.after(()=>cleanup.forEach(fn=>fn()))
  const React={useMemo:fn=>fn(),createElement:(_,props)=>props}
  const bridge=installHostedDshBrowser(ctx,React,async(method,path,input)=>{
    if(method==='GET')return {ok:true,bindings:[{workspaceId:'w',projectId,token:'sensitive'}]}
    actions.push(input)
    return {ok:true,result:[]}
  },{indexedDB})
  const unsubscribe=bridge.subscribe(items=>snapshots.push(items))
  await setImmediate()
  assert.deepEqual(snapshots.at(-1),[{workspaceId:'w',projectId:'first'}])
  assert.equal(menu.resolve({workspaceId:'w'}).length,1)
  const first=bridge.Panel(snapshots.at(-1)[0])
  await first.client.list('first')
  assert.deepEqual(actions[0],{workspaceId:'w',expectedProjectId:'first',action:'list',args:[]})
  await bridge.refresh()
  assert.equal(snapshots.length,2)
  projectId='changed'
  await bridge.refresh()
  assert.throws(()=>first.client.cancel('first','task'),/changed/)
  assert.equal(actions.length,1)
  assert.equal(snapshots.at(-1)[0].projectId,'changed')
  unsubscribe()
  await bridge.refresh()
  assert.equal(snapshots.length,3)
})
