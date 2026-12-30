// @local/dsh-remote-codex/local-projects
// Add a local DSH project to a Codex server: copy the local directory to the
// server over SSH, register the remote directory as a Codex project, and make
// a nested project workspace under that server. The remote Codex works on the
// server copy; push/pull can repeat the file transfer manually.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { createSshAuth, cmdQuote, posixQuote, runSshCollect, sshArguments } from '../remote/remote-ssh.js'
import { parseCodexProjects, readRemoteCodexConfig } from '../remote/remote-projects.js'
import { detectSharedGitRepository, syncSharedGitWorkspace } from './git-sync.js'
import {
  findServer,
  listLocalProjectMetas,
  listProjectMetas,
  normalizeComparePath,
  projectDirName,
  readServerPassword,
  serverWorkspaceDir,
  syncCodexWorkspaces,
  workspaceRoot,
  writeWorkspaceMeta,
} from '../server/server-config.js'

const SYNC_TIMEOUT_MS = 30 * 60 * 1000
const CHECK_TIMEOUT_MS = 30 * 1000
const CONFIG_TIMEOUT_MS = 15 * 1000

function envPassword() {
  return process.env.DSH_REMOTE_CODEX_PASSWORD || process.env.TENCENT_CLOUD_PASSWORD || ''
}

function trimTrailing(value) {
  return String(value || '').trim().replace(/[\\/]+$/, '')
}

function basenameAny(value) {
  const trimmed = trimTrailing(value)
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || ''
}

function remoteIsWindows(server) {
  return /^[A-Za-z]:[\\/]/.test(server.remotePath || '')
}

function windowsPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
}

function posixShell(script) {
  return `sh -lc ${posixQuote(script)}`
}

function tomlBasicString(value) {
  let out = '"'
  for (const ch of String(value)) {
    const code = ch.codePointAt(0)
    if (ch === '\\') out += '\\\\'
    else if (ch === '"') out += '\\"'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (code < 0x20) out += '\\u' + code.toString(16).padStart(4, '0')
    else out += ch
  }
  return out + '"'
}

/** Build an SSH target from one configured server and a chosen remote path. */
export async function remoteTargetForServer(ctx, server, remotePath) {
  const password = (await readServerPassword(ctx, server.id)) || envPassword()
  const path = typeof remotePath === 'string' && remotePath.trim()
    ? remotePath.trim()
    : String(server.remotePath || '')
  return {
    host: server.host,
    port: server.port || 22,
    username: server.username,
    password,
    privateKeyPath: server.privateKeyPath,
    passphrase: '',
    useAgent: false,
    sshBinary: '',
    sshOptions: [],
    remotePath: path,
    command: '',
    timeoutMs: SYNC_TIMEOUT_MS,
    source: 'server',
    serverId: server.id,
    isWindows: /^[A-Za-z]:[\\/]/.test(path),
  }
}

/** Absolute local directory that can be uploaded; filesystem roots are refused. */
export function canonicalLocalDirectory(value) {
  const raw = String(value ?? '').trim()
  if (!raw) throw Object.assign(new Error('local project folder is required'), { code: 'LOCAL_PATH_REQUIRED' })
  let real
  try { real = realpathSync(raw) } catch {
    throw Object.assign(new Error(`local project folder does not exist: ${raw}`), { code: 'LOCAL_PATH_MISSING' })
  }
  let stat
  try { stat = statSync(real) } catch {
    throw Object.assign(new Error(`local project folder cannot be read: ${raw}`), { code: 'LOCAL_PATH_UNREADABLE' })
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`local project path is not a directory: ${raw}`), { code: 'LOCAL_PATH_NOT_DIRECTORY' })
  }
  if (real === parse(real).root) {
    throw Object.assign(new Error('local project folder must not be a filesystem root'), { code: 'LOCAL_PATH_ROOT' })
  }
  return real
}

