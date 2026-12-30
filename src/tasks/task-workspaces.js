import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, win32, posix } from 'node:path'
import { runRemoteGit } from '../projects/git-sync.js'
import { runSshCollect } from '../remote/remote-ssh.js'

const running = new Map()
const completed = new Set()
const queues = new Map()
const configured = Number(process.env.DSH_REMOTE_CODEX_TASK_LIMIT)
const defaultLimit = Number.isInteger(configured) && configured > 0 ? configured : 2

function file(id) {
  const key = createHash('sha256').update(id).digest('hex')
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'remote-codex', 'tasks', key + '.json')
}

function read(id) {
  try {
    const task = JSON.parse(readFileSync(file(id), 'utf8'))
    if (!task || !/^[a-f0-9-]{36}$/.test(task.id)) throw new Error('Invalid task metadata.')
    return task
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function save(id, task) {
  const path = file(id)
  mkdirSync(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(task), { mode: 0o600, flush:true })
  renameSync(temp, path)
}

function verify(task, target) {
  if (task.serverId !== target.serverId || task.root !== target.remotePath) {
    throw new Error('Task server or project changed. Restore the original workspace before continuing.')
  }
}

export function chooseIsolation(id, target, enabled, managed = false) {
  if (!id || running.has(id)) throw new Error('Session busy.')
  const task = read(id)
  if (task) verify(task, target)
  if (task?.base) throw new Error('This session already owns a task branch.')
  if (!enabled && task) unlinkSync(file(id))
  if (enabled && !task) save(id, { id: randomUUID(), serverId: target.serverId, root: target.remotePath, managed })
  return taskStatus(id)
}

export function checkpointSubmission(id, target) {
  const task = read(id)
  if (!task?.managed || !task.ready || !running.has(id)) throw new Error('Managed task unavailable')
  verify(task, target)
  task.nonce = randomUUID()
  delete task.progress
  save(id, task)
  return task.nonce
}

// Update the projection and its cursor in one rename. Re-read after SSH so a
// late poll cannot replace a newer receipt or move a shared cursor backwards.
export function checkpointEvents(id, target, nonce, after, page) {
  const task = read(id)
  if (!task?.managed || task.nonce !== nonce) throw new Error('Task binding changed')
  verify(task,target)
  const { job, events } = page
  if (!job.id || job.project !== task.root || job.cwd !== task.cwd ||
      (task.progress && task.progress.job !== job.id)) throw new Error('Task binding changed')
  const progress = task.progress || { job:job.id, seq:0, items:[] }
  if (after !== progress.seq) return { progress, stale:true }
  const before = JSON.stringify(progress)
  for (const { seq,kind,at,data } of events) {
    if (!Number.isSafeInteger(seq) || seq <= progress.seq) throw new Error('Out-of-order task events')
    if (kind === 'item/started' || kind === 'item/completed') {
      const { id:itemId, type, status } = data
      if (itemId && type && type !== 'userMessage') {
        const item = { id:itemId, type, at, status:status || (kind === 'item/started' ? 'inProgress' : 'completed') }
        progress.items = [...progress.items.filter(row => row.id !== itemId), item].slice(-30)
      }
    } else if (kind === 'usage') {
      progress.usage = { input:data.inputTokens, output:data.outputTokens, cached:data.cachedInputTokens }
    } else if (kind === 'environment/ready') {
      const { version,runtime,network,key,warm,config } = data
      progress.environment = { version,runtime,network,key,warm,config }
    } else if (kind === 'environment/error') {
      progress.environmentError = data.reason
    } else if (kind === 'environment/result' && ['setup','test'].includes(data.stage)) {
      progress[data.stage] = { at,status:data.status,code:data.code,elapsed:data.elapsed }
    }
    progress.seq = seq
  }
  let changed = !task.progress || before !== JSON.stringify(progress)
  task.progress = progress
  if (job.thread && job.turn && ['completed','interrupted','failed'].includes(job.phase)) {
    task.receipts ||= []
    if (!task.receipts.some(row => row.job === job.id)) {
      task.receipts.push({ job:job.id, thread:job.thread, turn:job.turn, phase:job.phase })
      changed = true
    }
  }
  if (changed) save(id,task)
  return { progress, receipts:task.receipts || [] }
}

export function acknowledgeDelivery(id,target,receipt) {
  const task = read(id)
  verify(task,target)
  const first = task.pendingDeliveries?.[0]
  if (!first || first.id!==receipt.id || first.sha!==receipt.sha || first.url!==receipt.url) return
  task.pendingDeliveries.shift()
  save(id,task)
}

export function taskStatus(id, target) {
  const task = read(id)
  if (!task) return null
  if (target) verify(task, target)
  const queue = queues.get(task.serverId)
  const position = (queue?.waiting.findIndex(entry => entry.id === id) ?? -1) + 1
  return { ...task, position, active: running.has(id), phase: running.get(id)?.phase || 'idle',
    completed: completed.has(id) }
}

function acquire(id, server, limit, signal) {
  signal?.throwIfAborted()
  const queue = queues.get(server) || { count: 0, waiting: [] }
  queues.set(server, queue)
  return new Promise((resolve, reject) => {
    const entry = { id, start() {
      signal?.removeEventListener('abort', cancel)
      queue.count++
      resolve(() => {
        queue.count--
        if (queue.waiting.length) queue.waiting.shift().start()
        else if (!queue.count) queues.delete(server)
      })
    } }
    function cancel() {
      queue.waiting.splice(queue.waiting.indexOf(entry), 1)
      reject(signal.reason)
    }
    if (queue.count < limit) entry.start()
    else {
      queue.waiting.push(entry)
      signal?.addEventListener('abort', cancel, { once: true })
    }
  })
}

async function git(run, target, cwd, args, signal) {
  signal?.throwIfAborted()
  const result = await run(target, { cwd, args: ['-c', 'core.quotePath=false', ...args], signal })
  signal?.throwIfAborted()
  if (result.code !== 0) throw new Error(result.stderr?.trim() || 'Task Git command failed.')
  return result.stdout.replace(/\r\n/g, '\n').trimEnd()
}

async function checkWorkspace(task, target, run, signal) {
  const path = target.isWindows ? win32 : posix
  const canonical = value => target.isWindows ? path.normalize(value).toLowerCase() : path.normalize(value)
  const list = await git(run, target, task.root, ['worktree', 'list', '--porcelain'], signal)
  const match = list.split('\n\n').find(block => canonical(block.split('\n')[0].slice(9)) === canonical(task.cwd))
  if (!match) return false
  if (!match.split('\n').includes('branch refs/heads/' + task.branch)) throw new Error('Task branch changed.')
  const actual = await git(run, target, task.cwd, ['symbolic-ref', 'HEAD'], signal)
  if (actual !== 'refs/heads/' + task.branch) throw new Error('Unexpected task branch.')
  return true
}

async function provision(id, task, target, run, signal) {
  const path = target.isWindows ? win32 : posix
  if (!task.base) {
    const [base, root] = (await git(run, target, task.root, ['rev-parse', '--verify', 'HEAD'], signal)
      + '\n' + await git(run, target, task.root, ['rev-parse', '--show-toplevel'], signal)).split('\n')
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) || !root || !path.isAbsolute(root) ||
        path.relative(root, task.root) || path.dirname(root) === path.normalize(root)) {
      throw new Error('Isolation requires a Git repository root with a committed HEAD.')
    }
    task.base = base
    task.cwd = path.join(path.dirname(root), 'dsh-task-' + task.id)
    task.branch = 'dsh/task-' + task.id
    save(id, task)
  }
  if (!await checkWorkspace(task, target, run, signal)) {
    if (task.ready) throw new Error('Task worktree missing. Restore it before continuing.')
    await git(run, target, task.root, ['worktree', 'add', '-b', task.branch, task.cwd, task.base], signal)
    if (!await checkWorkspace(task, target, run, signal)) throw new Error('Cannot verify task worktree.')
  }
  if (!task.ready) {
    task.ready = true
    save(id, task)
  }
}

