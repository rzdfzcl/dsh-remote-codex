// Runs in a single Node process on the SSH host. No shell interpolation of paths or messages.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function execute(cwd, binary, args, options = {}) {
  const result = spawnSync(binary, args, {
    cwd, windowsHide:true, timeout:90000, maxBuffer:32 * 1024 * 1024, encoding:'utf8',
    input:options.input, env:{ ...process.env, GIT_TERMINAL_PROMPT:'0', GIT_LITERAL_PATHSPECS:'1',
      GIT_OPTIONAL_LOCKS:'0', GH_PROMPT_DISABLED:'1', ...options.env },
  })
  if (result.error || result.status !== 0) {
    if (options.optional && !result.error && result.status === 1) return ''
    // Git and gh errors can contain authenticated URLs. Keep them on the host.
    throw new Error(binary === 'gh' ? 'GitHub CLI failed. Verify gh authentication and repository access.'
      : 'Git ' + args[0] + ' failed. Check repository state, hooks and Git identity.')
  }
  return result.stdout
}

function githubOrigin(url) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(url)
  return match && !['.','..'].includes(match[1].split('/')[1]) ? match[1] : null
}

function checkPath(cwd, file) {
  const parts = file.split('/')
  if (!file || /[\x00-\x1f\\\uFFFD]/.test(file) || parts.some(x => !x || x === '.' || x === '..' || x.toLowerCase() === '.git')) return false
  if (process.platform === 'win32' && file.includes(':')) return false
  let current = cwd
  for (const part of parts) {
    current = join(current,part)
    const stat = lstatSync(current,{ throwIfNoEntry:false })
    if (!stat) return true
    if (stat.isSymbolicLink()) return false
    if (current === join(cwd,file) ? !stat.isFile() : !stat.isDirectory()) return false
  }
  return true
}

function fingerprint(cwd, file) {
  if (!checkPath(cwd,file)) throw new Error('Unsupported task path.')
  const path = join(cwd,file)
  const stat = lstatSync(path,{ throwIfNoEntry:false })
  if (!stat) return { digest:'deleted',binary:false }
  if (stat.size > 32 * 1024 * 1024) return { digest:null,binary:null }
  const bytes = readFileSync(path)
  return { digest:createHash('sha256').update(String(stat.mode)).update(bytes).digest('hex'),
    binary:bytes.subarray(0,8000).includes(0) }
}

const split = raw => raw.split('\0').filter(Boolean)
const clip = raw => raw.length > 100000 ? raw.slice(0,100000) + '\n…' : raw

