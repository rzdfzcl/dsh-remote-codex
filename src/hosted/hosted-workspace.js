// Host-side isolated Git task workspace resolver. Trusted project config
// selects source/worktree roots. A request never supplies an arbitrary path.
// Manifest is recorded before creating the branch; retries do not move or
// delete an existing task, and cannot silently switch its base.
import { createHash } from 'node:crypto'
import { mkdir, realpath, open, readFile, lstat } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { runLocalTaskGit } from './hosted-delivery.js'

const sha = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value || '')
function inside(root, target) {
  const rel = relative(root, target)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
function safeId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid workspace request identifier')
  return value
}
const canonical = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
async function git(run, cwd, args) {
  const result = await run(cwd, ['--literal-pathspecs', ...args])
  if (result?.code !== 0) throw new Error('Git workspace operation failed: ' + args[0])
  return result.stdout || ''
}
function worktrees(output) {
  const result = []
  let row
  for (const line of output.split('\0')) {
    if (line.startsWith('worktree ')) { row = { cwd: line.slice(9) }; result.push(row) }
    else if (line.startsWith('branch ') && row) row.branch = line.slice(7)
    else if (!line) row = null
  }
  return result
}
export async function ensureHostedWorkspace({ projectId, requestId, sourceRoot, taskRoot, run = runLocalTaskGit }) {
  safeId(projectId); safeId(requestId)
  if (!isAbsolute(sourceRoot) || !isAbsolute(taskRoot)) throw new Error('Absolute workspace roots required')
  const source = await realpath(sourceRoot)
  const gitRoot = (await git(run, source, ['rev-parse','--show-toplevel'])).trim()
  if (canonical(gitRoot) !== canonical(source)) throw new Error('Isolation requires the configured Git repository root')
  if ([source,resolve(sourceRoot)].some(path=>inside(path,resolve(taskRoot)) || inside(resolve(taskRoot),path))) {
    throw new Error('Task root must be separate from source repository')
  }
  await mkdir(taskRoot, { recursive: true, mode: 0o700 })
  const root = await realpath(taskRoot)
  if (inside(source, root) || inside(root, source)) throw new Error('Task root overlaps source repository')
  const digest = createHash('sha256').update(JSON.stringify([projectId, requestId, source])).digest('hex').slice(0, 32)
  const id = [digest.slice(0,8), digest.slice(8,12), digest.slice(12,16), digest.slice(16,20), digest.slice(20)].join('-')
  const cwd = join(root, 'dsh-task-' + id), branch = 'dsh/task-' + id
  const manifest = join(root, id + '.json')
  let record
  try {
    const head = (await git(run, source, ['rev-parse','--verify','HEAD'])).trim()
    if (!sha(head)) throw new Error('Repository must have a committed HEAD')
    const candidate = { projectId, requestId, source, cwd, branch, baseSha: head }
    const file = await open(manifest, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(candidate), 'utf8'); await file.sync() }
    finally { await file.close() }
    record = candidate
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    if (!(await lstat(manifest)).isFile()) throw new Error('Workspace manifest unavailable')
    try { record = JSON.parse(await readFile(manifest, 'utf8')) } catch { throw new Error('Incomplete workspace manifest; recover explicitly') }
  }
  if (record.projectId !== projectId || record.requestId !== requestId ||
      canonical(record.source) !== canonical(source) || canonical(record.cwd) !== canonical(cwd) ||
      record.branch !== branch || !sha(record.baseSha)) throw new Error('Workspace manifest mismatch')
  const find = async () => worktrees(await git(run, source, ['worktree','list','--porcelain','-z']))
    .find(item => canonical(item.cwd) === canonical(cwd))
  let existing = await find()
  if (!existing) {
    // Do not overwrite any existing path, or adopt a branch whose worktree was
    // lost. The user can restore it and retry with the same manifest.
    try { await lstat(cwd); throw new Error('Task path exists but is not a registered worktree') }
    catch (error) { if (error?.code !== 'ENOENT') throw error }
    await git(run, source, ['worktree','add','-b',branch,cwd,record.baseSha])
    existing = await find()
  }
  if (!existing || existing.branch !== 'refs/heads/' + branch ||
      (await git(run,cwd,['symbolic-ref','HEAD'])).trim() !== 'refs/heads/' + branch) throw new Error('Task worktree branch mismatch')
  await git(run,cwd,['merge-base','--is-ancestor',record.baseSha,'HEAD'])
  return { cwd, branch, baseSha: record.baseSha }
}
