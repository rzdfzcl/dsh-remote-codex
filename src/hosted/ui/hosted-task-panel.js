// React component factory for DSH's project-level hosted task view. The DSH
// shell supplies React and an authenticated backend client; never pass host
// credentials to the browser. The persistence adapter must write events and
// cursor together. This component does not open a remote connection itself.
import { createHostedTaskView } from './hosted-task-view.js'

// Read approvals independently of events. A project that intentionally has no
// approval capability must still show its durable event history.
export async function readHostedTaskDetails(client,projectId,taskId,canReadApproval){
  const task=await client.read(projectId,taskId)
  const settled=await Promise.allSettled([
    canReadApproval?Promise.resolve().then(()=>client.approvals(projectId,taskId)):[],
    Promise.resolve().then(()=>client.events(projectId,taskId,Math.max(0,(task?.sequence||0)-50),50)),
  ])
  const value=result=>result.status==='fulfilled'&&Array.isArray(result.value)?result.value:[]
  return {approvals:value(settled[0]),events:value(settled[1])}
}

export function createHostedTaskPanel(React) {
  const h = React.createElement
  const Review=createHostedReview(React)
  return function HostedTaskPanel({ client, projectId, readCursor, applyEvents, pollMs = 2000 }) {
    const [snapshot, setSnapshot] = React.useState({ project: projectId, connected: false, tasks: [] })
    const [selected, setSelected] = React.useState(null)
    const [settings,setSettings]=React.useState(null)
    const [prompt, setPrompt] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [error, setError] = React.useState('')
    const [approvals, setApprovals] = React.useState([])
    const [recentEvents,setRecentEvents]=React.useState([])
    const view = React.useRef(null)
    const request = React.useRef(null)
    const epoch = React.useRef(0)
    React.useEffect(() => {
      const current = ++epoch.current
      let active = true
      const controller = createHostedTaskView({ client, readCursor, applyEvents,
        onChange: state => { if (active) setSnapshot(state) } })
      view.current = controller
      request.current = null
      setSettings(null);setSelected(null); setPrompt(''); setError(''); setApprovals([]); setRecentEvents([]); setBusy(false)
      void controller.selectProject(projectId)
      const timer = setInterval(() => { if (active) void controller.refresh() }, Math.max(1000, pollMs))
      return () => {
        active = false
        clearInterval(timer)
        if (epoch.current === current) {
          epoch.current++
          view.current = null
          // Prevent an old in-flight response from applying events for a new project.
          void controller.selectProject(null)
        }
      }
    }, [client, projectId, readCursor, applyEvents, pollMs])

    React.useEffect(()=>{
      let active=true,inFlight=false
      const poll=async()=>{
        if(inFlight)return
        inFlight=true
        try{
          const info=await client.settings(projectId)
          if(active)setSettings(info?.projectId===projectId?info:null)
        }catch{if(active)setSettings(null)}
        finally{inFlight=false}
      }
      void poll()
      const timer=setInterval(()=>void poll(),Math.max(5000,pollMs))
      return()=>{active=false;clearInterval(timer)}
    },[client,projectId,pollMs])
    const currentSettings=settings?.projectId===projectId?settings:null
    const capability=action=>snapshot.project===projectId&&currentSettings?.capabilities?.[action]===true
    const canReadApproval=capability('readApproval')
    React.useEffect(() => {
      if (!selected || snapshot.project !== projectId || !snapshot.tasks.some(task => task.id === selected)) {
        setApprovals([]);setRecentEvents([])
        return
      }
      setApprovals([]);setRecentEvents([])
      let active = true
      let inFlight=false
      const poll = async () => {
        if(inFlight)return
        inFlight=true
        try {
          const details=await readHostedTaskDetails(client,projectId,selected,canReadApproval)
          if(active){setApprovals(details.approvals);setRecentEvents(details.events)}
        } catch { if (active) setApprovals([]) }
        finally {inFlight=false}
      }
      void poll()
      const timer = setInterval(() => void poll(), Math.max(1000, pollMs))
      return () => { active = false; clearInterval(timer) }
    }, [client, projectId, selected, snapshot.project, pollMs, canReadApproval])

    const act = async operation => {
      if (busy) return
      const token = epoch.current
      setBusy(true); setError('')
      try { await operation() }
      catch { if (token === epoch.current) setError('操作未确认，请刷新任务状态后重试。') }
      finally { if (token === epoch.current) setBusy(false) }
    }
    const submit = (taskId = null) => act(async () => {
      if (!prompt.trim()||!capability('enqueue')) return
      if (!request.current || request.current.text !== prompt || request.current.taskId !== taskId) request.current = { id: crypto.randomUUID(), text: prompt, taskId }
      const token = epoch.current, pending = request.current
      const payload = { input: [{ type: 'text', text: pending.text }] }
      const task = taskId ? await client.continueTask(projectId, taskId, pending.id, payload) : await client.enqueue(projectId, pending.id, payload)
      if (token !== epoch.current) return
      request.current = null
      setPrompt('')
      setSelected(task.id)
      await view.current?.refresh()
    })
    const cancel = id => act(async () => { if(capability('cancel'))await view.current?.requestCancel(id) })
    const decide = (id, decision) => act(async () => {
      if(!capability('decideApproval'))return
      const token = epoch.current
      await client.decideApproval(projectId, selected, id, decision)
      if (token !== epoch.current) return
      // A sent decision is not an app-server acknowledgement. Re-read live
      // approvals and task status rather than marking terminal or resolved here.
      const pending = await client.approvals(projectId, selected)
      if (token !== epoch.current) return
      setApprovals(Array.isArray(pending) ? pending : [])
      await view.current?.refresh()
    })
    const selectedTask = snapshot.tasks.find(task => task.id === selected)
    const rowNodes = snapshot.tasks.map(task => h('li', { key: task.id, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0' } },
      h('button', { type: 'button', onClick: () => setSelected(task.id), 'aria-pressed': selected === task.id }, task.id.slice(0, 8) + ' · 第 ' + (task.round || 1) + ' 轮'),
      h('span', { style: { flex: 1 } }, task.displayStatus),
      !['completed','failed','cancelled','cancelling'].includes(task.status)
        ? h('button', { type: 'button', disabled: busy || !snapshot.connected || !capability('cancel'), onClick: () => cancel(task.id) }, '请求取消') : null))
    const eventNodes=recentEvents.map(event=>h('li',{key:event.sequence},
      h('span',null,'#'+event.sequence+' '+(event.itemType||event.type)+(event.status?' · '+event.status:'')),
      event.item?.text?h('p',{style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}},event.item.text):null))
    const approvalNodes = approvals.map(item => item.state && item.state !== 'live'
      ? h('li', { key: item.requestId }, item.state === 'awaitingConfirmation'
        ? (item.decision === 'allowOnce' ? '已允许一次' : '已拒绝') + '，等待远端确认' +
          (item.decidedAt ? ' · ' + new Date(item.decidedAt).toLocaleString() : '')
        : '审批请求已失联，请等待重新连接并核对远端状态')
      : h('li', { key: item.requestId },
      h('p', null, item.method === 'item/fileChange/requestApproval' ? '文件修改审批' : '命令审批'),
      item.review || item.command ? h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, item.review || item.command) : h('p', null, '缺少可核实详情'),
      h('button', { type: 'button', disabled: busy || !snapshot.connected || !capability('decideApproval') || item.allowOnce !== true,
        onClick: () => decide(item.requestId, 'allowOnce') }, '允许一次'),
      h('button', { type: 'button', disabled: busy || !snapshot.connected || !capability('decideApproval'), onClick: () => decide(item.requestId, 'deny') }, '拒绝')))
    return h('section', { 'aria-label': '托管任务' },
      h('header', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
        h('h3', { style: { flex: 1 } }, '托管任务'),
        h('span', { role: 'status' }, snapshot.connected ? '连接正常' : '尚未确认远端状态'),
        h('button', { type: 'button', disabled: busy, onClick: () => void view.current?.refresh() }, '刷新')),
      error ? h('p', { role: 'alert' }, error) : null,
      h('section',{'aria-label':'项目设置'},h('h4',null,'项目设置'),
        currentSettings?h('div',null,
          h('p',null,'服务器并发上限：'+currentSettings.concurrency),
          h('p',null,currentSettings.environment?'初始化环境：'+currentSettings.environment.runtime.name+' '+currentSettings.environment.runtime.version+' · '+(currentSettings.environment.version||'')+
            (currentSettings.environment.network==='setupOnly'?' · 仅初始化可联网':' · 禁网'):'未配置隔离环境初始化'),
          h('p',null,currentSettings.delivery?'交付目标：'+currentSettings.delivery.repository+' → '+currentSettings.delivery.baseBranch:'未配置或未授权 PR 交付'),
          h('p',null,'权限：'+(capability('enqueue')?'可提交':'只读')+'，'+(capability('cancel')?'可取消':'不可取消')+'，'+(capability('decideApproval')?'可审批':'不可审批')),
          h('p',null,'设置由远端宿主操作者配置；本面板只读。')):h('p',null,'项目权限尚未确认；写操作暂不可用。')),

      h('label', null, '新建托管任务', h('textarea', { value: prompt, onChange: e => setPrompt(e.target.value), rows: 4,
        style: { display: 'block', width: '100%' }, placeholder: '输入任务要求（独立工作区）' })),
      h('button', { type: 'button', disabled: busy || !prompt.trim() || !snapshot.connected || !capability('enqueue'), onClick: () => submit() }, '提交任务'),
      selectedTask?.threadId && ['completed','failed','cancelled'].includes(selectedTask.status)
        ? h('button', { type: 'button', disabled: busy || !prompt.trim() || !snapshot.connected || !capability('enqueue'), onClick: () => submit(selectedTask.id) }, '继续此任务') : null,
      h('ul', { 'aria-label': '任务列表' }, rowNodes),
      selected && canReadApproval ? h('section', { 'aria-label': '任务审批' }, h('h4', null, '待审批'), h('ul', null, approvalNodes)) : null,
      selected ? h('section',{'aria-label':'最近事件'},h('h4',null,'最近 50 条事件'),h('ul',null,eventNodes)):null,
      capability('deliverPreview') && selectedTask && ['completed','failed','cancelled'].includes(selectedTask.status)
        ? h(Review,{key:JSON.stringify([projectId,selected,selectedTask.round]),client,projectId,id:selected,
            connected:snapshot.connected,canPublish:!!currentSettings.delivery && capability('deliver'),busy}) : null)
  }
}

