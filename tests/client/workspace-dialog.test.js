import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../../client.js',import.meta.url),'utf8')

test('workspace tabs only open the selected picker on explicit add',async()=>{
  const dialog = source.slice(source.indexOf('    function WorkspaceDialog('),source.indexOf('    function remoteGoalSnapshot('))
  const state=[], effects=[], calls=[], sessions=[]
  let cursor=0, open, picks=0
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
  const runtimeCtx={
    uiWorkspace:{pickDirectory:async()=>++picks===1?null:'/device/App',startSession:id=>sessions.push(id)},
    get remote(){throw new Error('cannot get property "remote" without inject')},
  }
  const api=async(_,url,body)=>{
    calls.push([url,body])
    if(url==='folders')return {folders:body.parent==='/server'?['/server/App']:[]}
    if(url==='folders/create')return {path:body.parent+'/'+body.name}
    if(url==='mapping')return {workspaceId:'mapped',name:'App'}
    return {workspaceId:body.location,name:'App'}
  }
  const renderDialog=Function('React','window','h','primitives','runtimeCtx','api',`
    const D={}, A={}, S={}, WORKSPACE_DIALOG_EVENT='open', ADD_WORKSPACE_PATH='create', WORKSPACE_FOLDERS_PATH='folders'
    const mappingRequest=body=>api('POST','mapping',body)
    const basenameAny=path=>path.split('/').pop(), showRemoteCodexToast=()=>{}, firstLine=x=>x, CustomEvent=class {}
    ${dialog}
    return WorkspaceDialog
  `)(React,window,h,primitives,runtimeCtx,api)
  function render(){
    cursor=0
    effects.length=0
    return renderDialog({t:key=>key})
  }
  const find=(node,type)=>node.type===type?node:node.children?.map(child=>find(child,type)).find(Boolean)
  const add=()=>find(render(),'Button').props.onClick()
  const click=label=>{
    const locate=node=>node.type==='Button'&&node.children.includes(label)?node:node.children?.map(locate).find(Boolean)
    const btn=locate(render())
    assert.equal(btn.props.disabled,false)
    return btn.props.onClick()
  }
  render()
  effects[0]()
  const request={detail:{server:{id:'s',remotePath:'/server'}}}
  open(request)
  const local=render()
  assert.equal(local.type,'Modal')
  assert.equal(find(local,'Input'),undefined)
  assert.deepEqual(find(local,'Button').children,['dialog.add'])
  assert.equal(local.props.footer.children.length,1)
  find(local,'Tabs').props.onChange('remote')
  render()
  effects[1]()
  find(render(),'Tabs').props.onChange('local')
  assert.equal(picks,0)
  assert.deepEqual(calls,[])
  await add()
  assert.equal(picks,1)
  assert.deepEqual(calls,[])
  await add()
  assert.deepEqual(calls.at(-1),['create',{location:'local',path:'/device/App'}])
  render()
  effects[0]()
  open(request)
  find(render(),'Tabs').props.onChange('remote')
  await add()
  assert.deepEqual(calls.at(-1),['folders',{serverId:'s',parent:'/server'}])
  assert.equal(render().props.footer.children[1].props.disabled,true)
  await click('App')
  assert.deepEqual(calls.at(-1),['folders',{serverId:'s',parent:'/server/App'}])
  await click('dialog.up')
  await click('App')
  await click('dialog.newFolder')
  const browser=render().children[0].children[0]
  find(browser.children[2],'Input').props.onChange({target:{value:'Nested'}})
  await click('dialog.createFolder')
  assert.deepEqual(calls.at(-2),['folders/create',{serverId:'s',parent:'/server/App',name:'Nested'}])
  assert.deepEqual(sessions,['local'])
  await render().props.footer.children[1].props.onClick()
  assert.deepEqual(calls.at(-1),['create',{location:'remote',serverId:'s',path:'/server/App/Nested'}])
  assert.equal(picks,2)
  assert.deepEqual(sessions,['local','remote'])
  render()
  effects[0]()
  open(request)
  assert.equal(find(render(),'Checkbox').props.checked,false)
  find(render(),'Checkbox').props.onChange(true)
  await add()
  assert.deepEqual(calls.at(-1),['mapping',{action:'add',serverId:'s',path:'/device/App'}])
  assert.equal(sessions.at(-1),'mapped')
  render()
  effects[0]()
  open(request)
  delete runtimeCtx.uiWorkspace.pickDirectory
  await find(render(),'Button').props.onClick()
  const panel=render().children[0]
  const alert=panel.children.find(node=>node.props?.role==='alert')
  assert.deepEqual(alert.children,['dialog.chooseUnavailable'])
  find(render(),'Input').props.onChange({target:{value:'/device/Manual'}})
  await add()
  assert.deepEqual(calls.at(-1),['create',{location:'local',path:'/device/Manual'}])
})

test('cloud styling only targets project workspaces and leaves native actions clickable',()=>{
  const code=source.slice(source.indexOf('    function cloudBadgeCss('),source.indexOf('    function codexLogoCss('))
  const css=Function(code+'return cloudBadgeCss')()
  assert.equal(css([]),'')
  assert.match(css(['remote']),/data-row-key="workspace:remote"\]::after/)
  assert.match(css(['remote']),/pointer-events: none/)
  assert.doesNotMatch(source,/menu\.uploadLocalProject|dialog\.upload|direction: 'upload'/)
})
