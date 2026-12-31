// @local/dsh-remote-codex/local-projects
// Local workspaces use the native DSH registry. Remote projects reference existing SSH directories.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, parse } from 'node:path'
import { createSshAuth, ensureHostKey, cmdQuote, posixQuote, runSshCollect, sshArguments } from '../remote/remote-ssh.js'
import { resolveRemoteHome } from '../remote/remote-home.js'
import { detectSharedGitRepository, syncSharedGitWorkspace } from './git-sync.js'
import { readMapping, registerMapping } from './live-mapping.js'
import { resolveMappingAccess } from './mapping-access.js'
import {
  bindSidebarWorkspace,
  findServer,
  listLocalProjectMetas,
  listProjectMetas,
  normalizeComparePath,
  projectDirName,
  readServerPassword,
  serverWorkspaceDir,
  readCodexWorkspaceMeta,
  workspaceRoot,
  writeWorkspaceMeta,
} from '../server/server-config.js'

const SYNC_TIMEOUT_MS = 30 * 60 * 1000
const CHECK_TIMEOUT_MS = 30 * 1000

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

function isWindowsRemotePath(value) {
  return /^[A-Za-z]:[\\/]/.test(value || '')
}

function windowsPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
}

function posixShell(script) {
  return `sh -lc ${posixQuote(script)}`
}