/** Validate that a remote project directory is an absolute child of the server root. */
export function validateRemoteProjectPath(server, value) {
  const root = trimTrailing(server.remotePath)
  const target = trimTrailing(value)
  if (!root) throw Object.assign(new Error('server has no remote directory'), { code: 'REMOTE_ROOT_REQUIRED' })
  const isWindows = remoteIsWindows(server)
  if (isWindows) {
    if (!/^[A-Za-z]:[\\/]/.test(target)) {
      throw Object.assign(new Error(`remote project directory must be an absolute Windows path: ${target}`), { code: 'REMOTE_PATH_INVALID' })
    }
    if (/[\u0000-\u001f"%;]/.test(target)) {
      throw Object.assign(new Error('remote project directory contains unsupported characters'), { code: 'REMOTE_PATH_INVALID' })
    }
  } else if (!target.startsWith('/')) {
    throw Object.assign(new Error(`remote project directory must be an absolute path: ${target}`), { code: 'REMOTE_PATH_INVALID' })
  }
  if (target.split(/[\\/]+/).some((part) => part === '..')) {
    throw Object.assign(new Error('remote project directory must not contain ..'), { code: 'REMOTE_PATH_INVALID' })
  }
  const normalize = (value) => {
    const slashes = value.replace(/\\/g, '/').replace(/\/+$/, '')
    return isWindows ? slashes.toLowerCase() : slashes
  }
  const rootNorm = normalize(root)
  const targetNorm = normalize(target)
  if (!targetNorm || targetNorm === rootNorm || !targetNorm.startsWith(rootNorm + '/')) {
    throw Object.assign(new Error(`remote project directory must be under ${root}`), { code: 'REMOTE_PATH_OUTSIDE_ROOT' })
  }
  return target
}

export function defaultRemoteProjectPath(server, localPath) {
  const root = trimTrailing(server.remotePath)
  const name = basenameAny(localPath)
  if (!root) return name
  const joiner = remoteIsWindows(server) || root.includes('\\') ? '\\' : '/'
  return root + joiner + name
}

async function remotePathState(target, remotePath) {
  const script = target.isWindows
    ? windowsPowerShell([
        "$ErrorActionPreference='Stop'",
        `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(remotePath, 'utf8').toString('base64')}'))`,
        'if (Test-Path -LiteralPath $p -PathType Container) {',
        '  $items = @(Get-ChildItem -LiteralPath $p -Force | Select-Object -First 1)',
        '  Write-Output ("EXISTS=" + $items.Count)',
        '} else { Write-Output "MISSING" }',
      ].join('\n'))
    : posixShell(`p=${posixQuote(remotePath)}; if [ -d "$p" ]; then if [ -r "$p" ] && [ -x "$p" ]; then n=$(ls -A "$p" | wc -l); echo "EXISTS=$n"; else echo UNREADABLE; fi; else echo MISSING; fi`)
  const result = await runSshCollect(target, script, { timeoutMs: CHECK_TIMEOUT_MS, maxOutputChars: 4000 })
  if (result.exitCode !== 0) {
    const detail = String(result.stderr || result.output || '').trim().slice(0, 400)
    throw new Error(`remote directory check failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`)
  }
  const exists = result.stdout.match(/^EXISTS=(\d+)\s*$/m)
  if (exists) return { exists: true, empty: Number(exists[1]) === 0 }
  if (/^MISSING\s*$/m.test(result.stdout)) return { exists: false, empty: true }
  throw new Error(`remote directory check returned an unexpected result${result.stdout ? `: ${result.stdout.trim().slice(0, 200)}` : ''}`)
}

async function ensureRemoteDirectory(target, remotePath) {
  const script = target.isWindows
    ? windowsPowerShell([
        "$ErrorActionPreference='Stop'",
        `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(remotePath, 'utf8').toString('base64')}'))`,
        'New-Item -ItemType Directory -Force -Path $p | Out-Null',
        'if (-not (Test-Path -LiteralPath $p -PathType Container)) { throw "cannot create remote directory" }',
        "Write-Output 'OK'",
      ].join('\n'))
    : posixShell(`mkdir -p ${posixQuote(remotePath)} && echo OK`)
  const result = await runSshCollect(target, script, { timeoutMs: CHECK_TIMEOUT_MS, maxOutputChars: 4000 })
  if (result.exitCode !== 0 || !/OK/.test(result.stdout)) {
    const detail = String(result.stderr || result.output || '').trim().slice(0, 400)
    throw new Error(`cannot create remote directory${detail ? `: ${detail}` : ''}`)
  }
}

async function ensureRemoteCodexProject(target, remotePath) {
  const raw = await readRemoteCodexConfig(target)
  const registered = parseCodexProjects(raw)
    .some((project) => normalizeComparePath(project.path) === normalizeComparePath(remotePath))
  if (registered) return { added: false }
  const entry = `[projects.${tomlBasicString(remotePath)}]\ntrust_level = "trusted"`
  const script = target.isWindows
    ? windowsPowerShell([
        "$ErrorActionPreference='Stop'",
        "$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }",
        "$file = Join-Path $codexHome 'config.toml'",
        '$dir = Split-Path -Parent $file',
        'if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
        `$entry = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(entry, 'utf8').toString('base64')}'))`,
        "$raw = ''",
        'if (Test-Path -LiteralPath $file) { $raw = [IO.File]::ReadAllText($file) }',
        'if ($raw.Length -gt 0) { $raw = $raw.TrimEnd() + "`r`n`r`n" }',
        '  $raw += $entry + "`r`n"',
        '[IO.File]::WriteAllText($file, $raw, [Text.UTF8Encoding]::new($false))',
        "Write-Output 'ADDED'",
      ].join('\n'))
    : posixShell(`codexHome="${'${CODEX_HOME:-$HOME/.codex}'}"; mkdir -p "$codexHome"; printf '\\n%s\\n' ${posixQuote(entry)} >> "$codexHome/config.toml"`)
  const result = await runSshCollect(target, script, { timeoutMs: CONFIG_TIMEOUT_MS, maxOutputChars: 4000 })
  if (result.exitCode !== 0) {
    const detail = String(result.stderr || result.output || '').trim().slice(0, 400)
    throw new Error(`cannot update remote Codex config (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`)
  }
  return { added: true }
}

function localTarCommand() {
  if (process.platform !== 'win32') return 'tar'
  const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  return existsSync(systemTar) ? systemTar : 'tar'
}

function waitForChild(child) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    child.on('close', (code, signal) => finish({ code: code ?? -1, signal }))
    child.on('error', (error) => finish({ code: -1, error }))
  })
}

