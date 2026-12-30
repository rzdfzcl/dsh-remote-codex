// @local/dsh-remote-codex/git-sync
// Detect when a local project folder and its remote directory are clones of
// the same Git repository and synchronize both workspaces through that
// repository. Each side keeps using its own remote URL (so its own protocol and
// credentials), while repository identity is compared after normalization.

import { spawn } from 'node:child_process'
import { posixQuote, runSshCollect } from '../remote/remote-ssh.js'

const GIT_TIMEOUT_MS = 30 * 60 * 1000
const GIT_INFO_TIMEOUT_MS = 20 * 1000
// Remote-tracking ref used only by this plugin. Keeping it out of the short
// ref namespace avoids depending on the names of each side's git remotes.
const SYNC_REF = 'refs/dsh-remote-codex/sync'
const FALLBACK_IDENTITY = {
  GIT_AUTHOR_NAME: 'DSH Remote Codex',
  GIT_AUTHOR_EMAIL: 'dsh-remote-codex@localhost',
  GIT_COMMITTER_NAME: 'DSH Remote Codex',
  GIT_COMMITTER_EMAIL: 'dsh-remote-codex@localhost',
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function windowsPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
}

function isDefaultPort(scheme, port) {
  if (!port) return true
  if (scheme === 'https') return port === '443'
  if (scheme === 'http') return port === '80'
  if (scheme === 'ssh') return port === '22'
  if (scheme === 'git') return port === '9418'
  return false
}

function cleanCanonicalPath(value, lowercase) {
  let text = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  text = text.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  return lowercase ? text.toLowerCase() : text
}

/**
 * Canonical repository identity for URL comparison. Protocol, user name,
 * default ports and a trailing `.git` do not distinguish two clones of the
 * same repository, so https and ssh spellings of one repository match.
 */
export function canonicalGitUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  // scp-like syntax: git@host:owner/repo.git (no scheme, no Windows drive).
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) && !/^[A-Za-z]:[\\/]/.test(value)
    && /^[^/\s]+@[^:/\s]+:/.test(value)) {
    const colon = value.indexOf(':')
    const authority = value.slice(0, colon)
    const host = authority.slice(authority.lastIndexOf('@') + 1).toLowerCase()
    const path = cleanCanonicalPath(value.slice(colon + 1), true)
    return path ? `${host}/${path}` : ''
  }
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      let path = decodeURIComponent(url.pathname || '')
      path = path.replace(/^\/([A-Za-z]:)/, '$1')
      return `file:${cleanCanonicalPath(path, false)}`
    } catch {
      return ''
    }
  }
  try {
    const url = new URL(value)
    const scheme = url.protocol.replace(/:$/, '').toLowerCase()
    const host = (url.hostname || '').toLowerCase()
    if (!host) return ''
    const port = url.port && !isDefaultPort(scheme, url.port) ? `:${url.port}` : ''
    const path = cleanCanonicalPath(decodeURIComponent(url.pathname || ''), true)
    return path ? `${host}${port}/${path}` : ''
  } catch {
    return ''
  }
}

function parseGitRemotes(text) {
  const remotes = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/)
    if (!match || match[3] !== 'fetch') continue
    const url = match[2].trim()
    if (url) remotes.push({ name: match[1], url })
  }
  return remotes
}

