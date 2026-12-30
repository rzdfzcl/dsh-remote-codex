import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function panel() {
  const code = readFileSync(new URL('../../client.js',import.meta.url),'utf8')
  const start = code.indexOf('    function TaskChanges(')
  const end = code.indexOf('    function TaskDock(',start)
  assert.ok(start>=0 && end>start)
  const state = []
  const requests = []
  let cursor
  const React = { useState(initial) {
    const index = cursor++
    if (state.length<=index) state.push(initial)
    return [state[index],value=>{state[index]=value}]
  } }
  const h = (type,props,...children)=>({ type,props:props || {},children:children.flat().filter(Boolean) })
  const api = async (method,path,body)=>{
    requests.push({ method,path,body })
    return { sha:'123' }
  }
  const render = Function('React','h','runtimeT','api',code.slice(start,end)+'\nreturn TaskChanges')(React,h,key=>key,api)
  const props = { path:'/task?sessionId=1',setSaving(){},refresh(){},onReceipt(){},task:{branch:'dsh/task-id'},
    review:{ token:'token',head:'abc',repo:'owner/repo',files:[
      { path:'test.txt',status:' M',selectable:true },
      { path:'leave.txt',status:'??',selectable:true },
    ],committedFiles:[{ path:'base.txt',added:1,deleted:0 }] } }
  function find(label) {
    cursor=0
    const walk = node => {
      if (!node?.props) return
      if (node.props['aria-label']===label || (node.type==='button' && node.children[0]===label)) return node.props
      for (const child of node.children) {
        const result = walk(child)
        if (result) return result
      }
    }
    return walk(render(props))
  }
  return { find,requests,props }
}

test('commit needs a selection, a message, and a separate confirmation',async ()=>{
  const { find,requests } = panel()
  assert.equal(find('task.commit').disabled,true)
  find('test.txt').onChange({target:{checked:true}})
  assert.equal(find('task.commit').disabled,true)
  find('task.message').onChange({target:{value:'commit only one'}})
  assert.equal(find('task.commit').disabled,false)
  find('task.commit').onClick()
  assert.equal(requests.length,0)
  find('task.back').onClick()
  assert.equal(requests.length,0)
  find('task.commit').onClick()
  await find('task.confirm').onClick()
  assert.deepEqual(requests.map(r=>r.body),[{op:'commit',paths:['test.txt'],message:'commit only one',token:'token',confirmed:true}])
})

test('restore and publication have independent confirmations and respect a running task',async ()=>{
  const { find,requests,props } = panel()
  find('task.restore').onClick()
  props.locked=true
  assert.equal(find('task.confirm').disabled,true)
  find('task.back').onClick()
  find('task.history').onClick()
  assert.equal(find('task.publish').disabled,true)
  props.locked=false
  find('task.publish').onClick()
  assert.equal(requests.length,0)
  await find('task.confirm').onClick()
  assert.deepEqual(requests.map(r=>r.body),[{ op:'publish',token:'token',confirmed:true }])
})

test('project activity requires a second click for the exact approval or cancellation and drops stale approvals',async ()=>{
  const code=readFileSync(new URL('../../client.js',import.meta.url),'utf8')
  const panel=code.slice(code.indexOf('    function ProjectActivity('),code.indexOf('    function ProjectTasks('))
  const hooks=[]
  let index,refreshes=0
  const React={
    useState(initial) {
      const n=index++
      if (n>=hooks.length) hooks.push(initial)
      return [hooks[n],value=>{hooks[n]=typeof value==='function'?value(hooks[n]):value}]
    },
    useRef(value){
      const n=index++
      return hooks[n] ||= {current:value}
    },
    useEffect(callback,deps){
      const n=index++
      if (deps.some((x,i)=>hooks[n]?.deps[i]!==x)){
        hooks[n]?.cleanup()
        hooks[n]={deps,cleanup:callback()}
      }
    }
  }
  const h=(type,props,...children)=>({type,props,children:children.flat().filter(Boolean)})
  const posts=[]
  const row={id:'job-a',taskId:'task-b',phase:'waiting',branch:'example'}
  const approval={method:'requestApproval',token:'single',command:'git status',choices:['accept','decline'],expiresAt:Date.now()+60000}
  let approvals=[approval]
  const path='/task?sessionId=other'
  const url=path+'&overview=1&job=job-a&task=task-b'
  const api=async(method,request,body)=>{
    if(method==='POST'){posts.push({request,body});approvals=[];return {ok:true}}
    assert.equal(request,url+'&before=0')
    return {job:row,workerOnline:true,approvals,events:[{seq:1,kind:'waiting',at:Date.now(),data:{}}]}
  }
  const render=Function('React','h','runtimeT','api','S','D','zh','setTimeout',panel+'\nreturn ProjectActivity')(
    React,h,x=>x,api,{},{},{},()=>0)
  function find(label){
    index=0
    function visit(el){
      if(el.type==='button' && el.children[0]==='task.'+label)return el.props.onClick
      for(const child of el.children || []){
        const click=visit(child)
        if(click)return click
      }
    }
    return visit(render({path,row,refresh(){refreshes++}}))
  }
  find('refresh')
  await new Promise(resolve=>setImmediate(resolve))
  find('accept')()
  assert.equal(posts.length,0)
  find('back')()
  assert.equal(find('confirm'),undefined)
  find('accept')()
  approvals=[]
  find('refresh')()
  find('confirm')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(find('confirm'),undefined)
  approvals=[approval]
  find('refresh')()
  find('accept')
  await new Promise(resolve=>setImmediate(resolve))
  find('accept')()
  const confirm=find('confirm')
  await Promise.all([confirm(),confirm()])
  assert.deepEqual(posts,[{request:url,body:{op:'answer',token:'single',decision:'accept',confirmed:true}}])
  find('refresh')
  await new Promise(resolve=>setImmediate(resolve))
  find('cancelTurn')()
  assert.equal(posts.length,1)
  await find('confirm')()
  assert.equal(refreshes,2)
  assert.deepEqual(posts[1],{request:url,body:{op:'cancel',confirmed:true}})
})

