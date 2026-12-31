import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { openQueue, terminal } from './managed-queue.mjs'
import { prepareEnvironment, runStep } from './managed-environment.mjs'
import { checkThread, findTaskTurn, verifyOpenedThread } from './thread-history.mjs'

export function openServer(cwd, receive, disconnected, binary = process.env.DSH_CODEX_BIN || 'codex') {
  const env = { ...process.env }
  delete env.CREDENTIALS_DIRECTORY
  const child = spawn(binary, ['app-server'], { cwd, env, windowsHide: true, stdio: ['pipe','pipe','ignore'] })
  const pending = new Map()
  let next = 0, closed = false
  function close() {
    if (closed) return
    closed = true
    for (const { reject } of pending.values()) reject(new Error('Codex connection closed'))
    pending.clear()
    child.stdin.end()
    if (child.exitCode === null) child.kill()
    disconnected()
  }
  function send(message) {
    if (closed) throw new Error('Codex disconnected')
    child.stdin.write(JSON.stringify(message) + '\n')
  }
  child.once('error',close)
  child.once('close',close)
  child.stdin.on('error',close)
  createInterface({ input: child.stdout }).on('line', line => {
    if (closed) return
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.method) return receive(message)
    const handler = pending.get(message.id)
    if (!handler) return
    pending.delete(message.id)
    if (message.error) handler.reject(new Error('Codex request rejected'))
    else handler.resolve(message.result)
  })
  async function request(method, params) {
    const id = ++next
    let timer
    try {
      return await new Promise((resolve,reject) => {
        timer = setTimeout(() => reject(new Error('Codex request timed out')),30000)
        pending.set(id,{ resolve,reject })
        send({ id,method,params })
      })
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }
  return { close, send, request }
}

function verifyWorktree(job) {
  const cwd = resolve(job.cwd)
  const name = basename(cwd)
  if (!/^dsh-task-[a-f0-9-]{36}$/.test(name) || dirname(cwd) !== dirname(resolve(job.project))) {
    throw new Error('Expected an isolated task checkout')
  }
  const git = (dir,...args) => execFileSync('git',['-C',dir,...args],{
    encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore','pipe','ignore'],
  }).trim()
  const common = dir => resolve(dir,git(dir,'rev-parse','--git-common-dir'))
  if (common(cwd) !== common(job.project) || resolve(git(cwd,'rev-parse','--show-toplevel')) !== cwd ||
      git(cwd,'symbolic-ref','HEAD') !== 'refs/heads/dsh/task-' + name.slice(9)) throw new Error('Worktree changed')
  if (job.base) git(cwd,'merge-base','--is-ancestor',job.base,'HEAD')
}