// Each task round owns its selection and confirmation. Remounting the panel
// discards pending reviews and ignores responses from the preceding round.
export function createHostedReview(React) {
  const h=React.createElement
  const pre={whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:320,overflow:'auto',padding:10,
    borderRadius:6,background:'rgba(127,127,127,.09)',fontSize:12}
  return function HostedReview({client,projectId,id,connected,canPublish,busy}){
    const [changes,setChanges]=React.useState(null)
    const [diff,setDiff]=React.useState(null)
    const [paths,setPaths]=React.useState([])
    const [message,setMessage]=React.useState('')
    const [preview,setPreview]=React.useState(null)
    const [result,setResult]=React.useState(null)
    const [pending,setPending]=React.useState('')
    const [error,setError]=React.useState('')
    const active=React.useRef(null)
    React.useEffect(()=>()=>{active.current=null},[])
    React.useEffect(()=>{
      if(!connected || !canPublish)setPreview(null)
    },[connected,canPublish])
    const locked=busy || !connected || !!pending
    async function run(kind,request,apply){
      if(locked || active.current)return
      const ticket={}
      active.current=ticket
      setError('')
      setPending(kind)
      setPreview(null)
      try{
        const value=await request()
        if(active.current===ticket)apply(value)
      }catch{
        if(active.current===ticket)setError(kind==='publish'
          ?'交付结果未确认，请先核对远端分支和 PR，再刷新变更。'
          :kind==='preview'?'无法预览，请刷新变更并核对所选文件和差异大小。'
          :'无法读取变更，请检查任务状态、文件大小及审阅权限。')
      }finally{
        if(active.current===ticket){active.current=null;setPending('')}
      }
    }
    const load=()=>run('list',()=>client.changes(projectId,id),value=>{
      setChanges(value)
      setDiff(null)
      setPaths(value.files.filter(f=>f.committed).map(f=>f.path))
    })
    const inspect=path=>run('diff',()=>client.changes(projectId,id,path),value=>{
      if(value.head!==changes.head || value.path!==path){setChanges(null);setDiff(null);throw new Error('Task changed')}
      setDiff(value)
    })
    const choose=(path,checked)=>{
      setPreview(null)
      setPaths(prev=>checked?[...prev,path]:prev.filter(p=>p!==path))
    }
    const review=()=>run('preview',()=>client.previewDelivery(projectId,id,paths,message),value=>{
      if(value.head!==changes.head){setChanges(null);setDiff(null);throw new Error('Task changed')}
      setPreview(value)
    })
    const publish=()=>run('publish',()=>client.confirmDelivery(projectId,id,{
      confirmed:true,previewToken:preview.previewToken,fingerprint:preview.fingerprint,selected:preview.selected,
      destination:preview.destination,message:preview.message,
    }),value=>{setResult(value);setChanges(null);setDiff(null);setPaths([]);setMessage('')})
    const button=(label,onClick,disabled=false)=>h('button',{type:'button',disabled:locked||disabled,onClick},label)
    const rows=changes?.files.map(file=>{
      const label=[file.committed && '已提交',file.staged && '已暂存',file.untracked && '未跟踪',file.working && '工作区',
        file.binary?'二进制':file.added!=null?'+'+file.added+' −'+file.deleted:null].filter(Boolean).join(' · ')
      return h('li',{key:file.path,style:{display:'flex',alignItems:'center',flexWrap:'wrap',gap:8,padding:'6px 0'}},
        canPublish && h('input',{type:'checkbox','aria-label':'交付 '+file.path,checked:paths.includes(file.path),
          disabled:locked || file.committed || !!changes.blocked,onChange:e=>choose(file.path,e.target.checked)}),
        h('button',{type:'button',style:{overflowWrap:'anywhere',whiteSpace:'pre-wrap',textAlign:'left'},disabled:locked,
          onClick:()=>inspect(file.path)},file.path),h('small',null,label))
    })
    return h('section',{'aria-label':'审阅变更','aria-busy':!!pending},
      h('h4',null,'审阅变更'),button(changes?'刷新变更':'查看变更',load),
      pending && h('span',{role:'status'},pending==='publish'?' 正在交付…':' 正在读取…'),
      error && h('p',{role:'alert'},error),
      changes && h('div',null,
        h('p',null,changes.branch,' · ',changes.base.slice(0,10),' → ',changes.head.slice(0,10)),
        changes.blocked && h('p',{role:'alert'},changes.blocked==='staged'?'有已暂存文件，请先在工作树中处理暂存区。':'工作区抵消了已提交的改动，请先核对任务分支。'),
        rows.length?h('ul',{style:{listStyle:'none',padding:0,maxHeight:300,overflow:'auto'}},rows):h('p',null,'相对任务基线没有改动。'),
        diff && h('div',null,h('strong',null,diff.path),
          ...[['committed','已提交'],['staged','已暂存'],['working','工作区']].map(([field,title])=>diff[field]
            ?h('div',{key:field},h('h5',null,title),h('pre',{style:pre},diff[field])):null)),
        canPublish && !changes.blocked && rows.length>0 && h('div',null,
          h('p',null,'已选 '+paths.length+' / '+rows.length+'。已提交文件会随任务分支一起交付。'),
          h('label',null,'提交及 PR 标题 ',h('input',{value:message,disabled:locked,onChange:e=>{setMessage(e.target.value);setPreview(null)}})),
          button('预览交付',review,!paths.length||!message.trim()),
          preview && h('div',null,
            h('p',null,preview.destination.repository+' · '+preview.branch+' → '+preview.destination.baseBranch),
            h('strong',null,preview.message),
            h('ul',null,preview.selected.map(path=>h('li',{key:path},path))),
            h('pre',{style:pre},preview.diff+preview.newFileDiffs.map(x=>x[1]).join('\n')),
            button('确认提交、推送并创建 PR',publish)))),
      result?.url && /^https:\/\/github\.com\//i.test(result.url) && h('a',{href:result.url,target:'_blank',rel:'noopener noreferrer'},'打开已验证的 PR'))
  }
}
