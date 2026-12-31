// Confirmed delivery of an isolated task branch. Preview is read-only; external
// publish and PR actions are injected and must be explicitly authorized by the
// owner for the exact branch, selection and fingerprint. Never force-push.
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { posix, win32, resolve, relative, isAbsolute, sep } from 'node:path'

const sha = value => /^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(value || '')
const hash = value => createHash('sha256').update(value).digest('hex')
function safePath(path) {
  if (typeof path !== 'string' || !path || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path) ||
      path.includes('\\') || path.includes(':') || posix.isAbsolute(path) || win32.isAbsolute(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid selected path')
  return path
}
const names = result => result.split('\0').filter(Boolean).map(safePath)
const selectedPaths = paths => {
  if (!Array.isArray(paths) || !paths.length || paths.length > 1000) throw new Error('Select task files')
  const selected = [...new Set(paths.map(safePath))].sort()
  if (selected.length !== paths.length) throw new Error('Duplicate selected path')
  return selected
}
// No hosted-service key/token, provider API keys or arbitrary GIT_DIR variables
// are inherited by Git or its user-configured hooks.
export function localGitEnvironment(source = process.env) {
  const allow = new Set(['PATH','HOME','USERPROFILE','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR',
    'LANG','LC_ALL','LC_CTYPE','APPDATA','LOCALAPPDATA','PATHEXT','COMSPEC','USER','LOGNAME'])
  return { ...Object.fromEntries(Object.entries(source).filter(([name, value]) =>
    allow.has(name.toUpperCase()) && typeof value === 'string')), GIT_TERMINAL_PROMPT: '0' }
}
export function runLocalTaskGit(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, shell: false, windowsHide: true,
      env: localGitEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', data => {
      if (stdout.length+data.length>32*1024*1024) {
        child.kill()
        reject(new Error('Git result too large'))
      } else stdout += data
    })
    child.stderr.on('data', data => { if (stderr.length<65536) stderr += data })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}
async function git(run, cwd, args) {
  const result = await run(cwd, ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args])
  if (result?.code !== 0) throw new Error('Task Git operation failed: ' + args[0])
  return result.stdout || ''
}
function checkTask(task) {
  if (!task || typeof task.workspace !== 'string' || !task.workspace ||
      !sha(task.baseSha) || !/^dsh\/task-[a-f0-9-]{36}$/.test(task.branch || '')) {
    throw new Error('Verified isolated task worktree required')
  }
}
function sameDirectory(a, b) {
  const windows = /^[A-Za-z]:[\\/]/.test(b) || b.startsWith('\\\\')
  return windows ? win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase() : posix.normalize(a) === posix.normalize(b)
}
async function assertWorktree(run, task) {
  const root = (await git(run, task.workspace, ['rev-parse', '--show-toplevel'])).trim()
  // Git expands Windows short directory names (notably the user TEMP path).
  if (!sameDirectory(root, task.workspace) &&
      !(process.platform==='win32' && sameDirectory(await realpath(root),await realpath(task.workspace)))) {
    throw new Error('Unexpected worktree root')
  }
  const branch = (await git(run, task.workspace, ['symbolic-ref', 'HEAD'])).trim()
  if (branch !== 'refs/heads/' + task.branch) throw new Error('Unexpected task branch')
  await git(run, task.workspace, ['merge-base', '--is-ancestor', task.baseSha, 'HEAD'])
}

const diffArgs=['diff','--no-color','--no-ext-diff','--no-textconv','--no-renames']
async function inspectChanges(task,run) {
  checkTask(task)
  await assertWorktree(run, task)
  const cwd = task.workspace
  const head = (await git(run, cwd, ['rev-parse', 'HEAD'])).trim()
  if (!sha(head)) throw new Error('Invalid task head')
  const staged = names(await git(run,cwd,[...diffArgs,'--cached','--name-only','-z','--']))
  const committed = names(await git(run,cwd,[...diffArgs,'--name-only','-z',task.baseSha,head,'--']))
  const tracked = names(await git(run,cwd,[...diffArgs,'--name-only','-z',task.baseSha,'--']))
  const untracked = names(await git(run, cwd, ['ls-files', '--others', '--exclude-standard', '-z']))
  return {cwd,head,staged,committed,tracked,untracked}
}

async function regularNewFile(cwd,path) {
  const file=resolve(cwd,path),root=await realpath(cwd)
  const actual=await realpath(file),rel=relative(root,actual)
  if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!(await lstat(file)).isFile())throw new Error('New file is not a regular file inside task workspace')
}