/**
 * Pipe a local tar stream into an SSH command (upload) or pipe the remote
 * tar stream into a local extraction (download).
 */
async function runTarPipeline({ target, localDir, remoteScript, direction, timeoutMs = SYNC_TIMEOUT_MS }) {
  const auth = await createSshAuth(target)
  const ssh = spawn(target.sshBinary || 'ssh', sshArguments(target, remoteScript), {
    windowsHide: true,
    env: auth.env,
    stdio: direction === 'upload' ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
  })
  const tar = spawn(localTarCommand(), direction === 'upload'
    ? ['-cf', '-', '-C', localDir, '.']
    : ['-xf', '-', '-C', localDir], {
    windowsHide: true,
    stdio: direction === 'upload' ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'ignore', 'pipe'],
  })

  let stderr = ''
  const append = (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-16000) }
  if (ssh.stderr) ssh.stderr.on('data', append)
  if (tar.stderr) tar.stderr.on('data', append)
  if (direction === 'upload') {
    if (ssh.stdout) ssh.stdout.resume()
    if (tar.stdout && ssh.stdin) tar.stdout.pipe(ssh.stdin)
  } else {
    if (ssh.stdout && tar.stdin) ssh.stdout.pipe(tar.stdin)
  }
  if (ssh.stdin) ssh.stdin.on('error', () => {})
  if (tar.stdin) tar.stdin.on('error', () => {})
  if (tar.stdout) tar.stdout.on('error', () => {})
  if (ssh.stdout) ssh.stdout.on('error', () => {})

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { ssh.kill() } catch {}
    try { tar.kill() } catch {}
  }, Math.max(1000, timeoutMs))

  try {
    const [sshResult, tarResult] = await Promise.all([waitForChild(ssh), waitForChild(tar)])
    if (sshResult.error) throw new Error(`Cannot start SSH client: ${sshResult.error.message}`)
    if (tarResult.error) throw new Error(`Cannot start local tar: ${tarResult.error.message}`)
    if (timedOut) throw Object.assign(new Error('project file transfer timed out'), { code: 'TIMEOUT' })
    if (tarResult.code !== 0) {
      const detail = stderr.trim().slice(-1000)
      throw new Error(`local tar failed (exit ${tarResult.code})${detail ? `: ${detail}` : ''}`)
    }
    if (sshResult.code !== 0) {
      const detail = stderr.trim().slice(-1000)
      throw new Error(`remote tar failed (exit ${sshResult.code})${detail ? `: ${detail}` : ''}`)
    }
    return { ok: true }
  } finally {
    clearTimeout(timer)
    await auth.cleanup()
  }
}

