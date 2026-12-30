// Native DSH browser bootstrap. Only owner-authenticated configured bindings
// returned by the host enable the menu. No key/token travels to the browser.
import { registerHostedDshPanel } from './hosted-dsh-panel-registration.js'

export function createHostedBrowserEventCache(indexedDB, name='dsh-remote-codex-hosted-events-v1') {
  let opening
  const getDb=()=>{
    if(!indexedDB)return Promise.reject(new Error('Durable event cache unavailable'))
    if(!opening){
      const pending=new Promise((resolve,reject)=>{
      const request=indexedDB.open(name,1)
      let failed=false
      request.onupgradeneeded=()=>{
        const db=request.result
        db.createObjectStore('cursors')
        db.createObjectStore('events')
      }
      request.onsuccess=()=>{if(failed)request.result.close();else resolve(request.result)}
      request.onerror=()=>{failed=true;reject(new Error('Cannot open durable event cache'))}
      request.onblocked=()=>{failed=true;reject(new Error('Durable event cache blocked'))}
      })
      opening=pending
      // A blocked IndexedDB upgrade or transient failure must not permanently
      // disable cursor recovery until the entire DSH client is restarted.
      void pending.catch(()=>{if(opening===pending)opening=undefined})
    }
    return opening
  }
  const key=(workspace,project,task)=>JSON.stringify([workspace,project,task])
  return {
    async readCursor(workspace,project,task){
      const db=await getDb()
      return new Promise((resolve,reject)=>{
        const tx=db.transaction('cursors','readonly'),request=tx.objectStore('cursors').get(key(workspace,project,task))
        request.onsuccess=()=>resolve(request.result||0)
        request.onerror=()=>reject(new Error('Cannot read durable event cursor'))
      })
    },
    async applyEvents(workspace,{projectId,taskId,events,previousCursor,cursor}){
      const id=key(workspace,projectId,taskId)
      if(!Array.isArray(events)||!events.length||events.some((event,i)=>event.sequence!==previousCursor+i+1)||
         events.at(-1).sequence!==cursor)throw new Error('Invalid hosted event batch')
      const db=await getDb()
      return new Promise((resolve,reject)=>{
        const tx=db.transaction(['cursors','events'],'readwrite'),cursors=tx.objectStore('cursors'),records=tx.objectStore('events')
        const read=cursors.get(id)
        read.onsuccess=()=>{
          const prior=read.result||0
          if(prior>=cursor)return // another tab committed this batch already
          if(prior<previousCursor){tx.abort();return}
          for(const event of events)if(event.sequence>prior)records.put(event,JSON.stringify([id,event.sequence]))
          cursors.put(cursor,id)
        }
        tx.oncomplete=()=>resolve()
        tx.onabort=()=>reject(new Error('Hosted event transaction aborted'))
        tx.onerror=()=>reject(new Error('Hosted event transaction failed'))
      })
    },
    async close(){if(opening)try{(await opening).close()}catch{}}
  }
}

export function installHostedDshBrowser(ctx,React,request,{indexedDB=globalThis.indexedDB,pollMs=30000}={}){
  if(typeof request!=='function')throw new Error('Authenticated DSH browser request required')
  const bindings=new Map()
  const cache=createHostedBrowserEventCache(indexedDB)
  const listeners=new Set()
  let snapshot=[],refreshNow=()=>{},requested=null
  const panel=registerHostedDshPanel({
    ctx,React,
    openSettings(project) {
      try {
        const nav=ctx.get?.('settingsNavigation') || ctx.settingsNavigation
        if(typeof nav?.open!=='function')return false
        requested=project
        nav.open({section:'remote-codex-tasks'})
      } catch {
        requested=null
        return false
      }
      if(requested && listeners.size){
        for(const listener of listeners)listener(snapshot,requested)
        requested=null
      }
      return true
    },
    invoke:async input=>{
      const result=await request('POST','/dsh-remote-codex/hosted-task',input)
      if(result?.ok!==true)throw new Error('Hosted operation not confirmed')
      return result.result
    },
    resolveProject:target=>bindings.get(target?.workspaceId)||null,
    readCursor:(...args)=>cache.readCursor(...args),applyEvents:(...args)=>cache.applyEvents(...args),
  })
  function publish(){
    panel.checkSelection()
    if(requested && bindings.get(requested.workspaceId)?.projectId!==requested.projectId)requested=null
    const next=[...bindings.values()]
    if (JSON.stringify(next)===JSON.stringify(snapshot)) return
    snapshot=next
    for(const listener of listeners)listener(snapshot)
  }
  ctx.effect(()=>{
    let active=true,timer,failures=0,inFlight=false
    const interval=Math.max(100,Number.isFinite(pollMs)?pollMs:30000)
    const refresh=async()=>{
      if(!active||inFlight)return
      inFlight=true
      clearTimeout(timer)
      try{
        const result=await request('GET','/dsh-remote-codex/hosted-bindings')
        if(!active)return
        if(result?.ok!==true||!Array.isArray(result.bindings))throw new Error('Bindings unavailable')
        bindings.clear()
        for(const binding of result.bindings)if(typeof binding?.workspaceId==='string'&&typeof binding.projectId==='string'){
          bindings.set(binding.workspaceId,{workspaceId:binding.workspaceId,projectId:binding.projectId})
        }
        failures=0
      }catch{if(active)bindings.clear();failures=Math.min(failures+1,6)}
      finally{
        inFlight=false
        if(active){
          publish()
          timer=setTimeout(()=>void refresh(),Math.min(300000,interval*2**failures))
        }
      }
    }
    refreshNow=refresh
    void refresh()
    return()=>{active=false;clearTimeout(timer);bindings.clear();publish();listeners.clear();void cache.close()}
  },'remote-codex: hosted binding discovery')
  return {
    Panel:panel.Panel,
    subscribe(listener){listeners.add(listener);listener(snapshot,requested);requested=null;return ()=>listeners.delete(listener)},
    refresh:()=>refreshNow(),
  }
}