// The listing exposes paths and statistics only. Resolve a requested diff
// against the live change set, never against an arbitrary path supplied by UI.
export async function hostedChanges({task,path,run=runLocalTaskGit}) {
  if(path!==undefined)safePath(path)
  const {cwd,head,staged,committed,tracked,untracked}=await inspectChanges(task,run)
  const files=new Map()
  const row=name=>{
    if(!files.has(name))files.set(name,{path:name})
    return files.get(name)
  }
  for(const name of committed)row(name).committed=true
  for(const name of staged)row(name).staged=true
  for(const name of tracked)row(name).tracked=true
  for(const name of untracked)row(name).untracked=true
  const dirty=names(await git(run,cwd,[...diffArgs,'--name-only','-z',head,'--']))
  for(const name of dirty)row(name).working=true
  if(path!==undefined){
    const selected=files.get(path)
    if(!selected)throw new Error('Unknown task change')
    const diff=async (...refs)=>git(run,cwd,[...diffArgs,...refs,'--',path])
    const result={path,head}
    if(selected.committed)result.committed=await diff(task.baseSha,head)
    if(selected.staged)result.staged=await diff('--cached',head)
    if(selected.untracked){
      await regularNewFile(cwd,path)
      const response=await run(cwd,['--literal-pathspecs','-c','core.quotePath=false',...diffArgs,'--no-index','--','/dev/null',path])
      if(![0,1].includes(response.code))throw new Error('Unable to inspect new file')
      result.working=response.stdout
    }else result.working=await diff()
    if(JSON.stringify(result).length>200000)throw new Error('File diff too large')
    return result
  }
  if(files.size>5000)throw new Error('Too many changes')
  const stats=await git(run,cwd,[...diffArgs,'--numstat','-z',task.baseSha,'--'])
  for(const line of stats.split('\0').filter(Boolean)){
    const [added,deleted,...name]=line.split('\t')
    const item=files.get(name.join('\t'))
    if (!item)throw new Error('Task changed during review')
    if(added==='-')item.binary=true
    else Object.assign(item,{added:Number(added),deleted:Number(deleted)})
  }
  const blocked=staged.length?'staged':committed.some(name=>!files.get(name).tracked)?'reverted':null
  return {head,base:task.baseSha,branch:task.branch,blocked,files:[...files.values()]}
}

