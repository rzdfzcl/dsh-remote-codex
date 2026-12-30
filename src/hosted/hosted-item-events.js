// Persist canonical, user-visible item snapshots. Raw deltas, reasoning text,
// tool arguments, arbitrary tool outputs, credentials and full environment
// variables are never persisted by this hosted event adapter.
const allowed = new Set(['agentMessage','commandExecution','fileChange','reasoning','plan','mcpToolCall',
  'dynamicToolCall','webSearch','imageView','imageGeneration','collabAgentToolCall','contextCompaction'])
const statuses = new Set(['started','completed','failed','interrupted','inProgress'])
function redact(text) {
  // Best effort for user-visible agent text, never a license to persist raw
  // tool output. Redact before truncating so a truncated credential cannot
  // evade recognition. Bound work and fail closed on oversized messages.
  if(text.length>1000000)return '[message omitted: too large]'
  return text
    .replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,'[redacted private key]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=\-]{8,}/gi,match=>match.split(/\s/)[0]+' [redacted]')
    .replace(/\b(?:sk-(?:proj-|svcacct-)?|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}/gi,'[redacted]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,'[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,'[redacted]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,'$1[redacted]@')
    .replace(/\b(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token)(["']?)\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;\n}]+)/gi,'$1$2=[redacted]')
    .slice(0,100000)
}
export function hostedItemSnapshot(item, stage) {
  if (typeof item?.id !== 'string' || !item.id || !allowed.has(item.type)) return null
  const status = statuses.has(item.status) ? item.status : statuses.has(stage) ? stage : null
  return { itemId:item.id,type:item.type,status,
    text:item.type==='agentMessage' && typeof item.text==='string' ? redact(item.text) : null }
}

export function createHostedItemRecorder({ store,serverId }) {
  // An item can be announced before turn/start acknowledgement. Buffer only
  // small canonical snapshots for a pending known thread; never guess the turn
  // identity. thread/read supplies canonical items after a service restart.
  const buffered = new Map()
  function record(task,threadId,turnId,item,stage) {
    const snapshot=hostedItemSnapshot(item,stage)
    if (!snapshot) return
    store.recordItemSnapshot(task.id,threadId,turnId,snapshot)
  }
  function matching(threadId,turnId) {
    const matches=store.listTasks(serverId).filter(task=>task.threadId===threadId&&task.turnId===turnId)
    return matches.length===1?matches[0]:null
  }
  return {
    notify(message) {
      if (!['item/started','item/completed'].includes(message?.method)) return
      const p=message.params
      if (typeof p?.threadId!=='string'||typeof p.turnId!=='string') return
      const snapshot=hostedItemSnapshot(p.item,message.method.endsWith('completed')?'completed':'started')
      if (!snapshot) return
      const task=matching(p.threadId,p.turnId)
      if(task) { store.recordItemSnapshot(task.id,p.threadId,p.turnId,snapshot);return }
      if(!store.listTasks(serverId).some(t=>t.threadId===p.threadId&&t.status==='submitting'&&!t.turnId)) return
      const key=JSON.stringify([p.threadId,p.turnId])
      const queue=buffered.get(key)||[]
      if(queue.length<100&&buffered.size<32) {queue.push(snapshot);buffered.set(key,queue)}
    },
    snapshot(task,turn) {
      if(!turn||turn.id!==task.turnId) return
      const key=JSON.stringify([task.threadId,task.turnId])
      for(const snapshot of buffered.get(key)||[]) store.recordItemSnapshot(task.id,task.threadId,task.turnId,snapshot)
      buffered.delete(key)
      // Authoritative snapshots reconcile after restart and disconnect. Avoid
      // generating an inferred item from incomplete tool/output deltas.
      for(const item of turn.items||[]) record(task,task.threadId,task.turnId,item,turn.status==='inProgress'?'started':'completed')
    },
    disconnect() {buffered.clear()},
  }
}