export async function enterTask(id, target, { run = runRemoteGit, limit = defaultLimit, signal } = {}) {
  if (!id) return { cwd: target.remotePath, release() {} }
  if (running.has(id)) throw new Error('Session busy.')
  const lease = { phase: 'preparing' }
  running.set(id, lease)
  let free
  function release(success = false) {
    if (running.get(id) !== lease) return
    if (success && lease.phase === 'executing') completed.add(id)
    running.delete(id)
    free?.()
  }
  try {
    const task = read(id)
    if (!task) return { cwd: target.remotePath, release }
    verify(task, target)
    completed.delete(id)
    free = await acquire(id, target.serverId, limit, signal)
    await provision(id, task, target, run, signal)
    lease.phase = 'executing'
    return { cwd: task.cwd, release }
  } catch (error) {
    release()
    throw error
  }
}

export async function inspectTask(id, target, run = runRemoteGit) {
  const task = read(id)
  if (!task?.ready) throw new Error('Task worktree unavailable.')
  verify(task, target)
  if (!await checkWorkspace(task, target, run)) throw new Error('Task worktree missing.')
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color']
  const [stat, patch, untracked] = await Promise.all([
    [...diff, '--stat', task.base, '--'],
    [...diff, task.base, '--'],
    ['ls-files', '--others', '--exclude-standard'],
  ].map(args => git(run, target, task.cwd, args)))
  const clip = text => text.length > 100000 ? text.slice(0, 100000) + '\n…' : text
  return { stat: clip(stat), diff: clip(patch), untracked: clip(untracked) }
}