test('standalone task center switches the mounted project without requiring a dialog or session',async ()=>{
  const code=readFileSync(new URL('../../client.js',import.meta.url),'utf8')
  const source=code.slice(code.indexOf('    function RemoteTaskCenter('),code.indexOf('    function TaskDock('))
  let hooks=[],cursor=0
  const effects=[]
  const React={
    useState(value){
      const i=cursor++
      if(i>=hooks.length)hooks.push(value)
      return [hooks[i],next=>{hooks[i]=typeof next==='function'?next(hooks[i]):next}]
    },
    useRef:()=>({current:null}),
    useEffect(fn){effects.push(fn)},
  }
  const h=(type,props,...children)=>({type,props,children:children.flat().filter(Boolean)})
  const requests=[]
  const api=async(method,url)=>{
    requests.push(url)
    if(url.endsWith('projects=1'))return {projects:['one','two'].map(key=>({key,name:key,server:'server',remotePath:'/repo/'+key}))}
    return {rows:[],workerOnline:true}
  }
  const [center,list]=Function('React','h','runtimeT','api','S','D','setTimeout',source+'\nreturn [RemoteTaskCenter,ProjectTasks]')(
    React,h,x=>x,api,{},{},()=>0)
  let updateBindings
  const hosted={Panel(){},subscribe(listener){updateBindings=listener}}
  function render(){
    cursor=0
    effects.length=0
    return center({hosted})
  }
  render()
  const cleanup=effects[0]()
  effects[1]()
  await new Promise(resolve=>setImmediate(resolve))
  const initial=render()
  const first=initial.children.find(el=>el.type===list)
  assert.equal(first.props.key,'one')
  const select=initial.children.find(el=>el.type==='label').children.find(el=>el.type==='select')
  select.props.onChange({target:{value:'two'}})
  const second=render().children.find(el=>el.type===list)
  assert.equal(second.props.key,'two')
  updateBindings([{projectId:'repo',workspaceId:'ws'}])
  const mixed=render()
  assert.equal(mixed.children.find(el=>el.type===list).props.key,'two')
  const choices=mixed.children.find(el=>el.type==='label').children.find(el=>el.type==='select')
  const binding=choices.children.find(el=>el.children[0].includes('repo / ws'))
  choices.props.onChange({target:{value:binding.props.value}})
  const active=render()
  const panel=active.children.flatMap(el=>el.children).find(el=>el.type===hosted.Panel)
  assert.equal(panel.props.projectId,'repo')
  assert.equal(panel.props.workspaceId,'ws')
  assert.equal(active.children.some(el=>el.type===list),false)
  updateBindings([{projectId:'replacement',workspaceId:'ws'}])
  const changed=render()
  assert.equal(changed.children.flatMap(el=>el.children).some(el=>el.type===hosted.Panel),false)
  assert.equal(changed.children.some(el=>el.type===list),false)
  cleanup()
  cursor=0
  hooks=[]
  effects.length=0
  assert.equal(list(second.props).type,'section')
  const stops=effects.map(fn=>fn())
  await new Promise(resolve=>setImmediate(resolve))
  stops.forEach(stop=>stop?.())
  assert.deepEqual(requests,['/dsh-remote-codex/task?projects=1','/dsh-remote-codex/task?projectKey=two&overview=1&before=0'])
})
