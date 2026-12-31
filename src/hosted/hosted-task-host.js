// Composition root for the remote service. An authenticated endpoint may expose
// only api.*; start/tick/close are host-side lifecycle operations. This module
// never listens publicly or accepts caller-selected workspace paths/credentials.
import { join } from 'node:path'
import { openHostedTaskStore } from './hosted-task-store.js'
import { openHostedRequestStore, enqueueHostedRequest } from './hosted-request-store.js'
import { hostedChanges,previewHostedDelivery,deliverHostedTask,runLocalTaskGit } from './hosted-delivery.js'
import { createHostedItemRecorder } from './hosted-item-events.js'
import { createHostedApprovalRouter } from './hosted-approval-router.js'
import { createHostedAppServerTransport } from './hosted-app-server.js'
import { createHostedTaskService } from './hosted-task-service.js'

const valid = value => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)

export function openHostedTaskHost({
  root, key, serverId, authorize, resolveWorkspace, describeApproval, prepareEnvironment, deliveryForTask, describeProject,
  connect, port, verifyPreparedEnvironment, concurrency = 2, intervalMs = 1000, onError,
}) {
  if (!valid(root) || !valid(serverId) || typeof authorize !== 'function' || typeof resolveWorkspace !== 'function') {
    throw new Error('Trusted project resolver and authorization policy are required')
  }
  const store = openHostedTaskStore(join(root, 'tasks.sqlite'), {eventKey:key})
  let requests
  try { requests = openHostedRequestStore(join(root, 'requests.sqlite'), key) }
  catch (error) { store.close(); throw error }
  const approval = createHostedApprovalRouter({ store, serverId, describeApproval })
  const items=createHostedItemRecorder({store,serverId})
  const transport = createHostedAppServerTransport({
    connect, port, prepareEnvironment, verifyPreparedEnvironment,
    loadRequest: (requestId, task) => requests.load(requestId, task),
    onServerRequest: message => approval.request(message),
    onNotification: message => {approval.notify(message);items.notify(message)},
    onTurnSnapshot: (task,turn)=>items.snapshot(task,turn),
    onDisconnect: () => {approval.disconnect();items.disconnect()},
  })
  let service
  try { service = createHostedTaskService({ store, transport, serverId, concurrency, intervalMs, onError }) }
  catch (error) { requests.close(); store.close(); throw error }
  let closed = false
  const assertOpen = () => { if (closed) throw new Error('Hosted service closed') }
  async function permitted(context, projectId, action, taskId = null) {
    assertOpen()
    if (!valid(projectId) || (taskId !== null && !valid(taskId))) throw new Error('Task unavailable')
    const actor = await authorize(context, { serverId, projectId, action, taskId })
    if (!valid(actor)) throw new Error('Task access denied')
    return actor
  }
  async function taskFor(context, projectId, id, action) {
    const actor = await permitted(context, projectId, action, id)
    const task = store.getTask(id)
    if (!task || task.serverId !== serverId || task.projectId !== projectId) throw new Error('Task unavailable')
    return { task, actor }
  }

  return {
    start() { assertOpen(); service.start() },
    tick() { assertOpen(); return service.tick() },
    async close() {
      if (closed) return
      closed = true
      try { await service.stop() }
      finally {
        try { await transport.close() }
        finally { approval.disconnect(); requests.close(); store.close() }
      }
    },
    api: {
      async settings(context,projectId) {
        const actor=await permitted(context,projectId,'read')
        const capabilities={}
        for(const action of ['enqueue','cancel','readApproval','decideApproval','deliverPreview','deliver']){
          try{capabilities[action]=await authorize(context,{serverId,projectId,action,taskId:null})===actor}
          catch{capabilities[action]=false}
        }
        const info=typeof describeProject==='function'?await describeProject(projectId):null
        // Return only an explicit safe summary, never credential names/values,
        // source/task paths, setup commands, or arbitrary config fields.
        const runtime=info?.environment?.runtime
        const environment=runtime&&valid(runtime.name)&&valid(runtime.version)
          ?{runtime:{name:runtime.name,version:runtime.version},version:valid(info.environment.version)?info.environment.version:null,
            network:['deny','setupOnly'].includes(info.environment.network)?info.environment.network:null}:null
        const destination=info?.delivery
        const delivery=capabilities.deliverPreview&&capabilities.deliver&&valid(destination?.repository)&&valid(destination?.baseBranch)
          ?{repository:destination.repository,baseBranch:destination.baseBranch}:null
        return {projectId,capabilities,environment,delivery,concurrency}
      },
      async enqueue(context, projectId, requestId, payload) {
        await permitted(context, projectId, 'enqueue')
        if (!valid(requestId)) throw new Error('Invalid request id')
        const prior = store.getTaskByRequest(requestId)
        if (prior) {
          if (prior.serverId !== serverId || prior.projectId !== projectId) throw new Error('Task unavailable')
          // User retries the exact request, not a new workspace provisioning.
          requests.put(requestId, prior, payload)
          return prior
        }
        // Trusted resolver selects isolated workspace and metadata. Request
        // payload cannot supply cwd, network permissions, or repository paths.
        const workspace = await resolveWorkspace({ serverId, projectId, requestId })
        if (!workspace || typeof workspace !== 'object') throw new Error('Task workspace unavailable')
        const task = { serverId, projectId, workspace: workspace.cwd, branch: workspace.branch,
          baseSha: workspace.baseSha, environmentVersion: workspace.environmentVersion, threadId: workspace.threadId }
        return enqueueHostedRequest(store, requests, requestId, task, payload)
      },
      async continueTask(context, projectId, id, requestId, payload) {
        const { task } = await taskFor(context, projectId, id, 'enqueue')
        if (!valid(requestId)) throw new Error('Invalid request id')
        const prior = store.getTaskByRequest(requestId)
        if (prior && prior.id !== task.id) throw new Error('Task unavailable')
        if (!prior && (!['completed','failed','cancelled'].includes(task.status) || !task.threadId)) {
          throw new Error('Invalid follow-up state')
        }
        requests.put(requestId, task, payload)
        return store.appendRound(id, requestId)
      },
      async rounds(context, projectId, id) {
        await taskFor(context, projectId, id, 'read')
        return store.listRounds(id)
      },
      async list(context, projectId) {
        await permitted(context, projectId, 'read')
        return store.listTasks(serverId, projectId)
      },
      async read(context, projectId, id) {
        return (await taskFor(context, projectId, id, 'read')).task
      },
      async events(context, projectId, id, cursor, limit) {
        await taskFor(context, projectId, id, 'read')
        return store.eventsAfter(id, cursor, limit)
      },
      async cancel(context, projectId, id) {
        await taskFor(context, projectId, id, 'cancel')
        return service.cancel(id)
      },
      async changes(context,projectId,id,path){
        const {task,actor}=await taskFor(context,projectId,id,'deliverPreview')
        if(!['completed','failed','cancelled'].includes(task.status))throw new Error('Review unavailable')
        const result=await hostedChanges({task,path})
        const current=await taskFor(context,projectId,id,'deliverPreview')
        if(current.actor!==actor || current.task.requestId!==task.requestId || current.task.status!==task.status) {
          throw new Error('Task changed during review')
        }
        return result
      },
      async previewDelivery(context,projectId,id,paths,message){
        const {task,actor}=await taskFor(context,projectId,id,'deliverPreview')
        if(!['completed','failed','cancelled'].includes(task.status)||typeof deliveryForTask!=='function')throw new Error('Delivery unavailable')
        if(store.hasDeliveryLock(id))throw new Error('Task delivery already locked')
        const binding=await deliveryForTask(task)
        if(!binding?.destination||typeof message!=='string'||!message.trim())throw new Error('Invalid delivery request')
        const preview=await previewHostedDelivery({task,paths,run:binding.run})
        if(preview.diff.length+preview.newFileDiffs.reduce((n,[,diff])=>n+diff.length,0)>200000)throw new Error('Invalid delivery preview size; select fewer files')
        const destination={repository:binding.destination.repository,baseBranch:binding.destination.baseBranch}
        const previewToken=store.createDeliveryPreview(id,preview.fingerprint,actor,preview.selected,destination,message,task)
        return {...preview,destination,message,previewToken}
      },
      async confirmDelivery(context,projectId,id,approval){
        const {task,actor}=await taskFor(context,projectId,id,'deliver')
        if(!['completed','failed','cancelled'].includes(task.status)||typeof deliveryForTask!=='function'||
           !approval||approval.confirmed!==true)throw new Error('Explicit delivery confirmation required')
        const binding=await deliveryForTask(task)
        if(!binding?.destination||approval.destination?.repository!==binding.destination.repository||
          approval.destination?.baseBranch!==binding.destination.baseBranch)throw new Error('Delivery destination changed')
        const destination={repository:binding.destination.repository,baseBranch:binding.destination.baseBranch}
        const started=store.consumeDeliveryPreview(id,approval.previewToken,approval.fingerprint,actor,approval.selected,destination,approval.message,task)
        const fingerprint=approval.fingerprint
        let sequence=started.sequence
        let receipt
        try{
          receipt=await deliverHostedTask({task,preview:approval,message:approval.message,destination:binding.destination,
            publisher:binding.publisher,run:binding.run,
            onProgress:async(phase,head)=>{sequence=store.recordDelivery(id,fingerprint,sequence,phase,head)},
            authorize:async exact=>exact.fingerprint===approval.fingerprint&&await authorize(context,{serverId,projectId,action:'deliver',taskId:id})===actor})
          store.endDelivery(id,fingerprint,sequence,receipt)
          return receipt
        }catch(error){
          // Keep the lock when a write may already have happened. Only a
          // failure before the first external phase can safely release it.
          if(store.deliveryState(id)?.phase==='started'){
            try{store.endDelivery(id,fingerprint,sequence)}catch{}
          }
          throw error
        }
      },
      async checkDelivery(context,projectId,id){
        const {task}=await taskFor(context,projectId,id,'read')
        const state=store.deliveryState(id)
        if(!state||state.phase==='legacy')return {status:'unconfirmed',phase:state?.phase||'none'}
        if(state.phase==='delivered')return {status:'delivered',receipt:state.receipt}
        const head=state.head
        if(!['committing','committed','pushing','pushed','creatingPR'].includes(state.phase)||!head){
          return {status:'unconfirmed',phase:state.phase}
        }
        const currentHead=(await runLocalTaskGit(task.workspace,['rev-parse','HEAD'])).stdout?.trim()
        if(['committing','committed'].includes(state.phase)&&currentHead!==head)return {status:'unconfirmed',phase:state.phase}
        if(typeof deliveryForTask!=='function')throw new Error('Delivery unavailable')
        const binding=await deliveryForTask(task)
        if(!binding||state.destination?.repository!==binding.destination?.repository||
           state.destination?.baseBranch!==binding.destination?.baseBranch)throw new Error('Delivery destination changed')
        const target={repository:binding.destination.repository,baseBranch:binding.destination.baseBranch,
          branch:task.branch,head,message:''}
        if(['pushing','pushed','creatingPR'].includes(state.phase)){
          const remote=await binding.publisher.lookupBranch(target)
          if(remote!==head)return {status:'unconfirmed',phase:state.phase}
        }
        if(state.phase==='creatingPR'){
          const pr=await binding.publisher.findPullRequest(target)
          if(!pr)return {status:'unconfirmed',phase:state.phase}
          if(pr.branch!==target.branch||pr.baseBranch!==target.baseBranch||pr.head!==head||
             typeof pr.url!=='string'||!pr.url.startsWith('https://'))throw new Error('Pull request identity mismatch')
          const receipt={head,branch:target.branch,url:pr.url}
          store.endDelivery(id,state.fingerprint,state.sequence,receipt)
          return {status:'delivered',receipt}
        }
        return {status:'unconfirmed',phase:state.phase}
      },
      async approvals(context, projectId, id) {
        await taskFor(context, projectId, id, 'readApproval')
        return approval.list(id)
      },
      async decideApproval(context, projectId, id, requestId, decision) {
        const { actor } = await taskFor(context, projectId, id, 'decideApproval')
        return approval.decide(id, requestId, decision, actor)
      },
    },
  }
}