export function taskGitOperation(task, request, run = execute) {
  const { cwd, root, branch, base } = task
  if (!/^dsh\/task-[0-9a-f-]{36}$/.test(branch) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
      resolve(cwd) !== join(dirname(resolve(root)),'dsh-task-' + branch.slice(9))) throw new Error('Unexpected task directory.')
  const git = (args, options) => run(cwd,'git',args,options)
  const text = (args, options) => git(args,options).trim()
  const common = dir => realpathSync(resolve(dir,run(dir,'git',['rev-parse','--git-common-dir']).trim()))
  if (common(cwd) !== common(root) || realpathSync(cwd) !== realpathSync(text(['rev-parse','--show-toplevel'])) ||
      realpathSync(cwd) === realpathSync(root)) throw new Error('Task worktree changed.')
  const verify = () => {
    if (text(['symbolic-ref','HEAD']) !== 'refs/heads/' + branch) throw new Error('Task branch changed.')
    return text(['rev-parse','--verify','HEAD'])
  }
  const head = verify()
  const gitDir = realpathSync(text(['rev-parse','--absolute-git-dir']))
  const index = join(gitDir,'index')
  const pending = ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply','rebase-merge','sequencer','index.lock']
  const diff = ['diff','--no-color','--no-ext-diff','--no-textconv','--no-renames']
  const committed = git([...diff,'--numstat','-z',base,head,'--'])
  const changes = split(git(['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=none']))
  const binaryChanges = new Set(split(git([...diff,'--numstat','-z',head,'--']))
    .filter(row=>row.startsWith('-\t-\t')).map(row=>row.slice(4)))
  const files = changes.map(row => {
    const status = row.slice(0,2)
    const path = row.slice(3)
    const safe = checkPath(cwd,path)
    const { digest,binary } = safe ? fingerprint(cwd,path) : { digest:null,binary:null }
    const conflict = /U|AA|DD/.test(status)
    return { path,status,binary:binary || binaryChanges.has(path),digest,
      selectable:!!digest && !conflict && !['AD','DA','DD'].includes(status) }
  })
  const uniquePaths = new Set(files.map(file=>file.path))
  if (uniquePaths.size !== files.length) throw new Error('A deleted index entry has been recreated. Resolve it in Git first.')
  const signature = createHash('sha256').update(JSON.stringify([branch,base,head,files,
    git(['ls-files','--stage','-z'])])).digest('hex')
  const origin = text(['config','--get','remote.origin.url'],{optional:true})
  const repo = origin ? githubOrigin(text(['remote','get-url','--push','--all','origin'])) : null
  const committedFiles = split(committed).map(row => {
    const [added,deleted,...parts] = row.split('\t')
    return { path:parts.join('\t'),added,deleted,binary:added === '-' }
  })
  if (request.op === 'review') {
    const working = git([...diff,head,'--'])
    const history = git([...diff,base,head,'--'])
    const stat = git([...diff,'--stat',base,'--'])
    const net = git([...diff,base,'--'])
    if (verify() !== head) throw new Error('Task changed during review. Refresh first.')
    return { head, signature, repo, committedFiles, history:clip(history),
      files:files.map(({digest,...file})=>file), working:clip(working),
      stat:clip(stat),diff:clip(net),
      untracked:files.filter(f=>f.status==='??').map(f=>f.path).join('\n') }
  }
  if (request.signature !== signature || request.head !== head) throw new Error('Review is stale. Refresh the changes first.')
  const selected = request.paths
  if (request.op === 'publish') {
    if (!repo || repo !== request.repo || head === base || !committedFiles.length) throw new Error('Invalid delivery target.')
    git(['merge-base','--is-ancestor',base,head])
    return publish({ git, gh:args=>run(cwd,'gh',args).trim(), verify, repo, branch, head })
  }
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length) throw new Error('Choose files first.')
  const rows = selected.map(name=>files.find(f=>f.path===name))
  if (rows.some(row=>!row?.selectable)) throw new Error('Invalid or unsupported file selection.')
  if (request.op === 'preview' && rows.length === 1) {
    const file = rows[0]
    if (file.status === '??') {
      if (file.binary) return { binary:true }
      const content = readFileSync(join(cwd,file.path),'utf8')
      return { text:clip(content) }
    }
    return {
      staged:clip(git([...diff,'--cached',head,'--',file.path])),
      unstaged:clip(git([...diff,'--',file.path])),
    }
  }
  if (pending.some(name=>existsSync(join(gitDir,name))) || git(['ls-files','-u','-z'])) throw new Error('Git operation in progress.')
  if (request.op === 'restore' && rows.length === 1) {
    const file = rows[0]
    if (!['M','D'].includes(file.status[1]) || file.status[0]==='D' || verify()!==head ||
        fingerprint(cwd,file.path).digest !== file.digest) throw new Error('Cannot restore this file.')
    git(['restore','--worktree','--',file.path])
    return { restored:file.path }
  }
  if (request.op !== 'commit' || typeof request.message !== 'string' || !request.message.trim() ||
      request.message.length > 2000 || request.message.includes('\0')) throw new Error('A commit message is required.')
  const temp = join(gitDir,'dsh-'+randomUUID())
  const lock = index+'.lock'
  // Run normal commit hooks on a detached HEAD backed by the same Git object
  // store. The real branch moves only after we have verified the resulting tree.
  const staging = { env:{ GIT_INDEX_FILE:join(temp,'index'), GIT_DIR:temp,
    GIT_WORK_TREE:cwd, GIT_COMMON_DIR:common(cwd) } }
  const input = selected.join('\0')+'\0'
  const paths = ['--pathspec-from-file=-','--pathspec-file-nul']
  // Keep the real index locked while preparing a replacement that preserves unrelated staged files.
  mkdirSync(temp,{ mode:0o700 })
  let installed = false
  let acquired = false
  try {
    copyFileSync(index,lock,constants.COPYFILE_EXCL)
    acquired = true
    writeFileSync(join(temp,'HEAD'),head+'\n')
    git(['read-tree',head],staging)
    git(['add','--all',...paths],{ ...staging,input })
    const names = split(git([...diff,'--cached','--name-only','-z',head,'--'],staging))
    if (names.length !== selected.length || names.some(name=>!selected.includes(name))) throw new Error('Selection changed. Review again.')
    const tree = text(['write-tree'],staging)
    git(['reset','--quiet',tree,...paths],{ env:{GIT_INDEX_FILE:lock},input })
    if (verify() !== head || rows.some(file=>fingerprint(cwd,file.path).digest !== file.digest)) throw new Error('Files changed. Refresh first.')
    git(['commit','--no-status','-F','-'],{ ...staging,input:request.message.trim()+'\n' })
    const sha = text(['rev-parse','HEAD'],staging)
    if (verify() !== head || text(['rev-parse',sha+'^']) !== head || text(['rev-parse',sha+'^{tree}']) !== tree) {
      throw new Error('Commit hook or branch changed the reviewed selection. Refresh first.')
    }
    git(['update-ref','-m','commit: reviewed task files','refs/heads/'+branch,sha,head])
    renameSync(lock,index)
    installed = true
    return { sha }
  } finally {
    if (acquired && !installed && existsSync(lock)) unlinkSync(lock)
    if (dirname(temp) === gitDir && realpathSync(dirname(temp)) === realpathSync(gitDir)) {
      rmSync(temp,{recursive:true,force:true,maxRetries:3})
    }
  }
}

