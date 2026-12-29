import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, win32, posix } from 'node:path'
import { runRemoteGit } from './git-sync.js'

const running = new Map()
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
  writeFileSync(temp, JSON.stringify(task), { mode: 0o600 })
  renameSync(temp, path)
}

function verify(task, target) {
  if (task.serverId !== target.serverId || task.root !== target.remotePath) {
    throw new Error('Task server or project changed. Restore the original workspace before continuing.')
  }
}

export function chooseIsolation(id, target, enabled) {
  if (!id || running.has(id)) throw new Error('Session busy.')
  const task = read(id)
  if (task) verify(task, target)
  if (task?.base) throw new Error('This session already owns a task branch.')
  if (!enabled && task) unlinkSync(file(id))
  if (enabled && !task) save(id, { id: randomUUID(), serverId: target.serverId, root: target.remotePath })
  return taskStatus(id)
}

export function taskStatus(id) {
  const task = read(id)
  if (!task) return null
  const queue = queues.get(task.serverId)
  const position = (queue?.waiting.findIndex(entry => entry.id === id) ?? -1) + 1
  return { ...task, position, active: running.has(id) }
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
  running.set(id, true)
  let free
  function release() {
    if (running.delete(id)) free?.()
  }
  try {
    const task = read(id)
    if (!task) return { cwd: target.remotePath, release }
    verify(task, target)
    free = await acquire(id, target.serverId, limit, signal)
    await provision(id, task, target, run, signal)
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