export async function previewHostedDelivery({ task, paths, run = runLocalTaskGit }) {
  const selected = selectedPaths(paths)
  const {cwd,head,staged,committed,tracked,untracked}=await inspectChanges(task,run)
  if (staged.length) throw new Error('Task index has staged changes; review them before delivery')
  if (committed.some(path => !selected.includes(path))) throw new Error('Task branch already commits unselected files')
  const changed = new Set([...tracked, ...untracked])
  if (selected.some(path => !changed.has(path))) throw new Error('Selected path is not a task change')
  // Explicit --no-ext-diff/--no-textconv: never execute repo-configured diff tools.
  const diff = await git(run, cwd, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames', task.baseSha, '--', ...selected])
  const newFileHashes = [],newFileDiffs=[]
  for (const path of selected.filter(p => untracked.includes(p))) {
    await regularNewFile(cwd,path)
    const oid = (await git(run, cwd, ['hash-object', '--no-filters', '--', path])).trim()
    if (!sha(oid)) throw new Error('Unable to fingerprint new file')
    newFileHashes.push([path, oid])
    const result=await run(cwd,['--literal-pathspecs','-c','core.quotePath=false','diff','--no-index','--no-ext-diff','--no-textconv','--binary','--','/dev/null',path])
    if(!result||![0,1].includes(result.code))throw new Error('Unable to review selected new file')
    newFileDiffs.push([path,result.stdout||''])
  }
  const fingerprint = hash(JSON.stringify({ workspace: task.workspace, branch: task.branch, base: task.baseSha,
    head, selected, diff, newFileHashes,newFileDiffs }))
  return { branch: task.branch, base: task.baseSha, head, selected, committed, newFileHashes,newFileDiffs, diff, fingerprint }
}

export async function deliverHostedTask({ task, preview, message, destination, authorize, publisher, run = runLocalTaskGit, onProgress = () => {} }) {
  if (typeof authorize !== 'function' || !publisher || typeof publisher.lookupBranch !== 'function' ||
      typeof publisher.pushBranch !== 'function' || typeof publisher.findPullRequest !== 'function' ||
      typeof publisher.createPullRequest !== 'function') throw new Error('Explicit delivery authorization and trusted publisher are required')
  if (!destination || typeof destination.repository !== 'string' || !destination.repository.trim() ||
      typeof destination.baseBranch !== 'string' || !destination.baseBranch.trim() ||
      typeof message !== 'string' || !message.trim()) throw new Error('Invalid delivery destination')
  const expected = await previewHostedDelivery({ task, paths: preview?.selected, run })
  if (expected.fingerprint !== preview.fingerprint) throw new Error('Changes since preview; review again')
  const approvedDestination = { repository: destination.repository, baseBranch: destination.baseBranch }
  const approval = { fingerprint: expected.fingerprint, branch: expected.branch, head: expected.head,
    base: expected.base, selected: [...expected.selected], destination: { ...approvedDestination }, message }
  if (await authorize(approval) !== true) throw new Error('Delivery not authorized')
  const verified = await previewHostedDelivery({ task, paths: expected.selected, run })
  if (verified.fingerprint !== expected.fingerprint) throw new Error('Changes since approval; review again')
  const cwd = task.workspace
  // Record each external write phase durably before and after it can have an
  // effect. The host persists these checkpoints so an interrupted delivery can
  // be reconciled read-only instead of duplicated.
  const progress = async (phase, head) => { await onProgress(phase, head) }
  const beforeHead = (await git(run, cwd, ['rev-parse', 'HEAD'])).trim()
  if (!sha(beforeHead)) throw new Error('Invalid task head')
  await progress('committing', beforeHead)
  // Determine whether selected files still have working changes relative to
  // current HEAD. Prior subset commits are allowed if already selected.
  const dirty = new Set([
    ...names(await git(run, cwd, ['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--', ...expected.selected])),
    ...names(await git(run, cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...expected.selected])),
  ])
  const commitPaths = expected.selected.filter(path => dirty.has(path))
  if (commitPaths.length) {
    await git(run, cwd, ['add', '-A', '--', ...commitPaths])
    const staged = names(await git(run, cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z', '--']))
    if (staged.some(path => !commitPaths.includes(path))) throw new Error('Unexpected staged changes; review before commit')
    // --only prevents an unrelated path being committed even if another process
    // stages it after the check. No reset/clean on failure.
    await git(run, cwd, ['commit', '--only', '-m', message, '--', ...commitPaths])
  }
  await assertWorktree(run, task)
  const head = (await git(run, cwd, ['rev-parse', 'HEAD'])).trim()
  const actual = names(await git(run, cwd, ['diff', '--name-only', '--no-renames', '-z', task.baseSha, head, '--']))
  if (!sha(head) || !actual.length || actual.some(p => !expected.selected.includes(p))) throw new Error('Committed change set differs from approved selection')
  // Verify the committed bytes against the approved preview before any
  // external write. Even if another process modified a selected file while
  // committing, never push the unreviewed version.
  const newPaths = new Set(expected.newFileHashes.map(([path]) => path))
  const previousPaths = expected.selected.filter(path => !newPaths.has(path))
  const committedDiff = previousPaths.length
    ? await git(run, cwd, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames', task.baseSha, head, '--', ...previousPaths])
    : ''
  if (committedDiff !== expected.diff) throw new Error('Committed content differs from approved preview')
  for (const [path, oid] of expected.newFileHashes) {
    const tree = await git(run, cwd, ['ls-tree', '-z', head, '--', path])
    const match = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(tree)
    if (!match || match[2] !== oid) throw new Error('New file content differs from approved preview')
  }
  await progress('committed', head)
  // Trusted publisher must compare-and-update the branch without force. Check
  // the existing ref first so retrying an acknowledged push is not duplicated.
  const target = { repository: approvedDestination.repository, baseBranch: approvedDestination.baseBranch, branch: task.branch, head, message }
  await progress('pushing', head)
  const existing = await publisher.lookupBranch(target)
  if (existing !== head) {
    await publisher.pushBranch({ ...target, previousHead: existing || null, force: false })
  }
  if (await publisher.lookupBranch(target) !== head) throw new Error('Published branch head not verified')
  await progress('pushed', head)
  await progress('creatingPR', head)
  let pr = await publisher.findPullRequest(target)
  if (!pr) pr = await publisher.createPullRequest(target)
  if (!pr || pr.branch !== target.branch || pr.baseBranch !== target.baseBranch || pr.head !== head ||
      typeof pr.url !== 'string' || !pr.url.startsWith('https://')) throw new Error('Pull request identity not verified')
  return { head, branch: target.branch, url: pr.url }
}