/** Build an SSH target from one configured server and a chosen remote path. */
export async function remoteTargetForServer(ctx, server, remotePath, run = runSshCollect) {
  const password = (await readServerPassword(ctx, server.id)) || envPassword()
  const path = typeof remotePath === 'string' && remotePath.trim()
    ? remotePath.trim()
    : String(server.remotePath || '')
  const target = {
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
  if (!target.remotePath) {
    const home = await resolveRemoteHome(target, run)
    if (home) {
      target.remotePath = home.path
      target.isWindows = home.isWindows
    }
  }
  return target
}

/** Absolute local directory for the native workspace registry; filesystem roots are refused. */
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
  const configuredRoot = typeof server?.remotePath === 'string' ? server.remotePath.trim() : ''
  const root = trimTrailing(configuredRoot)
  const target = trimTrailing(value)
  if (/[\\/]\.dsh-map-[^\\/]+(?:[\\/]|$)/i.test(target)) throw new Error('Use the original mapped workspace.')
  const bounded = Boolean(configuredRoot)
  const isWindows = bounded ? isWindowsRemotePath(configuredRoot) : isWindowsRemotePath(target)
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
  if (/[\x00-\x1f]/.test(target) || /[\\/]{2}/.test(target) || (!isWindows && target.includes('\\')) ||
      target.split(/[\\/]+/).some(part => part === '..' || part === '.' || (isWindows && /[. ]$/.test(part)))) {
    throw Object.assign(new Error('invalid remote project directory'), { code: 'REMOTE_PATH_INVALID' })
  }
  if (!bounded) return target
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

export async function remotePathState(target, remotePath, root, run = runSshCollect) {
  const bounded = typeof root === 'string' && (root.length > 0 || root === '/')
  const decode = value => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(String(value), 'utf8').toString('base64')}'))`
  const script = target.isWindows
    ? windowsPowerShell(bounded ? [
        "$ErrorActionPreference='Stop'",
        `$p = ${decode(remotePath)}`,
        'if (Test-Path -LiteralPath $p -PathType Container) {',
        `  $root = ${decode(root)}`,
        '  $base = (Get-Item -Force -LiteralPath $root).FullName',
        '  $dir = Get-Item -Force -LiteralPath $p',
        '  while ($dir -and $dir.FullName -ne $base) {',
        '    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Directory link not supported" }',
        '    $dir = $dir.Parent',
        '  }',
        '  if (!$dir) { throw "Folder outside server root" }',
        '  Write-Output "EXISTS"',
        '} else { Write-Output "MISSING" }',
      ].join('\n') : [
        "$ErrorActionPreference='Stop'",
        `$p = ${decode(remotePath)}`,
        'if (Test-Path -LiteralPath $p -PathType Container) { Write-Output "EXISTS" } else { Write-Output "MISSING" }',
      ].join('\n'))
    : bounded ? posixShell(`p=${posixQuote(remotePath)}
      if [ ! -d "$p" ]; then echo MISSING; exit 0; fi
      base=$(cd ${posixQuote(root)} && pwd -P) || exit 1
      actual=$(cd "$p" && pwd -P) || exit 1
      [ -r "$p" ] && [ "$actual" != "$base" ] || exit 1
      case "$actual" in "${'${base%/}'}"/*) echo EXISTS ;; *) exit 1 ;; esac`)
      : posixShell(`p=${posixQuote(remotePath)}
      if [ ! -d "$p" ]; then echo MISSING; exit 0; fi
      [ -r "$p" ] || exit 1
      echo EXISTS`)
  const result = await run(target, script, { timeoutMs: CHECK_TIMEOUT_MS, maxOutputChars: 4000 })
  if (result.exitCode !== 0) {
    const detail = String(result.stderr || result.output || '').trim().slice(0, 400)
    throw new Error(`remote directory check failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`)
  }
  if (/^EXISTS\s*$/m.test(result.stdout)) return { exists: true }
  if (/^MISSING\s*$/m.test(result.stdout)) return { exists: false }
  throw new Error(`remote directory check returned an unexpected result${result.stdout ? `: ${result.stdout.trim().slice(0, 200)}` : ''}`)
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

async function runTarPipeline({ target, localDir, remoteScript, timeoutMs = SYNC_TIMEOUT_MS }) {
  await ensureHostKey(target)
  const auth = await createSshAuth(target)
  const ssh = spawn(target.sshBinary || 'ssh', sshArguments(target, remoteScript), {
    windowsHide: true,
    env: auth.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const tar = spawn(localTarCommand(), ['-xf', '-', '-C', localDir], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'pipe'],
  })

  let stderr = ''
  const append = (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-16000) }
  if (ssh.stderr) ssh.stderr.on('data', append)
  if (tar.stderr) tar.stderr.on('data', append)
  if (ssh.stdout && tar.stdin) ssh.stdout.pipe(tar.stdin)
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

export async function downloadDirectory(target, remotePath, localDir, options = {}) {
  mkdirSync(localDir, { recursive: true })
  const remoteScript = target.isWindows
    ? `cd /d ${cmdQuote(remotePath)} && tar -cf - .`
    : `cd ${posixQuote(remotePath)} && tar -cf - .`
  return runTarPipeline({
    target,
    localDir,
    remoteScript,
    timeoutMs: options.timeoutMs || SYNC_TIMEOUT_MS,
  })
}

function mappingFor(server, localPath, remotePath) {
  const metas = listLocalProjectMetas(serverWorkspaceDir(server), server.id)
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
  return server
}

// Filesystem roots are navigation targets only, never project paths.
function browseDirectory(server, target, requested) {
  if (!requested || requested === target.remotePath) return target.remotePath
  if (!server.remotePath) {
    if (target.isWindows && /^[a-z]:[\\/]$/i.test(requested)) return requested[0].toUpperCase() + ':\\'
    if (!target.isWindows && requested === '/') return '/'
  }
  return validateRemoteProjectPath(server, requested)
}

export async function listWorkspaceFolders(ctx, input, run = runSshCollect) {
  const server = requireServer(ctx, input?.serverId)
  const target = await remoteTargetForServer(ctx, server, undefined, run)
  const fallback = target.remotePath
  const requested = typeof input?.parent === 'string' ? input.parent.trim() : ''
  const root = browseDirectory(server, target, requested)
  if (!root) throw Object.assign(new Error('remote home directory is unavailable'), { code: 'REMOTE_HOME_REQUIRED' })
  // Listing checks the directory itself. Only configured roots need a separate
  // physical-path check to prevent traversal through links.
  if (server.remotePath && root !== fallback && !(await remotePathState(target, root, server.remotePath, run)).exists) {
    throw new Error('Remote folder does not exist.')
  }
  const script = target.isWindows
    ? windowsPowerShell([
        "$ErrorActionPreference='Stop'",
        '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
        server.remotePath ? '' : '[IO.Directory]::GetLogicalDrives()',
        `$root=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(root).toString('base64')}'))`,
        'if (!(Test-Path -LiteralPath $root -PathType Container)) { throw "Remote folder does not exist." }',
        'Get-ChildItem -LiteralPath $root -Directory -Force | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | Select-Object -First 500 -ExpandProperty Name',
      ].join('\n'))
    : 'sh -c ' + posixQuote(`cd ${posixQuote(root)} && [ -r . ] || exit 1
      count=0
      for dir in ./* ./.[!.]* ./..?*; do
        [ -d "$dir" ] && [ ! -L "$dir" ] || continue
        printf '%s\\0' "$dir"
        count=$((count + 1))
        if [ "$count" -ge 500 ]; then break; fi
      done
      exit 0`)
  const result = await run(target, script, { timeoutMs: CHECK_TIMEOUT_MS })
  if (result.exitCode !== 0) throw new Error('Cannot list remote folders.')
  const folders = []
  const roots = server.remotePath ? [fallback] : target.isWindows ? [] : ['/']
  for (const item of result.stdout.split(target.isWindows ? /\r?\n/ : '\0')) {
    if (target.isWindows && !server.remotePath && /^[a-z]:\\$/i.test(item)) {
      roots.push(item)
      continue
    }
    const name = target.isWindows ? item : item.replace(/^\.\//, '')
    if (!name || name.startsWith('.dsh-map-') || /[\\/\x00-\x1f]/.test(name) || name !== name.trim()) continue
    try {
      folders.push(validateRemoteProjectPath(server, trimTrailing(root) + (target.isWindows ? '\\' : '/') + name))
    } catch { /* Skip unsupported names. */ }
  }
  return { ok: true, folders: folders.sort(), roots, root: fallback, path: root }
}

// Create exactly one child in an existing, verified directory. Never use
// mkdir -p or overwrite an existing directory on a retried request.
export async function createWorkspaceFolder(ctx, input, run = runSshCollect) {
  const server = requireServer(ctx, input?.serverId)
  const target = await remoteTargetForServer(ctx, server, undefined, run)
  const fallback = target.remotePath
  if (!fallback) throw Object.assign(new Error('remote home directory is unavailable'), { code: 'REMOTE_HOME_REQUIRED' })
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name) ||
      (target.isWindows && (/[<>:"|?*]/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)))) {
    throw new Error('Invalid folder name.')
  }
  const requested = typeof input.parent === 'string' ? input.parent.trim() : ''
  const parent = browseDirectory(server, target, requested)
  const path = validateRemoteProjectPath(server, trimTrailing(parent) + (target.isWindows ? '\\' : '/') + name)
  const decode = value => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value).toString('base64')}'))`
  const bounded = typeof server.remotePath === 'string' && server.remotePath.trim().length > 0
  const script = target.isWindows
    ? windowsPowerShell(bounded ? [
        "$ErrorActionPreference='Stop'",
        `$root = ${decode(server.remotePath)}`,
        `$parent = ${decode(parent)}`,
        `$name = ${decode(name)}`,
        '$base = (Get-Item -Force -LiteralPath $root).FullName',
        '$dir = Get-Item -Force -LiteralPath $parent',
        'if (!$dir.PSIsContainer) { throw "Invalid parent" }',
        'while ($dir -and $dir.FullName -ne $base) {',
        '  if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Directory link not supported" }',
        '  $dir = $dir.Parent',
        '}',
        'if (!$dir) { throw "Folder outside server root" }',
        'New-Item -ItemType Directory -Path (Join-Path $parent $name) | Out-Null',
        'Write-Output "CREATED"',
      ].join('\n') : [
        "$ErrorActionPreference='Stop'",
        `$parent = ${decode(parent)}`,
        `$name = ${decode(name)}`,
        'if (!(Test-Path -LiteralPath $parent -PathType Container)) { throw "Invalid parent" }',
        'New-Item -ItemType Directory -Path (Join-Path $parent $name) | Out-Null',
        'Write-Output "CREATED"',
      ].join('\n'))
    : bounded ? posixShell(`base=$(cd -P ${posixQuote(server.remotePath)} && pwd -P) || exit 1
      cd -P ${posixQuote(parent)} || exit 1
      case "$(pwd -P)" in "$base"|"${'${base%/}'}"/*) ;; *) exit 1 ;; esac
      mkdir -- ${posixQuote(name)} && echo CREATED`)
      : posixShell(`cd -P ${posixQuote(parent)} || exit 1
      mkdir -- ${posixQuote(name)} && echo CREATED`)
  const result = await run(target, script, { timeoutMs: CHECK_TIMEOUT_MS, maxOutputChars: 4000 })
  if (result.exitCode !== 0 || !/^CREATED\s*$/m.test(result.stdout)) {
    throw new Error('Cannot create folder. Check the parent, permissions and whether the name is already in use.')
  }
  return { ok:true, path }
}

export async function addWorkspace(ctx, input, check = remotePathState, mappingTransport, run = runSshCollect) {
  const registry = ctx.get?.('workspaceRegistry')
  if (!registry?.resolveByPath || !registry.create) throw new Error('Workspace registry unavailable.')
  const mappedAccess = input?.location === 'mapped'
    ? resolveMappingAccess(input?.permissions ?? input?.access)
    : undefined
  if (mappedAccess === null) throw Object.assign(
    new Error('Choose at least one mapping permission: read, write or full.'),
    { code: 'MAPPING_ACCESS_INVALID' },
  )
  const path = typeof input?.path === 'string' ? input.path.trim() : ''
  let dir, name
  const localServer = input?.location === 'local' && input.serverId ? requireServer(ctx, input.serverId) : undefined
  if (input?.location === 'local' || input?.location === 'mapped') {
    if (!isAbsolute(path)) throw new Error('An absolute local folder is required.')
    dir = canonicalLocalDirectory(path)
    if (readMapping(dir)) throw new Error('This folder is already mapped. Disconnect the current mapping first.')
    if (isUnderRoot(dir, workspaceRoot()) || readCodexWorkspaceMeta(dir)) {
      throw new Error('Choose a local folder outside the remote workspace registry.')
    }
    name = basenameAny(dir)
  } else if (input?.location === 'remote') {
    const server = requireServer(ctx, input.serverId)
    const remotePath = validateRemoteProjectPath(server, path)
    const target = await remoteTargetForServer(ctx, server, remotePath, run)
    if (!(await check(target, remotePath, server.remotePath)).exists) throw new Error('Remote folder does not exist.')
    dir = join(serverWorkspaceDir(server), projectDirName(remotePath, server))
    const existing = readCodexWorkspaceMeta(dir)
    if (existing && (existing.serverId !== server.id ||
        normalizeComparePath(existing.remotePath) !== normalizeComparePath(remotePath))) {
      throw new Error('Workspace binding changed.')
    }
    name = existing?.projectName || basenameAny(remotePath)
    writeWorkspaceMeta(dir, server, { path: remotePath, name, manualRemote: true })
  } else throw new Error('Choose a local or remote workspace.')
  const register = async () => {
    const workspace = await registry.resolveByPath(dir) || await registry.create(dir, name)
    if (!workspace?.id) throw new Error('Workspace registration failed.')
    if (localServer) bindSidebarWorkspace(workspace.id, localServer.id)
    return { ok: true, workspaceId: workspace.id, location: input.location, name }
  }
  if (input.location !== 'mapped') return register()
  const server = requireServer(ctx, input.serverId)
  const target = await remoteTargetForServer(ctx,server,undefined,run)
  if (!target.remotePath) throw Object.assign(
    new Error('Remote home directory is unavailable. Check the SSH connection and retry.'),
    { code: 'REMOTE_HOME_REQUIRED' },
  )
  return registerMapping(server,target,dir,register,mappingTransport,run,mappedAccess ?? 'full')
}

export async function syncLocalProject(ctx, input) {
  const server = requireServer(ctx, input && input.serverId)
  if (input?.direction !== 'download') throw new Error('Only downloads are supported.')
  const direction = 'download'
  const remotePath = validateRemoteProjectPath(
    server,
    input && typeof input.remotePath === 'string' ? input.remotePath : '',
  )
  const localPath = String(input && input.localPath ? input.localPath : '').trim()
  const { sameLocal, sameRemote } = mappingFor(server, localPath, remotePath)
  const mapping = sameLocal && sameLocal === sameRemote ? sameLocal : undefined
  if (!mapping) {
    throw Object.assign(
      new Error('this project was not added from a local folder'),
      { code: 'LOCAL_PROJECT_NOT_FOUND' },
    )
  }
  const target = await remoteTargetForServer(ctx, server, remotePath)
  const state = await remotePathState(target, remotePath, server.remotePath)
  if (!state.exists) {
    throw Object.assign(new Error(`remote directory does not exist: ${remotePath}`), { code: 'REMOTE_DIRECTORY_MISSING' })
  }
  const localDir = String(mapping.localPath || '')
  if (readMapping(localDir)) throw new Error('Disconnect live mapping before downloading.')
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
  if (readMapping(localDir)) throw new Error('Disconnect live mapping before Git sync.')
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
    if (!path || isUnderRoot(path, workspaceRoot()) || readMapping(path)) return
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
    for (const meta of listLocalProjectMetas(serverWorkspaceDir(server), server.id)) {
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
  return candidates.filter(path=>!readMapping(path))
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
    const metas = listProjectMetas(serverWorkspaceDir(server), server.id).filter((meta) => !meta.localPath)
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
    const entries = listLocalProjectMetas(serverWorkspaceDir(server), server.id)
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
