import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../../client.js',import.meta.url),'utf8')

test('native workspace tabs keep local and remote inputs and submissions separate',async()=>{
  const dialog = source.slice(source.indexOf('    function WorkspaceDialog('),source.indexOf('    function remoteGoalSnapshot('))
  const state=[], effects=[], calls=[], sessions=[]
  let cursor=0, open
  const React={
    useState(initial){
      const i=cursor++
      if(i>=state.length)state.push(initial)
      return [state[i],next=>{state[i]=next}]
    },
    useEffect(fn){effects.push(fn)},
  }
  const window={addEventListener(_,fn){open=fn}, dispatchEvent(){}}
  const h=(type,props,...children)=>({type,props,children:children.flat().filter(Boolean)})
  const primitives={Modal:'Modal',SegmentedTabs:'Tabs',Input:'Input',Button:'Button',Checkbox:'Checkbox'}
  const runtimeCtx={uiWorkspace:{pickDirectory:async()=>'/device/App',startSession:id=>sessions.push(id)}}
  const api=async(_,url,body)=>{
    calls.push([url,body])
    if(url==='folders')return {folders:['/server/App']}
    return {workspaceId:body.location,name:'App'}
  }
  const renderDialog=Function('React','window','h','primitives','runtimeCtx','api',`
    const D={}, A={}, S={}, WORKSPACE_DIALOG_EVENT='open', ADD_WORKSPACE_PATH='create', WORKSPACE_FOLDERS_PATH='folders'
    const mappingRequest=body=>api('POST','mapping',body)
    const joinRemotePath=()=>'', showRemoteCodexToast=()=>{}, firstLine=x=>x, CustomEvent=class {}
    ${dialog}
    return WorkspaceDialog
  `)(React,window,h,primitives,runtimeCtx,api)
  function render(){
    cursor=0
    effects.length=0
    return renderDialog({t:key=>key})
  }
  const find=(node,type)=>node.type===type?node:node.children?.map(child=>find(child,type)).find(Boolean)
  const submit=()=>render().props.footer.children[1].props.onClick()
  render()
  effects[0]()
  const request={detail:{server:{id:'s',remotePath:'/server'}}}
  open(request)
  const local=render()
  assert.equal(local.type,'Modal')
  await find(local,'Button').props.onClick()
  find(render(),'Tabs').props.onChange('remote')
  render()
  effects[1]()
  await Promise.resolve()
  find(render(),'select').props.onChange({target:{value:'/server/App'}})
  find(render(),'Tabs').props.onChange('local')
  assert.equal(find(render(),'Input').props.value,'/device/App')
  await submit()
  assert.deepEqual(calls.at(-1),['create',{location:'local',path:'/device/App'}])
  render()
  effects[0]()
  open(request)
  find(render(),'Tabs').props.onChange('remote')
  find(render(),'Input').props.onChange({target:{value:'/server/Nested/App'}})
  await submit()
  assert.deepEqual(calls.at(-1),['create',{location:'remote',serverId:'s',path:'/server/Nested/App'}])
  assert.deepEqual(sessions,['local','remote'])
  render()
  effects[0]()
  open(request)
  assert.equal(find(render(),'Checkbox').props.checked,false)
  find(render(),'Checkbox').props.onChange(true)
  await find(render(),'Button').props.onClick()
  await submit()
  assert.deepEqual(calls.at(-1),['mapping',{action:'add',serverId:'s',path:'/device/App'}])
})

test('cloud styling only targets project workspaces and leaves native actions clickable',()=>{
  const code=source.slice(source.indexOf('    function cloudBadgeCss('),source.indexOf('    function codexLogoCss('))
  const css=Function(code+'return cloudBadgeCss')()
  assert.equal(css([]),'')
  assert.match(css(['remote']),/data-row-key="workspace:remote"\]::after/)
  assert.match(css(['remote']),/pointer-events: none/)
  assert.doesNotMatch(source,/menu\.uploadLocalProject|dialog\.upload|direction: 'upload'/)
})