const reviews = new Map()

// One SSH invocation keeps the Git index lock and the version checks on the
// same host. Only the bundled module is executable. Request data travels as JSON.
export async function runTaskGit(target, task, request, ssh = runSshCollect) {
  const { root,cwd,branch,base } = task
  const input = Buffer.from(JSON.stringify([{ root,cwd,branch,base },request])).toString('base64')
  const source = readFileSync(new URL('./task-delivery.mjs',import.meta.url),'utf8')
  const script = source + '\n' + [
    'try {',
    "const args = JSON.parse(Buffer.from('" + input + "','base64').toString('utf8'))",
    'console.log(JSON.stringify({ result:taskGitOperation(...args) }))',
    '} catch (error) { console.log(JSON.stringify({ error:error.message })) }',
  ].join('\n')
  const result = await ssh(target,'node --input-type=module -',{ input:script,timeoutMs:180000 })
  if (result.exitCode !== 0) {
    const error = new Error('Remote review helper unavailable. Check Node.js on the server and refresh before retrying.')
    error.code = 'REVIEW_HELPER_UNAVAILABLE'
    throw error
  }
  const data = JSON.parse(result.stdout)
  if (!data.result) throw new Error(data.error || 'Task operation failed.')
  return data.result
}

export async function reviewTask(id,target,run = runTaskGit) {
  const task = taskStatus(id,target)
  if (!task?.ready) throw new Error('Task worktree unavailable.')
  let result
  try { result = await run(target,task,{ op:'review' }) }
  catch (error) {
    if (error.code !== 'REVIEW_HELPER_UNAVAILABLE') throw error
    return { ...await inspectTask(id,target),readOnly:true }
  }
  const token = randomUUID()
  const { signature,head,repo } = result
  const now = Date.now()
  for (const [key,value] of reviews) if (value.until <= now) reviews.delete(key)
  if (reviews.size >= 300) reviews.delete(reviews.keys().next().value)
  reviews.set(token,{ id,taskId:task.id,nonce:task.nonce,signature,head,repo,until:now+900000 })
  return { ...result,token }
}

export async function changeTask(id,target,body,ensureIdle,run = runTaskGit) {
  const { op,token,paths,message } = body
  const task = taskStatus(id,target)
  const review = reviews.get(token)
  if (!task?.ready || !review || review.id !== id || review.taskId !== task.id ||
      review.nonce !== task.nonce || review.until <= Date.now()) throw new Error('Refresh the review first.')
  const { signature,head,repo } = review
  if (op === 'preview') return run(target,task,{ op,signature,head,paths })
  if (!['commit','restore','publish'].includes(op) || body.confirmed !== true) throw new Error('Confirmation required.')
  if (running.has(id)) throw new Error('Session busy.')
  reviews.delete(token)
  running.set(id,{ phase:'delivering' })
  try {
    await ensureIdle(task)
    const result = await run(target,task,{ op,signature,head,repo,paths,message })
    const current = read(id)
    verify(current,target)
    if (current.id !== task.id) throw new Error('Task binding changed.')
    if (op === 'publish') {
      const prefix = 'https://github.com/' + repo + '/pull/'
      if (result.sha !== head || !result.url?.toLowerCase().startsWith(prefix.toLowerCase()) ||
          !/^\d+$/.test(result.url.slice(prefix.length))) throw new Error('Unexpected pull request receipt.')
      current.delivery = { sha:head,url:result.url,at:Date.now() }
      if (current.managed && current.nonce && current.progress?.job) {
        current.pendingDeliveries ||= []
        current.pendingDeliveries.push({ id:current.progress.job,nonce:current.nonce,sha:head,url:result.url })
      }
    }
    if (op === 'commit') current.lastCommit = result.sha
    save(id,current)
    return result
  } finally { running.delete(id) }
}
