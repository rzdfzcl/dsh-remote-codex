import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../../client.js', import.meta.url),'utf8')

test('sidebar projects only server children in tree mode and restores the original browser',()=>{
  const code=source.slice(source.indexOf('    function sidebarWorkspaceItems('),source.indexOf('    function CodexLogoStyleLayer('))
  const React={useState:value=>[value,()=>{}],useEffect(){},useMemo:fn=>fn()}
  const servers=[{serverWorkspaceId:'server',localWorkspaceIds:['local','mapped']}]
  const install=new Function('React','h','cachedServers',code+';return installWorkspaceTree')(React,(_,props)=>props,servers)
  const original=()=>{}
  const entry={component:original}
  const dispose=install({entriesOfSlot:()=>[entry],subscribe:()=>()=>{}})
  const items=['server','local','mapped','other'].map(id=>({workspaceId:id,path:'/'+id}))
  const render=groupBy=>entry.component({
    useStore:select=>select({groupBy}),useWorkspaces:select=>select({items}),
  }).useWorkspaces
  const tree=render('workspace-tree')
  const rows=tree(s=>s.items)
  assert.equal(tree(s=>s.items),rows)
  assert.deepEqual(rows.map(w=>w.path),['/server','/server/local-local','/server/local-mapped','/other'])
  assert.equal(render('workspace')(s=>s.items),items)
  assert.equal(items[1].path,'/local')
  dispose()
  assert.equal(entry.component,original)
})

function harness(overrides = {}) {
  const dialog = source.slice(source.indexOf('    function WorkspaceDialog('),source.indexOf('    function remoteGoalSnapshot('))
  const cssMatch = source.match(/const WORKSPACE_DIALOG_CSS = `([\s\S]*?)`/)
  assert.ok(cssMatch)
  const css = cssMatch[1]
  const state=[], effects=[], calls=[], sessions=[], events=[]
  const mappingRows=[]
  let cursor=0, open, picks=0
  const React={
    Fragment:'Fragment',
    useRef(initial){return this.useState(()=>({current:initial}))[0]},
    useState(initial){
      const i=cursor++
      if(i>=state.length)state.push(typeof initial==='function'?initial():initial)
      return [state[i],next=>{state[i]=typeof next==='function'?next(state[i]):next}]
    },
    useEffect(fn){effects.push(fn)},
  }
  const window={
    addEventListener(_,fn){open=fn},
    removeEventListener(){},
    dispatchEvent(event){events.push(event)},
    confirm(){return true},
  }
  const h=(type,props,...children)=>({type,props,children:children.flat().filter(Boolean)})
  const primitives={Modal:'Modal',SegmentedTabs:'Tabs',Input:'Input',Button:'Button',Menu:'Menu',...overrides.primitives}
  const runtimeCtx={
    uiWorkspace:{pickDirectory:async()=>++picks===1?null:'/device/App',startSession:id=>sessions.push(id)},
    get remote(){throw new Error('cannot get property "remote" without inject')},
  }
  const api=async(_,url,body)=>{
    calls.push([url,body])
    if(url==='mapping'){
      if(body.action==='list')return {mappings:mappingRows.map(row=>({...row}))}
      if(body.action==='remove')return {ok:true}
      return {workspaceId:'mapped',name:'App'}
    }
    if(url==='folders'){
      if(overrides.list)return overrides.list(body)
      const parent=body.parent||'/server'
      return {folders:parent==='/server'?['/server/App']:[],path:parent,root:'/server'}
    }
    if(url==='folders/create')return {path:body.parent+'/'+body.name}
    return {workspaceId:body.location,name:'App'}
  }
  const renderDialog=Function('React','window','h','primitives','runtimeCtx','api','WORKSPACE_DIALOG_CSS',`
    const D={}, A={}, S={}, WORKSPACE_DIALOG_EVENT='open', ADD_WORKSPACE_PATH='create', WORKSPACE_FOLDERS_PATH='folders'
    const mappingRequest=body=>api('POST','mapping',body)
    const basenameAny=path=>path.split(/[\\\\/]/).pop(), showRemoteCodexToast=()=>{}, firstLine=x=>x
    const CustomEvent=class { constructor(type,init){ this.type=type; this.detail=init&&init.detail } }
    ${dialog}
    return WorkspaceDialog
  `)(React,window,h,primitives,runtimeCtx,api,css)
  const dialogs=()=>{cursor=0;effects.length=0;return renderDialog({t:key=>key})?.children || []}
  const render=()=>dialogs().at(-1)
  const find=(node,type)=>node?.type===type?node:node?.children?.map(child=>find(child,type)).find(Boolean)
  const findWhere=(node,predicate)=>!node?undefined:predicate(node)?node:node.children?.map(child=>findWhere(child,predicate)).find(Boolean)
  const findByClass=(node,name)=>findWhere(node,item=>item.props?.className?.split?.(' ').includes(name))
  const buttonByLabel=(node,label)=>findWhere(node,item=>
    (item.type==='Button'||item.type==='button')&&item.children?.includes(label))
  const modalFooter=(tree,label)=>buttonByLabel(tree.props.footer,label)
  const permMenu=tree=>find(tree,'Menu')
  const permTrigger=tree=>permMenu(tree)?.props.anchor
  const permValue=tree=>findByClass(permTrigger(tree)||tree,'rc-workspace-perm-value')?.children?.[0]
  const request={detail:{server:{id:'s'}}}
  const openDialog=()=>{render();effects[0]();open(request);return render()}
  const choose=async()=>{
    const btn=findByClass(render(),'rc-workspace-choose')
    assert.equal(btn.props.disabled,false)
    return btn.props.onClick()
  }
  const add=async()=>{
    const btn=modalFooter(render(),'dialog.add')
    assert.equal(btn.props.disabled,false)
    return btn.props.onClick()
  }
  const click=async label=>{
    const btn=buttonByLabel(render(),label)
    assert.equal(btn.props.disabled,false)
    return btn.props.onClick()
  }
  const flush=()=>new Promise(resolve=>setTimeout(resolve,0))
  return {
    state,effects,calls,sessions,events,mappingRows,runtimeCtx,render,dialogs,find,findWhere,findByClass,buttonByLabel,
    modalFooter,permMenu,permTrigger,permValue,request,openDialog,choose,add,click,flush,get picks(){return picks},
  }
}