function sameDirectory(left, right, isWindows) {
  const normalize = (value) => {
    let text = String(value || '').trim().replace(/\\/g, '/')
    text = text.replace(/^\/\?\/[A-Za-z]:\//, '').replace(/^\/\/\?\//, '')
    text = text.replace(/\/+$/, '')
    if (/^[A-Za-z]:\//.test(text)) text = text[0].toLowerCase() + text.slice(1)
    return isWindows ? text.toLowerCase() : text
  }
  return normalize(left) === normalize(right)
}

function remoteGitScript(target, options) {
  const args = Array.isArray(options.args) ? options.args : []
  const env = options.env && typeof options.env === 'object' ? options.env : {}
  if (target.isWindows) {
    const lines = ["$ErrorActionPreference = 'Continue'", "$env:GIT_TERMINAL_PROMPT = '0'"]
    for (const [name, value] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
      lines.push(`$env:${name} = ${psQuote(value)}`)
    }
    let cwdArg = ''
    if (options.cwd) {
      const encoded = Buffer.from(String(options.cwd), 'utf8').toString('base64')
      lines.push(`$dshGitDir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`)
      cwdArg = '-C $dshGitDir'
    }
    const quotedArgs = args.map(psQuote).join(' ')
    lines.push(['& git', cwdArg, quotedArgs].filter(Boolean).join(' '))
    lines.push('$dshGitCode = $LASTEXITCODE')
    lines.push('if ($null -eq $dshGitCode) { $dshGitCode = 1 }')
    lines.push('exit $dshGitCode')
    return windowsPowerShell(lines.join('\n'))
  }
  const assignments = ['GIT_TERMINAL_PROMPT=0']
  for (const [name, value] of Object.entries(env)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) assignments.push(`${name}=${posixQuote(value)}`)
  }
  const parts = ['git']
  if (options.cwd) parts.push('-C', posixQuote(options.cwd))
  for (const arg of args) parts.push(posixQuote(arg))
  const script = `${assignments.join(' ')} ${parts.join(' ')}`
  return `sh -lc ${posixQuote(script)}`
}

function runLocalGit(cwd, args, options = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(options.env || {}) }
    let child
    try {
      child = spawn('git', ['-C', cwd, ...args], {
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: '', spawnError: error })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer
    const finish = (code, extra = {}) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ code, stdout, stderr, ...extra })
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(-1, { timedOut: true })
    }, options.timeoutMs || GIT_TIMEOUT_MS)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => finish(-1, { spawnError: error }))
    child.on('close', (code) => finish(code ?? -1))
  })
}

export async function runRemoteGit(target, options) {
  const result = await runSshCollect(target, remoteGitScript(target, options), {
    signal: options.signal,
    timeoutMs: options.timeoutMs || GIT_TIMEOUT_MS,
    maxOutputChars: 24000,
  })
  return {
    code: result.exitCode,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    output: result.output || '',
  }
}

function remoteInfoScript(target, remotePath) {
  if (target.isWindows) {
    const encoded = Buffer.from(String(remotePath), 'utf8').toString('base64')
    return windowsPowerShell([
      "$ErrorActionPreference = 'Continue'",
      `$dshDir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`,
      "if (-not (Test-Path -LiteralPath $dshDir -PathType Container)) { Write-Output 'DSH_GIT_NO_REPO'; exit 0 }",
      "$inside = @(& git -C $dshDir rev-parse --is-inside-work-tree 2>$null)[0]",
      "$insideCode = $LASTEXITCODE",
      "if ($insideCode -ne 0 -or ([string]$inside).Trim() -ne 'true') { Write-Output 'DSH_GIT_NO_REPO'; exit 0 }",
      "$top = @(& git -C $dshDir rev-parse --show-toplevel 2>$null)[0]",
      "Write-Output ('DSH_GIT_TOP=' + [string]$top)",
      "$branch = @(& git -C $dshDir symbolic-ref --short -q HEAD 2>$null)[0]",
      "Write-Output ('DSH_GIT_BRANCH=' + [string]$branch)",
      "$remotes = @(& git -C $dshDir remote -v 2>$null)",
      "foreach ($line in $remotes) { Write-Output ('DSH_GIT_REMOTE=' + [string]$line) }",
      "exit 0",
    ].join('\n'))
  }
  const script = [
    'set -e',
    `if [ ! -d ${posixQuote(remotePath)} ]; then echo DSH_GIT_NO_REPO; exit 0; fi`,
    `cd ${posixQuote(remotePath)} 2>/dev/null || { echo DSH_GIT_NO_REPO; exit 0; }`,
    'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo DSH_GIT_NO_REPO; exit 0; }',
    'printf "DSH_GIT_TOP=%s\\n" "$(git rev-parse --show-toplevel 2>/dev/null || true)"',
    'printf "DSH_GIT_BRANCH=%s\\n" "$(git symbolic-ref --short -q HEAD 2>/dev/null || true)"',
    "git remote -v 2>/dev/null | sed 's/^/DSH_GIT_REMOTE=/' || true",
  ].join('\n')
  return `sh -lc ${posixQuote(script)}`
}