export async function uploadDirectory(target, localDir, remotePath, options = {}) {
  await ensureRemoteDirectory(target, remotePath)
  const remoteScript = target.isWindows
    ? `cd /d ${cmdQuote(remotePath)} && tar -xf -`
    : `cd ${posixQuote(remotePath)} && tar -xf -`
  return runTarPipeline({
    target,
    localDir,
    remoteScript,
    direction: 'upload',
    timeoutMs: options.timeoutMs || SYNC_TIMEOUT_MS,
  })
}

export async function downloadDirectory(target, remotePath, localDir, options = {}) {
  mkdirSync(localDir, { recursive: true })
  const remoteScript = target.isWindows
    ? `cd /d ${cmdQuote(remotePath)} && tar -cf - .`
    : `cd ${posixQuote(remotePath)} && tar -cf - .`
  return runTarPipeline({
    target,
    localDir,
    remoteScript,
    direction: 'download',
    timeoutMs: options.timeoutMs || SYNC_TIMEOUT_MS,
  })
}

function mappingFor(server, localPath, remotePath) {
  const metas = listLocalProjectMetas(serverWorkspaceDir(server))
  const localNorm = normalizeComparePath(localPath)
  const remoteNorm = normalizeComparePath(remotePath)
  const sameLocal = metas.find((meta) => normalizeComparePath(meta.localPath) === localNorm)
  const sameRemote = metas.find((meta) => normalizeComparePath(meta.path) === remoteNorm)
  return { metas, sameLocal, sameRemote }
}

function requireServer(ctx, serverId) {
  if (typeof serverId !== 'string' || !serverId) throw Object.assign(new Error('serverId is required'), { code: 'SERVER_REQUIRED' })
  const server = findServer(ctx, serverId)
  if (!server) throw Object.assign(new Error('server not found'), { code: 'SERVER_NOT_FOUND' })
  if (!server.host) throw Object.assign(new Error('server has no host'), { code: 'SERVER_HOST_REQUIRED' })
  if (!server.remotePath) throw Object.assign(new Error('server has no remote directory'), { code: 'REMOTE_ROOT_REQUIRED' })
  return server
}

/**
 * Check whether a local folder can be added under a server. Returns the remote
 * directory state so the dialog can ask before merging into an existing folder.
 */