function publish({git,gh,verify,repo,branch,head}) {
  const query = () => {
    const rows = JSON.parse(gh(['pr','list','--repo',repo,'--state','all','--head',branch,
      '--json','state,url,headRefOid,headRefName,isCrossRepository']))
    return rows.find(row=>!row.isCrossRepository && row.headRefName===branch)
  }
  const validate = url => {
    const prefix = 'https://github.com/'+repo+'/pull/'
    if (!url.toLowerCase().startsWith(prefix.toLowerCase()) || !/^\d+$/.test(url.slice(prefix.length))) {
      throw new Error('Unexpected pull request URL.')
    }
    return { sha:head,url }
  }
  const existing = query()
  if (existing?.headRefOid === head && existing.state !== 'CLOSED') return validate(existing.url)
  if (existing && existing.state !== 'OPEN') throw new Error('A closed pull request already exists for this branch.')
  if (verify() !== head) throw new Error('Task branch moved.')
  if (githubOrigin(git(['remote','get-url','--push','--all','origin']).trim()) !== repo) throw new Error('Repository changed.')
  git(['push','--no-follow-tags','--recurse-submodules=no','origin',head+':refs/heads/'+branch])
  if (existing) return validate(existing.url)
  const raced = query()
  if (raced) {
    if (raced.headRefOid !== head || raced.state === 'CLOSED') throw new Error('Remote PR changed. Review again.')
    return validate(raced.url)
  }
  const url = gh(['pr','create','--repo',repo,'--head',branch,'--title','Remote Codex '+branch,
    '--body','Reviewed task commit '+head])
  return validate(url)
}