export function startWorker(dir, { limit = 2, connect = openServer, verify = verifyWorktree, interval = 500,
  approvalMs = Number(process.env.DSH_REMOTE_CODEX_APPROVAL_MS || 900000) } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid worker limit')
  if (!Number.isSafeInteger(approvalMs) || approvalMs<1 || approvalMs>86400000) throw new Error('Invalid approval lifetime')
  const q = openQueue(dir)
  // The OS releases this separate database lock on crash. Clients can still update the queue.
  const lock = new DatabaseSync(join(dir,'worker.lock.sqlite'))
  try { lock.exec('BEGIN EXCLUSIVE') } catch {
    lock.close()
    q.db.close()
    throw new Error('Worker already running')
  }
  const sessions = new Map()
  let stopped = false
  q.atomic(() => {
    for (const job of q.db.prepare("SELECT id,phase,cancel FROM jobs WHERE phase NOT IN ('queued','completed','interrupted','failed','cancelled')").all()) {
      if (job.phase === 'setup' || job.phase === 'testing') {
        // Commands can have side effects. Do not repeat them after a worker crash.
        q.event(job.id,'environment/result',{ stage:job.phase==='setup'?'setup':'test',status:'interrupted' })
        q.change(job.id,job.phase==='testing' ? 'completed' : 'failed')
      } else if (job.phase === 'preparing') q.change(job.id,job.cancel ? 'cancelled' : 'queued')
      else if (job.phase !== 'unknown') q.change(job.id,'unknown')
    }
  })
  async function run(job, recovering) {
    const { id, cwd } = job
    let connection, finished = false, interrupting = false
    const controller = new AbortController()
    const pinned = q.profile(id)
    let environment, testing = false
    const approvals = new Map()
    const seenRequests = new Set()
    const buffered = []
    let ready = false
    const recorded = new Set()
    function recordItem(kind, item) {
      if (typeof item?.id !== 'string' || !item.id || typeof item.type !== 'string') return
      const key = JSON.stringify([kind,item.id,item.status])
      if (recorded.has(key)) return
      recorded.add(key)
      q.event(id,kind,{ id:item.id,type:item.type,status:item.status })
    }
    function finish(phase, turn) {
      if (finished || testing) return
      if (phase === 'completed' && environment?.profile.test) {
        testing = true
        q.atomic(() => {
          for (const item of turn?.items || []) recordItem('item/completed',item)
          q.change(id,'testing',job.thread,job.turn)
          q.db.prepare('DELETE FROM approvals WHERE job=?').run(id)
        })
        connection?.close()
        sessions.get(id).poll = pollStep
        void check('test').then(result => {
          if (stopped || finished) return
          q.atomic(() => {
            q.event(id,'environment/result',{ stage:'test',...result })
            // A failed check doesn't turn a successful Codex reply into a failed turn.
            q.change(id,'completed',job.thread,job.turn)
          })
          finished = true
          sessions.delete(id)
        })
        return
      }
      if (!stopped) q.atomic(() => {
        for (const item of turn?.items || []) recordItem('item/completed',item)
        q.change(id,phase,job.thread,job.turn)
      })
      finished = true
      sessions.delete(id)
      connection?.close()
    }
    function lost() {
      if (finished || stopped || testing) return
      if (recovering && !job.turn) return unresolved('unavailable')
      const current = q.get(id)
      // A failed passive recheck should not add another identical event every
      // 15 seconds. Still persist a newly established turn ID on first sight.
      if (recovering && current.phase === 'unknown' && current.turn === job.turn) return detach()
      finish(['preparing','setup'].includes(current.phase) ? 'failed' : 'unknown')
    }
    function unresolved(issue) {
      // Polling an ambiguous submission must not append duplicate status events.
      q.db.prepare('UPDATE submission_markers SET issue=? WHERE job=? AND issue<>?').run(issue,id,issue)
      detach()
    }
    function detach() {
      finished = true
      sessions.delete(id)
      connection?.close()
    }
    function pollStep() {
      if (!stopped && q.get(id).cancel) controller.abort()
    }
    async function check(stage) {
      try {
        pollStep()
        verify(job)
        const current = prepareEnvironment(dir,job,pinned.digest)
        if (current.summary.key !== environment.summary.key) return { status:'inputsChanged' }
        return await runStep(current,job,stage,controller.signal)
      } catch {
        return { status:'failed' }
      }
    }
    function receive(message) {
      if (finished || stopped || testing) return
      const { method,params:p, id:rpc } = message
      if (!ready && job.thread && p?.threadId === job.thread) {
        if (buffered.length >= 10000) return lost()
        buffered.push(message)
        return
      }
      if (method === 'serverRequest/resolved' && p?.threadId === job.thread) {
        for (const [token,requestId] of approvals) {
          if (requestId !== p.requestId) continue
          approvals.delete(token)
          q.atomic(() => {
            q.db.prepare('DELETE FROM approvals WHERE token=?').run(token)
            if (!approvals.size) q.change(id,'running')
          })
        }
        return
      }
      if (!job.turn || p?.threadId !== job.thread || (p.turnId || p.turn?.id) !== job.turn) {
        if (rpc != null) connection.send({ id:rpc,error:{ code:-32602,message:'Task mismatch' } })
        return
      }
      if (method === 'turn/completed' && p.turn?.id === job.turn) {
        finish(terminal.has(p.turn.status) ? p.turn.status : 'unknown',p.turn)
      } else if (rpc != null) {
        if (!['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) {
          connection.send({ id:rpc,error:{ code:-32601,message:'Unsupported managed request' } })
          return
        }
        const token = randomUUID()
        if (seenRequests.has(rpc)) return
        seenRequests.add(rpc)
        const choices = (Array.isArray(p.availableDecisions) && p.availableDecisions.length
          ? p.availableDecisions : ['accept','decline','cancel']).filter(x => ['accept','decline','cancel'].includes(x))
        if (!choices.length) {
          connection.send({ id:rpc,error:{ code:-32602,message:'Unsupported approval choices' } })
          return
        }
        const detail = { method, choices, command: String(p.command || ''), reason: String(p.reason || ''), cwd:p.cwd || cwd,
          requestId:String(rpc),expiresAt:Date.now()+approvalMs }
        approvals.set(token,rpc)
        q.atomic(() => {
          q.db.prepare('INSERT INTO approvals(token,job,detail) VALUES(?,?,?)').run(token,id,JSON.stringify(detail))
          q.change(id,'waiting')
        })
      } else if (['item/started','item/completed'].includes(method)) {
        recordItem(method,p.item)
      } else if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.last) {
        const { inputTokens,outputTokens,cachedInputTokens } = p.tokenUsage.last
        if ([inputTokens,outputTokens].every(Number.isSafeInteger)) {
          q.event(id,'usage',{ inputTokens,outputTokens,cachedInputTokens:Number.isSafeInteger(cachedInputTokens) ? cachedInputTokens : 0 })
        }
      }
    }
    function poll() {
      if (finished || testing || !job.turn || !connection) return
      if (q.get(id).cancel) {
        if (!interrupting) {
          interrupting = true
          void connection.request('turn/interrupt',{ threadId:job.thread,turnId:job.turn }).catch(lost)
        }
        return
      }
      for (const [token,rpc] of approvals) {
        const row = q.db.prepare('SELECT answer,detail FROM approvals WHERE token=?').get(token)
        if (!row) continue
        const detail = JSON.parse(row.detail)
        const expired = !(detail.expiresAt>Date.now())
        if (!row.answer && !expired) continue
        const decision = expired ? ['decline','cancel'].find(choice=>detail.choices.includes(choice)) : row.answer
        approvals.delete(token)
        q.atomic(() => {
          q.db.prepare('DELETE FROM approvals WHERE token=?').run(token)
          if (expired) q.event(id,'approvalExpired',{ requestId:detail.requestId,decision:decision || 'rejected' })
          if (!approvals.size) q.change(id,'running')
        })
        connection.send(decision ? { id:rpc,result:{ decision } }
          : { id:rpc,error:{ code:-32603,message:'Approval expired' } })
      }
    }
    sessions.set(id,{ poll:pollStep, close() { finished = true; controller.abort(); connection?.close() } })
    try {
      verify(job)
      if (pinned) {
        job.sandbox = pinned.sandbox
        try {
          environment = prepareEnvironment(dir,job,pinned.digest)
          if (environment.summary.key !== pinned.cacheKey) throw new Error('Dependency inputs changed')
        } catch {
          environment = null
          q.event(id,'environment/error',{ reason:'profileMismatch' })
          if (!recovering) return finish('failed')
        }
        if (environment && !recovering) {
          q.event(id,'environment/ready',environment.summary)
          if (environment.profile.setup) {
            q.atomic(()=>q.change(id,'setup'))
            const result = await check('setup')
            if (finished || stopped) return
            q.event(id,'environment/result',{ stage:'setup',...result })
            if (q.get(id).cancel) return finish('cancelled')
            if (result.status !== 'passed') return finish('failed')
            verify(job)
          }
        }
      }
      if (!recovering && q.get(id).cancel) return finish('cancelled')
      connection = connect(cwd,receive,lost)
      await connection.request('initialize',{ clientInfo:{ name:'dsh-managed-worker',version:'1.0.0' },capabilities:{ experimentalApi:true } })
      if (finished) return
      connection.send({ method:'initialized' })
      if (job.thread) {
        // Check the original directory before resume can apply a new cwd.
        const { thread } = await connection.request('thread/read',{threadId:job.thread,includeTurns:true})
        if (finished) return
        try { checkThread(thread, job.thread, cwd) }
        catch { return recovering && !job.turn ? unresolved('mismatch') : lost() }
        if (recovering) {
          const identity = job.turn ? { turnId: job.turn } :
            q.db.prepare('SELECT marker FROM submission_markers WHERE job=?').get(id)
          const { turn, issue } = await findTaskTurn(connection.request, thread, identity)
          if (finished) return
          if (!turn) return job.turn ? lost() : unresolved(issue)
          const missingReceipt = !job.turn
          job.turn = turn.id
          if (terminal.has(turn.status)) return finish(turn.status, turn)
          if (missingReceipt) q.atomic(() => q.change(id,'unknown',job.thread,job.turn))
          if (turn.status !== 'inProgress') return lost()
        } else if (thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') {
          return finish('failed')
        }
      }
      if (!recovering && q.get(id).cancel) return finish('cancelled')
      const config = recovering ? { cwd } : { cwd, model:job.model || undefined,
        sandbox:job.sandbox || 'workspace-write', approvalPolicy:job.approval || 'on-request' }
      const { thread: opened } = job.thread
        ? await connection.request('thread/resume',{ ...config,threadId:job.thread })
        : await connection.request('thread/start',config)
      if (finished) return
      const thread = await verifyOpenedThread(connection.request, opened, job.thread || opened?.id, cwd)
      if (finished) return
      job.thread = thread.id
      if (recovering) {
        const result = await connection.request('thread/read',{ threadId:job.thread,includeTurns:true })
        if (finished) return
        checkThread(result.thread, job.thread, cwd)
        const { turn } = await findTaskTurn(connection.request, result.thread, { turnId: job.turn })
        if (finished) return
        if (!turn) return lost()
        if (terminal.has(turn.status)) return finish(turn.status,turn)
        if (turn.status !== 'inProgress') return lost()
      } else {
        if (thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') return finish('failed')
        const clientUserMessageId = randomUUID()
        const submit = q.atomic(() => {
          if (q.get(id).cancel) return false
          q.db.prepare('INSERT INTO submission_markers(job,marker) VALUES(?,?)').run(id,clientUserMessageId)
          q.change(id,'submitting',job.thread)
          return true
        })
        if (!submit) return finish('cancelled')
        const { turn } = await connection.request('turn/start',{ threadId:job.thread,clientUserMessageId,
          input:[{ type:'text',text:job.prompt }],effort:job.effort || undefined })
        if (finished) return
        if (!turn?.id) return lost()
        job.turn = turn.id
        if (terminal.has(turn.status)) return finish(turn.status,turn)
      }
      q.atomic(() => q.change(id,'running',job.thread,job.turn))
      ready = true
      sessions.get(id).poll = poll
      for (const message of buffered) receive(message)
      buffered.length = 0
      poll()
    } catch { lost() }
  }
  let retryAt = 0
  function tick() {
    for (const session of sessions.values()) session.poll()
    if (Date.now() >= retryAt) {
      retryAt = Date.now() + 15000
      for (const job of q.db.prepare(`SELECT id FROM jobs WHERE phase='unknown' AND thread IS NOT NULL
        AND (turn IS NOT NULL OR EXISTS (SELECT 1 FROM submission_markers WHERE job=jobs.id))`).all()) {
        if (!sessions.has(job.id)) void run(q.get(job.id),true)
      }
    }
    for (let i=0;i<limit;i++) {
      const job = q.claim(limit)
      if (!job) break
      void run(job,false)
    }
  }
  const timer = setInterval(tick,interval)
  tick()
  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    for (const session of sessions.values()) session.close()
    lock.close()
    q.db.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const stop = startWorker(join(homedir(),'.dsh-remote-codex'),{ limit:Number(process.env.DSH_REMOTE_CODEX_TASK_LIMIT || 2) })
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
}