test('workspace dialog shows the path field with a permission dropdown, centers tabs, and separates choosing from adding',async()=>{
  const h=harness()
  const local=h.openDialog()
  assert.equal(local.type,'Modal')
  assert.equal(local.props.className,'rc-workspace-dialog')
  assert.equal(local.props.contentClassName,'rc-workspace-dialog-content')
  assert.equal(local.props.title,'dialog.addTitle')
  assert.equal(local.props.closeLabel,'dialog.close')
  const tabPanel=h.find(local,'Tabs')
  assert.equal(tabPanel.props.className,'rc-workspace-tabs')
  assert.deepEqual(tabPanel.props.items.map(item=>item.label),['dialog.local','dialog.remote'])
  const panel=h.findWhere(local,item=>item.props?.role==='tabpanel')
  const group=panel.children[0]
  assert.equal(group.props.className,'rc-workspace-path-group')
  const field=h.find(group,'Input')
  assert.equal(field.props['aria-label'],'dialog.localPath')
  assert.equal(field.props.value,'')
  assert.equal(field.props['data-modal-autofocus'],true)
  assert.equal(field.props.className,'rc-workspace-path-input')
  assert.equal(group.children[1].type,'Menu')
  const menu=h.permMenu(local)
  assert.equal(menu.props.open,false)
  assert.equal(menu.props.className,'rc-workspace-perm')
  assert.equal(menu.props.listClassName,'rc-workspace-perm-list')
  assert.equal(menu.props.portal,true)
  assert.equal(menu.props.align,'end')
  assert.deepEqual(menu.props.selectedIds,[])
  assert.equal(menu.props.items[0].type,'label')
  assert.equal(menu.props.items[0].text,'dialog.permsHint')
  assert.deepEqual(menu.props.items.filter(item=>item.type!=='label').map(item=>item.label),
    ['dialog.permsRead','dialog.permsWrite','dialog.permsFull'])
  assert.deepEqual(menu.props.footer.map(item=>item.label),['dialog.permsClear'])
  const trigger=menu.props.anchor
  assert.equal(trigger.type,'button')
  assert.equal(trigger.props['aria-label'],'dialog.permissions: dialog.permsNone')
  assert.equal(trigger.props['aria-haspopup'],'menu')
  assert.equal(trigger.props['aria-expanded'],'false')
  assert.equal(h.permValue(local),'dialog.permsNone')
  assert.equal(h.find(local,'Checkbox'),undefined)
  assert.equal(h.findWhere(local,item=>item.children?.includes('dialog.mapHint')),undefined)
  const folder=panel.children[1]
  assert.equal(folder.props.className,'rc-workspace-folder')
  assert.equal(folder.children.length,1)
  assert.equal(folder.children[0].type,'button')
  assert.deepEqual(folder.children[0].children.map(child=>child.children),[['+'],['dialog.chooseFolder']])
  assert.deepEqual(local.props.footer.children.map(item=>item.children[0]),['dialog.cancel','dialog.add'])
  assert.equal(h.modalFooter(local,'dialog.add').props.disabled,true)
  const style=h.find(local,'style')
  assert.match(style.children[0],/\.rc-workspace-dialog\.rc-workspace-dialog\s*\{[^}]*width:\s*min\(560px,\s*100%\)/)
  assert.match(style.children[0],/\.rc-workspace-dialog\.rc-workspace-dialog\s*\{[^}]*max-height:\s*100%/)
  assert.match(style.children[0],/\.rc-workspace-dialog-content\s*\{[^}]*overflow-y:\s*auto/)
  assert.match(style.children[0],/\.rc-workspace-tabs \[role="tab"\][^}]*justify-content:\s*center/)
  assert.match(style.children[0],/\.rc-workspace-path-field\s*\{[^}]*flex:\s*none/)
  assert.match(style.children[0],/\.rc-workspace-path-group\s*\{[^}]*display:\s*flex/)
  assert.match(style.children[0],/\.rc-workspace-perm-trigger\s*\{[^}]*border-left:/)
  assert.match(style.children[0],/\.rc-workspace-perm-list\s*\{[^}]*min-width:/)
  assert.match(style.children[0],/\.rc-workspace-folder\s*\{[^}]*justify-content:\s*center[^}]*height:\s*114px/)
  assert.match(style.children[0],/\.rc-workspace-choose\s*\{[^}]*justify-content:\s*center[^}]*text-align:\s*center/)
  assert.doesNotMatch(style.children[0],/\.rc-workspace-check/)
  assert.doesNotMatch(source,/'dialog\.map'\s*:/)
  h.find(local,'Tabs').props.onChange('remote')
  const remote=h.render()
  assert.equal(h.find(remote,'Input').props['aria-label'],'dialog.remotePath')
  assert.equal(h.find(remote,'Menu'),undefined)
  assert.equal(h.modalFooter(remote,'dialog.add').props.disabled,true)
  h.find(remote,'Tabs').props.onChange('local')
  assert.equal(h.picks,0)
  assert.deepEqual(h.calls,[])
  await h.choose()
  assert.equal(h.picks,1)
  assert.deepEqual(h.calls,[])
  assert.equal(h.find(h.render(),'Input').props.value,'')
  assert.equal(h.modalFooter(h.render(),'dialog.add').props.disabled,true)
  await h.choose()
  assert.equal(h.picks,2)
  assert.deepEqual(h.calls,[])
  const pickedLocal=h.render()
  assert.equal(h.find(pickedLocal,'Input').props.value,'/device/App')
  assert.equal(h.permMenu(h.render()).props.anchor.props.disabled,false)
  assert.equal(h.modalFooter(h.render(),'dialog.add').props.disabled,false)
  await h.add()
  assert.deepEqual(h.calls.at(-1),['create',{location:'local',serverId:'s',path:'/device/App'}])
  assert.equal(h.sessions.at(-1),'local')
  assert.equal(h.events.at(-1).type,'remote-codex-workspaces-changed')
  const reopened=h.openDialog()
  assert.equal(h.permValue(reopened),'dialog.permsNone')
  h.find(reopened,'Tabs').props.onChange('remote')
  await h.choose()
  assert.deepEqual(h.calls.at(-1),['folders',{serverId:'s',parent:''}])
  assert.equal(h.render().props.title,'dialog.browse')
  assert.equal(h.modalFooter(h.render(),'dialog.selectFolder').props.disabled,true)
  await h.buttonByLabel(h.render(),'App').props.onDoubleClick()
  assert.deepEqual(h.calls.at(-1),['folders',{serverId:'s',parent:'/server/App'}])
  await h.click('dialog.up')
  await h.buttonByLabel(h.render(),'App').props.onDoubleClick()
  await h.click('dialog.newFolder')
  const folderName=h.findWhere(h.render(),node=>node.props?.['aria-label']==='dialog.folderName')
  folderName.props.onChange({target:{value:'Nested'}})
  await h.click('dialog.createFolder')
  assert.deepEqual(h.calls.at(-2),['folders/create',{serverId:'s',parent:'/server/App',name:'Nested'}])
  assert.equal(h.modalFooter(h.render(),'dialog.selectFolder').props.disabled,false)
  h.modalFooter(h.render(),'dialog.selectFolder').props.onClick()
  const pickedRemote=h.render()
  assert.equal(pickedRemote.props.title,'dialog.addTitle')
  assert.equal(h.find(pickedRemote,'Input').props.value,'/server/App/Nested')
  assert.equal(h.find(pickedRemote,'Tabs').props.value,'remote')
  await h.add()
  assert.deepEqual(h.calls.at(-1),['create',{location:'remote',serverId:'s',path:'/server/App/Nested'}])
  assert.equal(h.events.at(-1).type,'remote-codex-workspaces-changed')
})