export async function checkLocalProject(ctx, input) {
  const server = requireServer(ctx, input && input.serverId)
  const localDir = canonicalLocalDirectory(input && input.localPath)
  const remotePath = validateRemoteProjectPath(
    server,
    input && typeof input.remotePath === 'string' && input.remotePath.trim()
      ? input.remotePath.trim()
      : defaultRemoteProjectPath(server, localDir),
  )
  const target = await remoteTargetForServer(ctx, server, remotePath)
  const state = await remotePathState(target, remotePath)
  const raw = await readRemoteCodexConfig(target)
  const registered = parseCodexProjects(raw)
    .some((project) => normalizeComparePath(project.path) === normalizeComparePath(remotePath))
  const { sameLocal, sameRemote } = mappingFor(server, localDir, remotePath)
  return {
    ok: true,
    serverId: server.id,
    serverName: server.name || server.host,
    localPath: localDir,
    name: basenameAny(localDir),
    remotePath,
    remoteDefault: defaultRemoteProjectPath(server, localDir),
    remoteExists: state.exists,
    remoteEmpty: state.empty,
    registered,
    ...(sameLocal ? { existing: { ...sameLocal } } : {}),
    ...(sameRemote && normalizeComparePath(sameRemote.localPath) !== normalizeComparePath(localDir)
      ? { conflict: { ...sameRemote } }
      : {}),
  }
}

/** Add (or refresh) one local project under a server. */
export async function addLocalProject(ctx, input) {
  const server = requireServer(ctx, input && input.serverId)
  const localDir = canonicalLocalDirectory(input && input.localPath)
  const remotePath = validateRemoteProjectPath(
    server,
    input && typeof input.remotePath === 'string' && input.remotePath.trim()
      ? input.remotePath.trim()
      : defaultRemoteProjectPath(server, localDir),
  )
  const upload = input && input.upload === false ? false : true
  const overwrite = Boolean(input && input.overwrite)
  const target = await remoteTargetForServer(ctx, server, remotePath)
  const { sameLocal, sameRemote } = mappingFor(server, localDir, remotePath)
  if (sameLocal && normalizeComparePath(sameLocal.path) !== normalizeComparePath(remotePath)) {
    throw Object.assign(
      new Error(`local project is already added to this server at ${sameLocal.path}`),
      { code: 'LOCAL_PROJECT_ALREADY_ADDED' },
    )
  }
  if (sameRemote && normalizeComparePath(sameRemote.localPath) !== normalizeComparePath(localDir)) {
    throw Object.assign(
      new Error(`remote directory is already mapped to local project ${sameRemote.localPath}`),
      { code: 'REMOTE_PROJECT_CONFLICT' },
    )
  }
  const state = await remotePathState(target, remotePath)
  const allowedExisting = overwrite || Boolean(sameLocal)
  if (state.exists && !state.empty && !allowedExisting) {
    throw Object.assign(
      new Error(`remote directory already exists and is not empty: ${remotePath}`),
      { code: 'REMOTE_EXISTS' },
    )
  }
  if (!upload && !state.exists) {
    throw Object.assign(
      new Error(`remote directory does not exist: ${remotePath}`),
      { code: 'REMOTE_DIRECTORY_MISSING' },
    )
  }
  if (upload) await uploadDirectory(target, localDir, remotePath)
  await ensureRemoteCodexProject(target, remotePath)

  const dir = join(serverWorkspaceDir(server), projectDirName(remotePath))
  writeWorkspaceMeta(dir, server, { path: remotePath, name: basenameAny(localDir), localPath: localDir })
  await syncCodexWorkspaces(ctx, [server])
  let workspaceId
  try {
    const registry = ctx.get?.('workspaceRegistry')
    const workspace = typeof registry?.resolveByPath === 'function' ? await registry.resolveByPath(dir) : undefined
    workspaceId = workspace && workspace.id ? workspace.id : undefined
  } catch {}
  return {
    ok: true,
    serverId: server.id,
    serverName: server.name || server.host,
    name: basenameAny(localDir),
    localPath: localDir,
    remotePath,
    workspacePath: dir,
    git: await detectSharedGitRepository({ localDir, target, remotePath }),
    ...(workspaceId ? { workspaceId } : {}),
  }
}

