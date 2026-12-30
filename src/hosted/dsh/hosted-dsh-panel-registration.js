// DSH plugin-side registration for the project context menu and overlay. The
// actual shell calls this only after supplying an authenticated backend fetch,
// configured workspace resolver, and durable events/cursor adapter.
import { createHostedTaskPanel } from '../ui/hosted-task-panel.js'
import { createHostedDshBrowserClient } from './hosted-dsh-browser-client.js'

export function registerHostedDshPanel({ ctx, React, invoke, resolveProject, readCursor, applyEvents, openSettings }) {
  if (typeof ctx?.effect !== 'function' || typeof resolveProject !== 'function' || typeof invoke !== 'function' ||
      typeof readCursor !== 'function' || typeof applyEvents !== 'function') throw new Error('Configured DSH task panel required')
  const h = React.createElement
  const Panel = createHostedTaskPanel(React)
  const listeners = new Set()
  let selected = null
  const show = project => { selected = project; for (const listener of listeners) listener(project) }
  function BoundPanel({workspaceId,projectId}) {
    const client = React.useMemo(()=>createHostedDshBrowserClient(input=>{
      if (resolveProject({workspaceId})?.projectId!==projectId) throw new Error('Hosted binding changed')
      return invoke({...input,expectedProjectId:projectId})
    },workspaceId),[workspaceId,projectId])
    const localRead = React.useMemo(()=> (projectId,taskId)=>readCursor(workspaceId,projectId,taskId),[workspaceId])
    const localApply = React.useMemo(()=> batch=>applyEvents(workspaceId,batch),[workspaceId])
    return h(Panel,{key:JSON.stringify([workspaceId,projectId]),client,projectId,readCursor:localRead,applyEvents:localApply})
  }
  function Overlay() {
    const [project,setProject] = React.useState(selected)
    React.useEffect(()=>{listeners.add(setProject);return ()=>listeners.delete(setProject)},[])
    if (!project) return null
    return h('div',{role:'dialog','aria-label':'托管任务',style:{position:'fixed',inset:0,zIndex:3000,background:'rgba(0,0,0,.4)',display:'grid',placeItems:'center'}},
      h('div',{style:{background:'var(--background, #fff)',color:'var(--foreground, #111)',width:'min(760px, 90vw)',maxHeight:'85vh',overflow:'auto',padding:16,borderRadius:8}},
        h('button',{type:'button',onClick:()=>show(null),'aria-label':'关闭托管任务'},'关闭'),
        h(BoundPanel,project)))
  }
  ctx.effect(()=>ctx.contextMenus.register({
    id:'remote-codex.hosted-tasks',target:'workspace',order:146,
    resolve(target) {
      const project = resolveProject(target)
      if (!project?.workspaceId || !project.projectId) return []
      return [{id:'hostedTasks',label:'托管任务',run:()=>{
        if (resolveProject(project)?.projectId !== project.projectId) return
        if (!openSettings?.(project)) show(project)
      }}]
    },
  }),'remote-codex: hosted task project menu')
  ctx.effect(()=>ctx.slots.inject('shell.overlay',()=>ctx.slots.register({
    name:'shell.overlay',id:'remote-codex-hosted-task-panel',order:201,
  },Overlay)),'remote-codex: hosted task overlay')
  return {Panel:BoundPanel,checkSelection(){
    if(selected && resolveProject(selected)?.projectId!==selected.projectId)show(null)
  }}
}