test('remote picker switches server drives, filters and selects without calling the local picker',async()=>{
  const home='C:\\Users\\Administrator'
  const h=harness({list:async({parent})=>({
    path:parent||home,root:home,roots:['C:\\','D:\\'],
    folders:parent==='D:\\'?['D:\\ai_workspace','D:\\Other']:[],
  })})
  h.find(h.openDialog(),'Tabs').props.onChange('remote')
  await h.choose()
  await h.click('dialog.up')
  assert.equal(h.calls.at(-1)[1].parent,'C:\\Users')
  await h.click('dialog.up')
  assert.equal(h.calls.at(-1)[1].parent,'C:\\')
  await h.click('D:\\')
  assert.equal(h.modalFooter(h.render(),'dialog.selectFolder').props.disabled,true)
  h.findWhere(h.render(),n=>n.props?.['aria-label']==='dialog.filter').props.onChange({target:{value:'AI'}})
  assert.equal(h.buttonByLabel(h.render(),'Other'),undefined)
  await h.click('ai_workspace')
  assert.equal(h.picks,0)
  assert.deepEqual(h.calls.at(-1),['folders',{serverId:'s',parent:'D:\\'}])
  h.modalFooter(h.render(),'dialog.selectFolder').props.onClick()
  await h.add()
  assert.deepEqual(h.calls.at(-1),['create',{location:'remote',serverId:'s',path:'D:\\ai_workspace'}])
})

