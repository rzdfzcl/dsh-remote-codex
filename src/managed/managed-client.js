import { runSshCollect } from '../remote/remote-ssh.js'
import { sharedThreadStore } from '../codex/codex-threads.js'
import { acknowledgeDelivery, checkpointSubmission, checkpointEvents, taskStatus } from '../tasks/task-workspaces.js'

export function managedAvailable(project) {
  return (process.env.DSH_REMOTE_CODEX_MANAGED_SERVERS || '').split(',').map(s => s.trim()).includes(project.serverId)
}

export async function remoteQueue(target, command, signal) {
  const script = target.isWindows
    ? 'node "%USERPROFILE%\\.dsh-remote-codex\\managed-queue.mjs"'
    : 'node "$HOME/.dsh-remote-codex/managed-queue.mjs"'
  const input = JSON.stringify({ ...command, project:target.remotePath })
  const result = await runSshCollect(target,script,{ input, signal,timeoutMs:20000 })
  if (result.exitCode !== 0) throw new Error('Remote task queue unavailable. Check the worker installation and task status.')
  return JSON.parse(result.stdout)
}

// Project controls target a queue receipt, never the current DSH session's
// thread, local task mapping or replay cursor.
export async function projectOperation(target,query,action,run=remoteQueue) {
  const id=query.get('job')
  const taskId=query.get('task')
  const uuid=value=>typeof value==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
  if (!uuid(id) || !uuid(taskId)) throw new Error('Invalid task binding.')
  if (action===undefined) {
    const before=Number(query.get('before') || 0)
    if (!Number.isSafeInteger(before) || before<0) throw new Error('Invalid activity cursor.')
    const data=await run(target,{op:'activity',id,taskId,before})
    if (data.job.id!==id || data.job.taskId!==taskId || data.job.project!==target.remotePath) {
      throw new Error('Task binding changed.')
    }
    return data
  }
  const {op,token,decision,confirmed}=action || {}
  if (confirmed!==true || !['cancel','answer'].includes(op) ||
      Object.keys(action).some(k=>!['op','confirmed','token','decision'].includes(k))) {
    throw new Error('Expected a confirmed project action.')
  }
  if (op==='answer' && (!uuid(token) || !['accept','decline','cancel'].includes(decision))) {
    throw new Error('Invalid approval response.')
  }
  const job=await run(target,op==='answer'?{op,id,taskId,token,decision}:{op,id,taskId})
  if (job.id!==id || job.taskId!==taskId || job.project!==target.remotePath) throw new Error('Task binding changed.')
  return {ok:true}
}

export async function managedStatus(id,target,task,action = {},run = remoteQueue) {
  if (!task?.managed || !task.nonce) throw new Error('No managed submission')
  const { nonce } = task
  const after = action.after ?? task.progress?.seq ?? 0
  const data = await run(target,{ op:'read',nonce,after })
  const job = data.job
  if (job.project !== task.root || job.cwd !== task.cwd || taskStatus(id,target)?.nonce !== nonce ||
      (job.base && (job.base !== task.base || job.branch !== task.branch))) {
    throw new Error('Task binding changed')
  }
  if (job.thread) {
    const threads = sharedThreadStore()
    const old = threads.get(id)
    if (old && old !== job.thread) throw new Error('Remote thread mismatch')
    threads.set(id,job.thread)
  }
  if (action.after === undefined) {
    const result = checkpointEvents(id,target,nonce,after,data)
    if (result.stale) {
      if (action.retried) throw new Error('Task cursor advanced. Refresh again.')
      return managedStatus(id,target,taskStatus(id,target),{ ...action,retried:true },run)
    }
    data.progress = result.progress
    data.receipts = result.receipts
    data.more ??= data.events.length === 100
    const pending = task.pendingDeliveries?.[0]
    if (pending && !action.op) {
      try {
        const receipt = await run(target,{ op:'delivery',...pending,cwd:task.cwd,base:task.base,branch:task.branch })
        acknowledgeDelivery(id,target,receipt)
      } catch {
        // Retry metadata only on the next poll. Never replay Git or GH actions.
      }
      data.deliveryPending = Boolean(taskStatus(id,target).pendingDeliveries?.length)
    }
  }
  if (action.op === 'cancel' || action.op === 'answer') {
    if (job.id !== action.id) throw new Error('Task changed. Refresh first.')
    await run(target,{ op:action.op,id:job.id,token:action.token,decision:action.decision })
    return managedStatus(id,target,taskStatus(id,target),{},run)
  }
  return data
}

export async function submitManaged(id,target,options,run = remoteQueue) {
  const task = taskStatus(id,target)
  if (!task?.managed) throw new Error('No managed task')
  if (!['read-only','workspace-write'].includes(options.permissions.sandbox) ||
      !['never','on-request','on-failure','untrusted'].includes(options.permissions.approval)) {
    throw new Error('Unsupported managed permissions. Choose read-only or workspace-write with a supported approval policy.')
  }
  let thread = options.threadId
  if (task.nonce) {
    const { job } = await managedStatus(id,target,task,{},run)
    if (!['completed','failed','interrupted','cancelled'].includes(job.phase)) {
      throw new Error('Verify the previous managed task before submitting another request.')
    }
    thread = job.thread || thread
  } else {
    await run(target,{ op:'list' },options.signal)
  }
  options.signal?.throwIfAborted()
  const nonce = checkpointSubmission(id,target)
  try {
    return await run(target,{ op:'submit',nonce,cwd:task.cwd,thread,base:task.base,branch:task.branch,
      prompt:options.prompt,model:options.model,effort:options.effort,
      sandbox:options.permissions.sandbox,approval:options.permissions.approval })
  } catch {
    throw new Error('Submission status unknown. Check the remote queue before retrying.')
  }
}