/**
 * Push or pull the files of a project previously added from a local folder.
 * @param {'upload'|'download'} direction
 */
export async function syncLocalProject(ctx, input) {
  const server = requireServer(ctx, input && input.serverId)
  const direction = input && input.direction === 'download' ? 'download' : 'upload'
  const remotePath = validateRemoteProjectPath(
    server,
    input && typeof input.remotePath === 'string' ? input.remotePath : '',
  )
  const localPath = String(input && input.localPath ? input.localPath : '').trim()
  const { sameLocal, sameRemote } = mappingFor(server, localPath, remotePath)
  const mapping = sameLocal && sameRemote ? sameLocal : undefined
  if (!mapping) {
    throw Object.assign(
      new Error('this project was not added from a local folder'),
      { code: 'LOCAL_PROJECT_NOT_FOUND' },
    )
  }
  const target = await remoteTargetForServer(ctx, server, remotePath)
  if (direction === 'upload') {
    const localDir = canonicalLocalDirectory(mapping.localPath)
    await uploadDirectory(target, localDir, remotePath)
    await ensureRemoteCodexProject(target, remotePath)
    return { ok: true, direction, localPath: localDir, remotePath }
  }
  const state = await remotePathState(target, remotePath)
  if (!state.exists) {
    throw Object.assign(new Error(`remote directory does not exist: ${remotePath}`), { code: 'REMOTE_DIRECTORY_MISSING' })
  }
  const localDir = String(mapping.localPath || '')
  if (!localDir) throw Object.assign(new Error('local project folder is missing'), { code: 'LOCAL_PATH_REQUIRED' })
  await downloadDirectory(target, remotePath, localDir)
  return { ok: true, direction, localPath: localDir, remotePath }
}

/**
 * Synchronize a local project and its remote directory through the Git
 * repository they are both clones of. Both sides commit their changes, merge
 * the shared branch and push, then the remote working tree catches up.
 */
export async function syncLocalProjectViaGit(ctx, input) {
  const server = requireServer(ctx, input && input.serverId)
  const remotePath = validateRemoteProjectPath(
    server,
    input && typeof input.remotePath === 'string' ? input.remotePath : '',
  )
  let localPath = String(input && input.localPath ? input.localPath : '').trim()
  if (!localPath) {
    const { sameRemote } = mappingFor(server, '', remotePath)
    if (!sameRemote || !sameRemote.localPath) {
      throw Object.assign(
        new Error('a local Git workspace is required for this project'),
        { code: 'LOCAL_PATH_REQUIRED' },
      )
    }
    localPath = sameRemote.localPath
  }
  const localDir = canonicalLocalDirectory(localPath)
  const target = await remoteTargetForServer(ctx, server, remotePath)
  const result = await syncSharedGitWorkspace({ localDir, target, remotePath })
  return {
    ok: true,
    localPath: localDir,
    remotePath,
    ...(result.branch ? { branch: result.branch } : {}),
    ...(typeof result.localCommitted === 'boolean' ? { localCommitted: result.localCommitted } : {}),
    ...(typeof result.remoteCommitted === 'boolean' ? { remoteCommitted: result.remoteCommitted } : {}),
  }
}

function isUnderRoot(path, root) {
  const key = normalizeComparePath(path)
  const rootKey = normalizeComparePath(root)
  return Boolean(key) && (key === rootKey || key.startsWith(rootKey + '/'))
}

/**
 * Local directories that can be a clone of a Codex project: DSH local
 * workspace directories, folders already mapped by local projects, and
 * same-named siblings under their parent directories. The plugin's own
 * placeholder workspaces are excluded.
 */