test('creating under a selected remote folder keeps the new path when reopening the picker',async()=>{
  const h=harness()
  h.find(h.openDialog(),'Tabs').props.onChange('remote')
  await h.choose()
  await h.click('App')
  await h.click('dialog.newFolder')
  h.findWhere(h.render(),n=>n.props?.['aria-label']==='dialog.folderName')
    .props.onChange({target:{value:'Nested'}})
  await h.click('dialog.createFolder')
  assert.deepEqual(h.calls.at(-2),['folders/create',{serverId:'s',parent:'/server/App',name:'Nested'}])
  assert.equal(h.find(h.render(),'Input').props.value,'/server/App/Nested')
  h.render().props.onClose()
  assert.equal(h.find(h.render(),'Input').props.value,'')
  await h.choose()
  assert.equal(h.calls.at(-1)[1].parent,'/server/App/Nested')
  h.render().props.onClose()
  h.find(h.render(),'Input').props.onChange({target:{value:'/server/Other'}})
  await h.choose()
  assert.equal(h.calls.at(-1)[1].parent,'/server/Other')
})

test('remote chooser opens over the form, retries and ignores late results after close',async()=>{
  let finish, attempt=0
  const h=harness({list:async()=>{
    if(++attempt===1)return new Promise(resolve=>{finish=resolve})
    if(attempt===2)throw new Error('offline')
    return {root:'/server',path:'/server/App',folders:[]}
  }})
  h.find(h.openDialog(),'Tabs').props.onChange('remote')
  h.find(h.render(),'Input').props.onChange({target:{value:'/server/App'}})
  const pending=h.choose()
  assert.deepEqual(h.dialogs().map(dialog=>dialog.props.title),['dialog.addTitle','dialog.browse'])
  assert.ok(h.findWhere(h.render(),node=>node.children?.includes('dialog.loadingFolders')))
  h.render().props.onClose()
  assert.equal(h.dialogs().length,1)
  assert.equal(h.find(h.render(),'Input').props.value,'/server/App')
  await h.choose()
  assert.equal(h.picks,0)
  assert.equal(h.modalFooter(h.render(),'dialog.selectFolder').props.disabled,true)
  await h.click('dialog.retry')
  finish({root:'/server',path:'/server',folders:['/server/Old']})
  await pending
  assert.ok(h.findWhere(h.render(),node=>node.children?.includes('dialog.emptyFolders')))
  assert.equal(h.find(h.render(),'Input').props.value,'/server/App')
})