async function readLocalGitInfo(localDir) {
  const top = await runLocalGit(localDir, ['rev-parse', '--show-toplevel'])
  if (top.code !== 0) return undefined
  if (!sameDirectory(top.stdout.trim(), localDir, process.platform === 'win32')) return undefined
  const branch = await runLocalGit(localDir, ['symbolic-ref', '--short', '-q', 'HEAD'])
  const remotes = await runLocalGit(localDir, ['remote', '-v'])
  if (remotes.code !== 0) return undefined
  return {
    branch: branch.code === 0 ? branch.stdout.trim() : '',
    remotes: parseGitRemotes(remotes.stdout),
  }
}

async function readRemoteGitInfo(target, remotePath) {
  let result
  try {
    result = await runSshCollect(target, remoteInfoScript(target, remotePath), {
      timeoutMs: GIT_INFO_TIMEOUT_MS,
      maxOutputChars: 16000,
    })
  } catch {
    return undefined
  }
  if (result.exitCode !== 0) return undefined
  const stdout = String(result.stdout || '')
  if (/^DSH_GIT_NO_REPO\s*$/m.test(stdout)) return undefined
  const topMatch = stdout.match(/^DSH_GIT_TOP=(.*)$/m)
  if (!topMatch) return undefined
  const top = topMatch[1].replace(/\r$/, '').trim()
  if (!top || !sameDirectory(top, remotePath, Boolean(target.isWindows))) return undefined
  const branchMatch = stdout.match(/^DSH_GIT_BRANCH=(.*)$/m)
  const branch = branchMatch ? branchMatch[1].replace(/\r$/, '').trim() : ''
  const remoteText = stdout.split(/\r?\n/)
    .filter((line) => line.startsWith('DSH_GIT_REMOTE='))
    .map((line) => line.slice('DSH_GIT_REMOTE='.length))
    .join('\n')
  return { branch, remotes: parseGitRemotes(remoteText) }
}

function remoteCanonicalMap(remotes) {
  const map = new Map()
  for (const remote of remotes || []) {
    const canonical = canonicalGitUrl(remote.url)
    if (canonical && !map.has(canonical)) map.set(canonical, remote.url)
  }
  return map
}

async function localInfoFor(localDir, cache) {
  if (!cache) return readLocalGitInfo(localDir)
  if (!cache.has(localDir)) cache.set(localDir, readLocalGitInfo(localDir))
  return cache.get(localDir)
}

/**
 * Resolve a shared repository. An explicit localDir is authoritative; when it
 * is absent, localDirs are tried in order and a candidate on the same branch
 * as the remote side wins over one on another branch.
 */
async function resolveSharedRepository({ localDir, localDirs, target, remotePath, cache }) {
  const explicit = typeof localDir === 'string' ? localDir.trim() : ''
  const candidates = []
  const seen = new Set()
  const add = (value) => {
    const dir = typeof value === 'string' ? value.trim() : ''
    if (!dir || seen.has(dir)) return
    seen.add(dir)
    candidates.push(dir)
  }
  if (explicit) add(explicit)
  else if (Array.isArray(localDirs)) {
    for (const candidate of localDirs) add(candidate)
  }
  const [remoteInfo, localInfos] = await Promise.all([
    readRemoteGitInfo(target, remotePath),
    Promise.all(candidates.map(async (dir) => ({
      dir,
      info: await localInfoFor(dir, cache).catch(() => undefined),
    }))),
  ])
  const base = {
    sameRepo: false,
    localBranch: '',
    remoteBranch: remoteInfo ? remoteInfo.branch : '',
  }
  if (!remoteInfo || candidates.length === 0) return base
  const remoteByCanonical = remoteCanonicalMap(remoteInfo.remotes)
  if (remoteByCanonical.size === 0) return base
  let best
  for (const { dir, info } of localInfos) {
    if (!info) continue
    let match
    for (const remote of info.remotes) {
      const canonical = canonicalGitUrl(remote.url)
      if (!canonical) continue
      const remoteUrl = remoteByCanonical.get(canonical)
      if (!remoteUrl) continue
      match = { canonical, localUrl: remote.url, remoteUrl }
      break
    }
    if (!match) continue
    const branchAligned = Boolean(info.branch) && info.branch === remoteInfo.branch
    const score = branchAligned ? 2 : 1
    if (!best || score > best.score) {
      best = { score, ...match, dir, info, branchAligned }
      if (score === 2) break
    }
  }
  if (!best) return base
  const localTrackingRemotes = []
  for (const remote of best.info.remotes) {
    if (canonicalGitUrl(remote.url) === best.canonical && !localTrackingRemotes.includes(remote.name)) {
      localTrackingRemotes.push(remote.name)
    }
  }
  const remoteTrackingRemotes = []
  for (const remote of remoteInfo.remotes) {
    if (canonicalGitUrl(remote.url) === best.canonical && !remoteTrackingRemotes.includes(remote.name)) {
      remoteTrackingRemotes.push(remote.name)
    }
  }
  return {
    sameRepo: true,
    canonical: best.canonical,
    localUrl: best.localUrl,
    remoteUrl: best.remoteUrl,
    localDir: best.dir,
    localBranch: best.info.branch,
    remoteBranch: remoteInfo.branch,
    localTrackingRemotes,
    remoteTrackingRemotes,
  }
}