function localGitDiscovery(ctx, servers) {
  const registry = ctx.get?.('workspaceRegistry')
  const dirs = new Set()
  const roots = new Set()
  const addDir = (value) => {
    const path = typeof value === 'string' ? value.trim() : ''
    if (!path || isUnderRoot(path, workspaceRoot())) return
    dirs.add(path)
    const parent = dirname(path)
    if (parent && parent !== path && parse(parent).root !== parent) roots.add(parent)
  }
  try {
    const workspaces = typeof registry?.list === 'function' ? registry.list() : []
    for (const workspace of workspaces) {
      const environment = registry.environments?.get?.(workspace.defaultEnvironmentId)
      for (const resource of environment?.resources || []) {
        if (resource?.kind === 'dir') addDir(resource.path)
      }
    }
  } catch {}
  for (const server of servers || []) {
    if (!server || !server.id) continue
    for (const meta of listLocalProjectMetas(serverWorkspaceDir(server))) {
      addDir(meta.localPath)
    }
  }
  return { dirs: [...dirs], roots: [...roots] }
}

function localGitCandidates(discovery, remotePath) {
  const candidates = [...discovery.dirs]
  const name = basenameAny(remotePath)
  if (name) {
    for (const root of discovery.roots) candidates.push(join(root, name))
  }
  return candidates
}

/**
 * Codex project workspaces that were not added from a local folder but have a
 * local Git clone of the same repository. The returned entries let the project
 * menu offer Git sync and tell it which local directory to use.
 */
export async function listProjectGitBindings(ctx, servers) {
  const registry = ctx.get?.('workspaceRegistry')
  const discovery = localGitDiscovery(ctx, servers)
  const cache = new Map()
  const result = []
  for (const server of servers || []) {
    if (!server || !server.id) continue
    const metas = listProjectMetas(serverWorkspaceDir(server)).filter((meta) => !meta.localPath)
    const items = await Promise.all(metas.map(async (meta) => {
      let target
      try {
        target = await remoteTargetForServer(ctx, server, meta.path)
      } catch {
        return undefined
      }
      const git = await detectSharedGitRepository({
        localDirs: localGitCandidates(discovery, meta.path),
        target,
        remotePath: meta.path,
        cache,
      })
      if (!git.sameRepo || !git.localPath) return undefined
      let workspaceId
      try {
        const workspace = typeof registry?.resolveByPath === 'function'
          ? await registry.resolveByPath(meta.dir)
          : undefined
        workspaceId = workspace && workspace.id ? workspace.id : undefined
      } catch {}
      return {
        serverId: server.id,
        serverName: server.name || server.host,
        name: meta.name || basenameAny(meta.path),
        localPath: git.localPath,
        remotePath: meta.path,
        workspacePath: meta.dir,
        git,
        ...(workspaceId ? { workspaceId } : {}),
      }
    }))
    result.push(...items.filter(Boolean))
  }
  return result
}

/** List every local project added under one of the configured servers. */
export async function listLocalProjects(ctx, servers) {
  const registry = ctx.get?.('workspaceRegistry')
  const result = []
  for (const server of servers || []) {
    if (!server || !server.id) continue
    const entries = listLocalProjectMetas(serverWorkspaceDir(server))
    const items = await Promise.all(entries.map(async (meta) => {
      let workspaceId
      try {
        const workspace = typeof registry?.resolveByPath === 'function' ? await registry.resolveByPath(meta.dir) : undefined
        workspaceId = workspace && workspace.id ? workspace.id : undefined
      } catch {}
      let git = { sameRepo: false }
      try {
        const target = await remoteTargetForServer(ctx, server, meta.path)
        git = await detectSharedGitRepository({
          localDir: meta.localPath,
          target,
          remotePath: meta.path,
        })
      } catch {}
      return {
        serverId: server.id,
        serverName: server.name || server.host,
        name: meta.name || basenameAny(meta.localPath),
        localPath: meta.localPath,
        remotePath: meta.path,
        workspacePath: meta.dir,
        git,
        ...(workspaceId ? { workspaceId } : {}),
      }
    }))
    result.push(...items)
  }
  return result
}

export { basenameAny, trimTrailing }