test('permission dropdown multi-selects levels, shows the effective level, and sends selected permissions',async()=>{
  const h=harness()
  let tree=h.openDialog()
  h.find(tree,'Input').props.onChange({target:{value:'/device/App'}})
  tree=h.render()
  let menu=h.permMenu(tree)
  menu.props.anchor.props.onClick()
  tree=h.render()
  menu=h.permMenu(tree)
  assert.equal(menu.props.open,true)
  assert.equal(menu.props.anchor.props['aria-expanded'],'true')
  menu.props.onSelect('read')
  tree=h.render();menu=h.permMenu(tree)
  assert.deepEqual(menu.props.selectedIds,['read'])
  assert.equal(h.permValue(tree),'dialog.permsRead')
  assert.ok(h.findWhere(tree,item=>item.children?.includes('dialog.accessHint.read')))
  assert.ok(h.findWhere(tree,item=>item.children?.includes('dialog.mapHint')))
  menu.props.onSelect('write')
  tree=h.render();menu=h.permMenu(tree)
  assert.deepEqual(menu.props.selectedIds,['read','write'])
  assert.equal(h.permValue(tree),'dialog.permsWrite')
  assert.ok(h.findWhere(tree,item=>item.children?.includes('dialog.accessHint.write')))
  menu.props.onSelect('full')
  tree=h.render();menu=h.permMenu(tree)
  assert.deepEqual(menu.props.selectedIds,['read','write','full'])
  assert.equal(h.permValue(tree),'dialog.permsFull')
  assert.ok(h.findWhere(tree,item=>item.children?.includes('dialog.accessHint.full')))
  menu.props.onSelect('read')
  tree=h.render();menu=h.permMenu(tree)
  assert.deepEqual(menu.props.selectedIds,['write','full'])
  assert.equal(h.permValue(tree),'dialog.permsFull')
  h.find(tree,'Tabs').props.onChange('remote')
  tree=h.render()
  assert.equal(h.permMenu(tree),undefined)
  h.find(tree,'Tabs').props.onChange('local')
  tree=h.render()
  menu=h.permMenu(tree)
  assert.equal(menu.props.open,false)
  assert.deepEqual(menu.props.selectedIds,['write','full'])
  menu.props.anchor.props.onClick()
  tree=h.render();menu=h.permMenu(tree)
  menu.props.onSelect('rc-perm-clear')
  tree=h.render();menu=h.permMenu(tree)
  assert.deepEqual(menu.props.selectedIds,[])
  assert.equal(menu.props.open,false)
  assert.equal(h.permValue(tree),'dialog.permsNone')
  assert.equal(h.findWhere(tree,item=>item.children?.includes('dialog.mapHint')),undefined)
  menu.props.anchor.props.onClick()
  tree=h.render();menu=h.permMenu(tree)
  menu.props.onSelect('write')
  tree=h.render();menu=h.permMenu(tree)
  menu.props.onSelect('read')
  tree=h.render();menu=h.permMenu(tree)
  assert.deepEqual(menu.props.selectedIds,['write','read'])
  assert.equal(h.permValue(tree),'dialog.permsWrite')
  menu.props.onClose()
  tree=h.render()
  assert.equal(h.permMenu(tree).props.open,false)
  await h.add()
  assert.deepEqual(h.calls.at(-1),['mapping',{action:'add',path:'/device/App',serverId:'s',permissions:['write','read']}])
  assert.equal(h.sessions.at(-1),'mapped')
  assert.equal(h.events.at(-1).type,'remote-codex-workspaces-changed')
  const reopened=h.openDialog()
  assert.deepEqual(h.permMenu(reopened).props.selectedIds,[])
  assert.equal(h.permValue(reopened),'dialog.permsNone')
})