/** Public detection for the project menu: never exposes remote URLs (userinfo may hold tokens). */
export async function detectSharedGitRepository({ localDir, localDirs, target, remotePath, cache }) {
  try {
    const info = await resolveSharedRepository({ localDir, localDirs, target, remotePath, cache })
    if (!info.sameRepo) return { sameRepo: false }
    return {
      sameRepo: true,
      localPath: info.localDir,
      localBranch: info.localBranch,
      remoteBranch: info.remoteBranch,
      branchAligned: Boolean(info.localBranch) && info.localBranch === info.remoteBranch,
    }
  } catch {
    return { sameRepo: false }
  }
}

function gitFailure(side, stage, result) {
  const raw = [result && result.stderr, result && result.stdout].filter(Boolean).join('\n').trim()
  const spawnCode = result && result.spawnError && result.spawnError.code
  if (spawnCode === 'ENOENT'
    || /(?:not recognized|command not found|git(?:\.exe)?:\s*not found)/i.test(raw)) {
    return Object.assign(
      new Error(`git is not installed or not on PATH on the ${side.kind === 'local' ? 'local machine' : 'remote server'}`),
      { code: 'GIT_NOT_FOUND' },
    )
  }
  if (result && result.timedOut) {
    return Object.assign(new Error(`git ${stage} timed out`), { code: 'TIMEOUT' })
  }
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const important = lines.filter((line) => /CONFLICT|fatal:|error:|rejected|denied|not found|would be overwritten/i.test(line))
  const detail = (important.length > 0 ? important.slice(0, 4) : lines.slice(-8)).join('\n').slice(0, 800)
  return Object.assign(
    new Error(`${stage} failed in the ${side.label}${detail ? `: ${detail}` : ''}`),
    { code: 'GIT_FAILED' },
  )
}

function localSide(localDir) {
  return {
    kind: 'local',
    label: 'local repository',
    run: (args, env) => runLocalGit(localDir, args, { env }),
  }
}

function remoteSide(target, remotePath) {
  return {
    kind: 'remote',
    label: 'remote repository',
    run: (args, env) => runRemoteGit(target, { cwd: remotePath, args, env }),
  }
}

async function fallbackIdentityEnv(side) {
  let check
  try {
    check = await side.run(['var', 'GIT_AUTHOR_IDENT'])
  } catch {
    return {}
  }
  return check.code === 0 ? {} : { ...FALLBACK_IDENTITY }
}

async function commitAll(side, message, env) {
  const add = await side.run(['add', '-A'])
  if (add.code !== 0) throw gitFailure(side, 'git add', add)
  const diff = await side.run(['diff', '--cached', '--quiet', '--exit-code'])
  if (diff.code === 0) {
    const head = await side.run(['rev-parse', '--verify', '-q', 'HEAD'])
    if (head.code === 0) return { committed: false }
    const empty = await side.run(['commit', '--no-gpg-sign', '--allow-empty', '-m', message], env)
    if (empty.code !== 0) throw gitFailure(side, 'git commit', empty)
    return { committed: true }
  }
  if (diff.code !== 1) throw gitFailure(side, 'git diff', diff)
  const commit = await side.run(['commit', '--no-gpg-sign', '-m', message], env)
  if (commit.code !== 0) throw gitFailure(side, 'git commit', commit)
  return { committed: true }
}

async function conflictPaths(side) {
  const result = await side.run(['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U'])
  if (result.code !== 0) throw gitFailure(side, 'git diff', result)
  return result.stdout.trim().split(/\r?\n/).filter(Boolean).slice(0, 4).join(', ')
}

function conflictError(side, paths) {
  return Object.assign(new Error(paths), {
    code: side.kind === 'local' ? 'GIT_CONFLICT_LOCAL' : 'GIT_CONFLICT_REMOTE',
  })
}

async function mergeSyncRef(side, branch, env) {
  const result = await side.run(
    ['merge', '--ff', '--no-edit', '--no-gpg-sign', '--allow-unrelated-histories', SYNC_REF], env,
  )
  if (result.code === 0) return
  const paths = await conflictPaths(side).catch(() => '')
  if (paths) {
    const abort = await side.run(['merge', '--abort'], env)
    if (abort.code !== 0) throw gitFailure(side, 'git merge --abort', abort)
    throw conflictError(side, paths)
  }
  throw gitFailure(side, `merge of ${branch}`, result)
}

// Retry a transient transport failure once. Never disable TLS verification or force a push.
export async function transferGit(side, args, env) {
  const result = await side.run(args, env)
  if (result.code === 0 || result.timedOut ||
      !/failed to receive handshake|connection reset by peer|could not resolve host|connection timed out|requested URL returned error: 50[234]/i.test(result.stderr)) {
    return result
  }
  await new Promise(resolve => setTimeout(resolve, 750))
  return side.run(args, env)
}

async function pushWithPullRetry(side, url, branch, env) {
  let result = await transferGit(side, ['push', url, `HEAD:refs/heads/${branch}`], env)
  if (result.code === 0) return
  const firstFailure = gitFailure(side, 'git push', result)
  // Only a rejected non-fast-forward push warrants a merge.
  if (!/non-fast-forward|fetch first|\[rejected\]|拒绝.*推送/i.test(result.stderr + result.stdout)) throw firstFailure
  const fetched = await transferGit(side, ['fetch', '--no-tags', url, `+refs/heads/${branch}:${SYNC_REF}`])
  if (fetched.code !== 0) throw gitFailure(side, 'git fetch', fetched)
  await mergeSyncRef(side, branch, env)
  result = await transferGit(side, ['push', url, `HEAD:refs/heads/${branch}`], env)
  if (result.code !== 0) throw gitFailure(side, 'git push', result)
}

async function checkBranch(side, branch) {
  const current = await side.run(['symbolic-ref', '--short', '-q', 'HEAD'])
  if (current.code !== 0) throw gitFailure(side, 'git branch check', current)
  if (current.stdout.trim() !== branch) {
    throw Object.assign(
      new Error(`branch changed while syncing: expected ${branch}`),
      { code: 'GIT_BRANCH_MISMATCH' },
    )
  }
}

async function syncEnd(side, url, branch, message) {
  await checkBranch(side, branch)
  const env = await fallbackIdentityEnv(side)
  const { committed } = await commitAll(side, message, env)
  await pushWithPullRetry(side, url, branch, env)
  return { committed }
}

async function finishEnd(side, url, branch) {
  const fetched = await transferGit(side, ['fetch', '--no-tags', url, `+refs/heads/${branch}:${SYNC_REF}`])
  if (fetched.code !== 0) throw gitFailure(side, 'git fetch', fetched)
  await checkBranch(side, branch)
  const merge = await side.run(['merge', '--ff-only', SYNC_REF])
  if (merge.code !== 0) throw gitFailure(side, 'git merge --ff-only', merge)
  const ref = await side.run(['rev-parse', '--verify', SYNC_REF])
  if (ref.code !== 0) throw gitFailure(side, 'git rev-parse', ref)
  return ref.stdout.trim()
}