test('existing local folder mappings show their access level',async()=>{
  const h=harness()
  h.mappingRows.push(
    {id:'m1',workspaceId:'ws-1',root:'/device/Old',serverId:'s',online:true,access:'write'},
    {id:'m2',workspaceId:'ws-2',root:'/device/Legacy',serverId:'s',online:false},
  )
  h.openDialog()
  h.effects[1]()
  await h.flush()
  const tree=h.render()
  assert.ok(h.findWhere(tree,item=>item.children?.some(child=>typeof child==='string'&&child==='dialog.permsWrite · dialog.online')))
  assert.ok(h.findWhere(tree,item=>item.children?.some(child=>typeof child==='string'&&child==='dialog.permsFull · dialog.offline')))
  assert.deepEqual(h.calls.at(-1),['mapping',{action:'list'}])
})

test('an unavailable local folder picker reports an error and manual paths still add',async()=>{
  const h=harness()
  h.openDialog()
  delete h.runtimeCtx.uiWorkspace.pickDirectory
  await h.choose()
  const alert=h.findWhere(h.render(),node=>node.props?.role==='alert')
  assert.deepEqual(alert.children,['dialog.chooseUnavailable'])
  h.find(h.render(),'Input').props.onChange({target:{value:'/device/Manual'}})
  await h.add()
  assert.deepEqual(h.calls.at(-1),['create',{location:'local',serverId:'s',path:'/device/Manual'}])
})

test('permission dropdown falls back to an inline multi-select when Menu is unavailable',async()=>{
  const h=harness({primitives:{Menu:undefined}})
  const tree=h.openDialog()
  assert.equal(h.permMenu(tree),undefined)
  const details=h.find(tree,'details')
  assert.equal(details.props.className,'rc-workspace-perm rc-workspace-perm-fallback')
  assert.equal(h.find(details,'summary').props.className,'rc-workspace-perm-trigger')
  assert.equal(h.permValue(tree),'dialog.permsNone')
  const readOption=h.findWhere(details,item=>item.type==='label'&&item.children?.includes('dialog.permsRead'))
  assert.ok(readOption)
  readOption.children[0].props.onChange()
  const selected=h.render()
  assert.equal(h.permValue(selected),'dialog.permsRead')
  const nextRead=h.findWhere(h.find(selected,'details'),item=>item.type==='label'&&item.children?.includes('dialog.permsRead'))
  assert.equal(nextRead.children[0].props.checked,true)
})

test('cloud styling only targets project workspaces and leaves native actions clickable',()=>{
  const code=source.slice(source.indexOf('    function cloudBadgeCss('),source.indexOf('    function codexLogoCss('))
  const css=Function(code+'return cloudBadgeCss')()
  assert.equal(css([]),'')
  assert.match(css(['remote']),/data-row-key="workspace:remote"\]::after/)
  assert.match(css(['remote']),/pointer-events: none/)
  assert.doesNotMatch(source,/menu\.uploadLocalProject|dialog\.upload|direction: 'upload'/)
})