/** Keep `git status` accurate: refresh the tracking refs of matching remotes. */
async function updateTrackingRefs(side, remotes, branch, sha) {
  if (!Array.isArray(remotes) || remotes.length === 0 || !branch) return
  for (const name of remotes) {
    if (!name) continue
    const result = await side.run(['update-ref', `refs/remotes/${name}/${branch}`, sha])
    if (result.code !== 0) throw gitFailure(side, 'git update-ref', result)
  }
}

/**
 * Synchronize both working directories through their shared repository:
 * commit the remote side and push it, commit the local side and merge/push it,
 * then fast-forward both sides to the merged commit. Merge conflicts abort
 * and are reported; nothing is force-pushed or deleted.
 */
export async function syncSharedGitWorkspace({ localDir, target, remotePath }) {
  const info = await resolveSharedRepository({ localDir, target, remotePath })
  if (!info.sameRepo) {
    throw Object.assign(
      new Error('the local and remote directories are not clones of the same Git repository'),
      { code: 'GIT_NOT_SAME_REPOSITORY' },
    )
  }
  if (!info.localBranch || !info.remoteBranch) {
    throw Object.assign(
      new Error('both the local and remote repositories must have a checked-out branch'),
      { code: 'GIT_BRANCH_UNKNOWN' },
    )
  }
  if (info.localBranch !== info.remoteBranch) {
    throw Object.assign(
      new Error(`local branch ${info.localBranch} and remote branch ${info.remoteBranch} differ; switch both workspaces to the same branch`),
      { code: 'GIT_BRANCH_MISMATCH' },
    )
  }
  return syncGitSides(localSide(localDir), remoteSide(target, remotePath), info)
}

async function remainingChanges(side, branch, sha) {
  const status = await side.run(['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=none'])
  if (status.code !== 0) throw gitFailure(side, 'git status', status)
  const lines = status.stdout.split(/\r?\n/)
  if (!lines.includes(`# branch.head ${branch}`)) {
    throw Object.assign(new Error(`branch changed in the ${side.label}`), { code: 'GIT_BRANCH_MISMATCH' })
  }
  const paths = lines.filter(line => line && !line.startsWith('# ')).slice(0, 4)
  if (paths.length) return `${side.label}: ${paths.join('\n').slice(0, 800)}`
  if (!lines.includes(`# branch.oid ${sha}`)) return `${side.label}: HEAD differs from the shared branch`
  return ''
}

export async function syncGitSides(local, remote, info) {
  const branch = info.localBranch
  const result = { ok: true, branch, remoteCommitted: false, localCommitted: false }
  // A writer may have changed either checkout since git add. Bound retries
  // so a continuously generated file cannot keep the sync running forever.
  let pending
  for (let attempt = 0; attempt < 2; attempt++) {
    // Never stage unresolved files left by a previous manual merge.
    await Promise.all([local, remote].map(async side => {
      const paths = await conflictPaths(side)
      if (paths) throw conflictError(side, paths)
    }))
    const remoteResult = await syncEnd(remote, info.remoteUrl, branch, 'dsh-remote-codex: sync remote changes')
    const localResult = await syncEnd(local, info.localUrl, branch, 'dsh-remote-codex: sync local changes')
    result.remoteCommitted ||= remoteResult.committed
    result.localCommitted ||= localResult.committed
    const [localSha, remoteSha] = await Promise.all([
      finishEnd(local, info.localUrl, branch),
      finishEnd(remote, info.remoteUrl, branch),
    ])
    if (localSha !== remoteSha) {
      pending = 'shared branch moved during sync'
      continue
    }
    await Promise.all([
      updateTrackingRefs(local, info.localTrackingRemotes, branch, localSha),
      updateTrackingRefs(remote, info.remoteTrackingRemotes, branch, remoteSha),
    ])
    const changes = await Promise.all([
      remainingChanges(local, branch, localSha),
      remainingChanges(remote, branch, remoteSha),
    ])
    pending = changes.filter(Boolean).join('\n')
    if (!pending) return result
  }
  throw Object.assign(new Error(`Git sync incomplete: ${pending}`), { code: 'GIT_SYNC_INCOMPLETE' })
}
