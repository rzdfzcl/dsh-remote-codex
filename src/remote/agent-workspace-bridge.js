// @local/dsh-remote-codex/agent-workspace-bridge
// Route a local DSH Agent's file, search and shell tools to the remote
// project that owns the session's placeholder directory. The model stays
// local; only the execution world follows the workspace type.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import {
  readCodexWorkspaceMeta,
  workspaceRoot,
} from '../server/server-config.js'
import { resolveRemoteTarget } from './remote-context.js'
import { resolveRemoteHome } from './remote-home.js'
import { runSshCollect, posixQuote } from './remote-ssh.js'

const TARGET_PREFIX = 'remote-codex:file:'
const HELPER_DIR = '.dsh-remote-codex'
const DEFAULT_TIMEOUT_MS = 120000
const DEFAULT_BASIS_MAX_BYTES = 10 * 1024 * 1024

// Symbols shared across HMR module reloads. A wrapper installed by an earlier
// bridge instance can expose the implementation it displaced, so a later
// instance can layer on top of the real provider instead of on top of an old
// wrapper.
const WRAPPER_MARK = Symbol.for('@local/dsh-remote-codex/agent-workspace-bridge/wrapper')
const WRAPPER_ORIGINAL = Symbol.for('@local/dsh-remote-codex/agent-workspace-bridge/original')
const BRIDGE_WRAPPER_SOURCE = /handler\s*\(\s*original|mapPathToRemote|decodeRemoteTarget|remoteShellLocation|remoteFileUrl|isRipgrepSpec|originalProcessPath|originalFileUrl|originalContains|relativeUnder/

/**
 * Append one bridge lifecycle diagnostic line under `~/.dsh/remote-codex`.
 * The Host does not expose its logger to the user, and a linked plugin can be
 * hard to reload, so this record shows whether new plugin code actually ran.
 */
function appendBridgeDiagnostic(entry) {
  try {
    const file = path.join(path.dirname(workspaceRoot()), 'remote-codex', 'agent-bridge.log')
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`)
  } catch {
    // Diagnostics must never prevent the bridge from installing.
  }
}

function isBridgeWrapper(fn) {
  if (typeof fn !== 'function') return false
  if (fn[WRAPPER_MARK]) return true
  let source
  try { source = Function.prototype.toString.call(fn) } catch { return false }
  return BRIDGE_WRAPPER_SOURCE.test(source)
}

function prototypeMethod(service, name) {
  let proto = Object.getPrototypeOf(service)
  while (proto && proto !== Object.prototype) {
    if (Object.prototype.hasOwnProperty.call(proto, name) && typeof proto[name] === 'function') return proto[name]
    proto = Object.getPrototypeOf(proto)
  }
  return undefined
}

function markBridgeWrapper(wrapper, original, name) {
  wrapper[WRAPPER_MARK] = name
  wrapper[WRAPPER_ORIGINAL] = original
  return wrapper
}

/**
 * Return the implementation a new wrapper should delegate to. A marked
 * wrapper from an earlier bridge instance is unwrapped. An unmarked wrapper
 * that looks like an older bridge version has no recoverable original (older
 * versions closed over it), so fall back to the service's prototype method:
 * leaving it in the chain would keep its obsolete path mapping active.
 */
function baseImplementation(service, name, diagnose) {
  let base = service[name]
  const seen = new Set()
  let replaced = false
  while (typeof base === 'function' && base[WRAPPER_ORIGINAL] && !seen.has(base)) {
    seen.add(base)
    replaced = true
    base = base[WRAPPER_ORIGINAL]
  }
  if (typeof base === 'function' && isBridgeWrapper(base)) {
    const proto = prototypeMethod(service, name)
    diagnose?.('stale-wrapper', { legacy: !base[WRAPPER_MARK], recovered: Boolean(proto) })
    if (proto) return proto
    return base
  }
  if (replaced) diagnose?.('replaced-previous-wrapper', {})
  return base
}

function isWindowsAbsolute(value) {
  return typeof value === 'string' && (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value))
}

function remotePathApi(isWindows) {
  return isWindows ? path.win32 : path.posix
}

function looksAbsolute(value) {
  return typeof value === 'string' && (
    path.isAbsolute(value)
    || isWindowsAbsolute(value)
    || value.startsWith('/')
  )
}

function relativeUnder(root, candidate, api) {
  if (typeof root !== 'string' || typeof candidate !== 'string') return undefined
  let r
  let c
  try {
    r = api.normalize(api.resolve(root)).replace(/[\\/]+$/, '')
    c = api.normalize(api.resolve(candidate))
  } catch {
    return undefined
  }
  if (r === '' && api === path.posix) r = '/'
  const windows = api === path.win32
  const compareR = windows ? r.toLowerCase() : r
  const compareC = windows ? c.toLowerCase() : c
  if (compareC === compareR) return ''
  const prefix = compareR.endsWith(api.sep) ? compareR : compareR + api.sep
  if (!compareC.startsWith(prefix)) return undefined
  return c.slice(prefix.length)
}

function joinRemote(workspace, relative) {
  const api = remotePathApi(workspace.isWindows)
  return relative === '' ? api.normalize(workspace.remoteRoot) : api.resolve(workspace.remoteRoot, relative)
}

function remoteWorkspaceFromMeta(root, meta) {
  if (!meta || meta.mapping || typeof meta.remotePath !== 'string' || !meta.remotePath.trim()) return undefined
  const remoteRoot = meta.remotePath.trim()
  if (!looksAbsolute(remoteRoot)) return undefined
  if (typeof meta.serverId !== 'string' || !meta.serverId) return undefined
  return {
    root: path.resolve(root),
    serverId: meta.serverId,
    remoteRoot,
    isWindows: isWindowsAbsolute(remoteRoot),
    meta,
  }
}

/** Find our placeholder workspace whose directory contains (or is) localPath. */
export function findRemoteWorkspace(localPath) {
  if (typeof localPath !== 'string' || localPath.trim() === '') return undefined
  let current
  try { current = path.resolve(localPath) } catch { return undefined }
  for (;;) {
    const meta = readCodexWorkspaceMeta(current)
    const workspace = meta ? remoteWorkspaceFromMeta(current, meta) : undefined
    if (workspace) return workspace
    const parent = path.dirname(current)
    if (!parent || parent === current) return undefined
    current = parent
  }
}

export function listKnownRemoteWorkspaces() {
  const base = workspaceRoot()
  const result = []
  let servers
  try { servers = readdirSync(base, { withFileTypes: true }) } catch { return result }
  for (const serverEntry of servers) {
    if (!serverEntry.isDirectory()) continue
    const serverDir = path.join(base, serverEntry.name)
    let children
    try { children = readdirSync(serverDir, { withFileTypes: true }) } catch { continue }
    for (const child of children) {
      if (!child.isDirectory()) continue
      const dir = path.join(serverDir, child.name)
      const meta = readCodexWorkspaceMeta(dir)
      const workspace = meta ? remoteWorkspaceFromMeta(dir, meta) : undefined
      if (workspace) result.push(workspace)
    }
  }
  return result.sort((left, right) => right.remoteRoot.length - left.remoteRoot.length)
}

function mapAbsoluteToWorkspace(workspace, inputPath) {
  // A model may address the placeholder path (the Session cwd) ...
  const hostRelative = relativeUnder(workspace.root, inputPath, path)
  if (hostRelative !== undefined) return joinRemote(workspace, hostRelative)
  // ... or an absolute path already in the remote filesystem's syntax.
  const api = remotePathApi(workspace.isWindows)
  if (!api.isAbsolute(inputPath)) return undefined
  const relative = relativeUnder(workspace.remoteRoot, inputPath, api)
  return relative === undefined ? undefined : joinRemote(workspace, relative)
}

function remotePathForLocalDirectory(workspace, localDirectory) {
  const relative = relativeUnder(workspace.root, localDirectory, path)
  return relative === undefined ? undefined : joinRemote(workspace, relative)
}

/**
 * Map one tool path to a remote workspace. `cwd` is the Session's working
 * directory (the placeholder path), or a remote directory already returned by
 * a previous resolve.
 * @returns {{ workspace: object, remotePath: string } | undefined}
 */
export function mapPathToRemote(inputPath, options = {}) {
  if (typeof inputPath !== 'string' || inputPath === '') return undefined
  const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : undefined
  const allowUnscoped = options.allowUnscoped === true
  const hasCwd = cwd !== undefined
  // DSH host services (for example session creation canonicalizing a
  // workspace directory) resolve paths without a Session cwd. Never rewrite
  // those paths to the remote world; only an explicit Session/tool context or
  // this bridge's own lookup may map a path.
  if (!hasCwd && !allowUnscoped) return undefined
  const cwdWorkspace = cwd ? findRemoteWorkspace(cwd) : undefined
  // A session that runs in a local workspace keeps its tools local even when
  // a model names a remote placeholder or an absolute remote path.
  if (hasCwd && !cwdWorkspace) return undefined
  const cwdRemote = cwdWorkspace && cwd ? remotePathForLocalDirectory(cwdWorkspace, cwd) : undefined
  if (looksAbsolute(inputPath)) {
    if (cwdWorkspace) {
      const mapped = mapAbsoluteToWorkspace(cwdWorkspace, inputPath)
      if (mapped !== undefined) return { workspace: cwdWorkspace, remotePath: mapped }
    }
    const localWorkspace = findRemoteWorkspace(inputPath)
    if (localWorkspace) {
      const mapped = mapAbsoluteToWorkspace(localWorkspace, inputPath)
      if (mapped !== undefined) return { workspace: localWorkspace, remotePath: mapped }
    }
    for (const workspace of listKnownRemoteWorkspaces()) {
      const mapped = mapAbsoluteToWorkspace(workspace, inputPath)
      if (mapped !== undefined) return { workspace, remotePath: mapped }
    }
    return undefined
  }
  if (cwdWorkspace && cwdRemote !== undefined) {
    const api = remotePathApi(cwdWorkspace.isWindows)
    return { workspace: cwdWorkspace, remotePath: api.resolve(cwdRemote, inputPath) }
  }
  return undefined
}

export function encodeRemoteTarget(workspace, realPath) {
  const state = {
    r: workspace.root,
    s: workspace.serverId,
    m: workspace.remoteRoot,
    w: workspace.isWindows,
    p: realPath,
  }
  return TARGET_PREFIX + Buffer.from(JSON.stringify(state), 'utf8').toString('base64url')
}

export function decodeRemoteTarget(targetKey) {
  if (typeof targetKey !== 'string' || !targetKey.startsWith(TARGET_PREFIX)) return undefined
  try {
    const state = JSON.parse(Buffer.from(targetKey.slice(TARGET_PREFIX.length), 'base64url').toString('utf8'))
    if (!state || typeof state.r !== 'string' || typeof state.s !== 'string'
      || typeof state.m !== 'string' || typeof state.w !== 'boolean' || typeof state.p !== 'string') return undefined
    return {
      workspace: { root: state.r, serverId: state.s, remoteRoot: state.m, isWindows: state.w },
      path: state.p,
    }
  } catch {
    return undefined
  }
}

function targetDisplayPath(target) {
  return typeof target?.displayPath === 'string' && target.displayPath ? target.displayPath : undefined
}

function targetKeyForRemote(workspace, realPath) {
  return encodeRemoteTarget(workspace, realPath)
}

function remoteFileUrl(remotePath, isWindows) {
  const slash = String(remotePath).replaceAll('\\', '/')
  const withRoot = isWindows
    ? (slash.startsWith('/') ? slash : '/' + slash)
    : (slash.startsWith('/') ? slash : '/' + slash)
  return 'file://' + withRoot.split('/').map((part, index) => {
    if (index === 1 && isWindows && /^[A-Za-z]:$/.test(part)) return part
    return encodeURIComponent(part)
  }).join('/')
}

function endpointKey(target) {
  return JSON.stringify([
    target?.host || '',
    Number(target?.port) || 22,
    target?.username || '',
    target?.privateKeyPath || '',
    Array.isArray(target?.sshOptions) ? target.sshOptions : [],
  ])
}

function quoteRemoteArgument(value, isWindows) {
  if (isWindows) return `"${String(value).replaceAll('"', '\\"')}"`
  return posixQuote(String(value))
}

async function loadDshPackageFile(packageName, entry = 'lib/index.js') {
  const files = []
  const install = process.env.DSH_INSTALL_DIR
  const fullName = packageName.startsWith('@') ? packageName : `@deepseek-ai/${packageName}`
  const packageFolders = packageName.startsWith('@') ? packageName.split('/') : [packageName]
  if (install) {
    const scope = path.dirname(install)
    files.push(path.join(scope, ...packageFolders, entry))
    try {
      const require = createRequire(path.join(install, 'package.json'))
      files.push(require.resolve(fullName))
    } catch {}
  }
  const resourceRoots = []
  if (process.resourcesPath) resourceRoots.push(process.resourcesPath)
  resourceRoots.push(path.join(path.dirname(process.execPath), 'resources'))
  for (const resourceRoot of resourceRoots) {
    const scope = path.join(resourceRoot, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai')
    files.push(path.join(scope, ...packageFolders, entry))
  }
  for (const file of [...new Set(files.filter(Boolean))]) {
    if (!existsSync(file)) continue
    try {
      const module = await import(pathToFileURL(file).href)
      if (module) return module
    } catch {}
  }
  return undefined
}

let runtimePromise
/** Load FsError from the running DSH installation; undefined means this DSH lacks the new file API. */
export async function loadDshRuntime(options = {}) {
  if (options.runtime !== undefined) return options.runtime
  runtimePromise ??= (async () => {
    const module = await loadDshPackageFile('dsh-fs')
    if (typeof module?.FsError === 'function') return { FsError: module.FsError }
    return undefined
  })()
  return runtimePromise
}

let localRgPromise
async function loadLocalRgPath(options = {}) {
  if (options.localRgPath !== undefined) return options.localRgPath
  localRgPromise ??= (async () => {
    const module = await loadDshPackageFile('dsh-util-ripgrep')
    if (typeof module?.resolveRgPath === 'function') {
      try {
        const resolved = await module.resolveRgPath()
        if (resolved && existsSync(resolved)) return resolved
      } catch {}
    }
    return undefined
  })()
  return localRgPromise
}

function helperSource() {
  return readFileSync(new URL('./agent-fs.cjs', import.meta.url), 'utf8')
}

function installHelperScript(helperPath, source) {
  const target = JSON.stringify(helperPath)
  const data = Buffer.from(source, 'utf8').toString('base64')
  return [
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    `const target = ${target}`,
    "fs.mkdirSync(path.dirname(target), { recursive: true })",
    `const data = Buffer.from(${JSON.stringify(data)}, 'base64')`,
    "const temp = target + '.' + process.pid + '.tmp'",
    'fs.writeFileSync(temp, data)',
    'try { fs.renameSync(temp, target) } catch (error) { try { fs.rmSync(temp, { force: true }) } catch {} throw error }',
    "process.stdout.write(JSON.stringify({ ok: true, path: target, platform: process.platform, arch: process.arch, node: process.version }))",
    '',
  ].join('\n')
}

/**
 * Client for the remote agent file helper. The helper is installed once per
 * remote endpoint into `~/.dsh-remote-codex/agent-fs-<content hash>.cjs`, then
 * invoked for each operation with a base64 JSON request on stdin.
 */
export function createRemoteHelperClient(options = {}) {
  const ctx = options.ctx
  const run = options.runSshCollect ?? runSshCollect
  const resolveTarget = options.resolveTarget ?? ((workspace, opts = {}) => resolveRemoteTarget(ctx, { sessionCwd: workspace.root }))
  const resolveHome = options.resolveRemoteHome ?? resolveRemoteHome
  const readHelper = options.readHelperSource ?? helperSource
  const localRg = options.localRgPath !== undefined ? async () => options.localRgPath : () => loadLocalRgPath(options)
  const helperCache = new Map()
  const rgCache = new Map()
  const source = readHelper()
  const sourceHash = createHash('sha256').update(source, 'utf8').digest('hex').slice(0, 12)

  async function stateFor(workspace, opts = {}) {
    const target = await resolveTarget(workspace, opts)
    if (!target) throw new Error('no configured Codex server matches the remote workspace')
    const key = `${endpointKey(target)}|${sourceHash}`
    let helperPromise = helperCache.get(key)
    if (!helperPromise) {
      helperPromise = (async () => {
        const home = await resolveHome(target)
        if (!home?.path) throw new Error('cannot resolve the remote home directory; the remote file helper needs Node.js on the server')
        const api = remotePathApi(home.isWindows)
        const helperPath = api.join(home.path, HELPER_DIR, `agent-fs-${sourceHash}.cjs`)
        const install = await run(target, 'node --input-type=commonjs -', {
          input: installHelperScript(helperPath, source),
          timeoutMs: 60000,
          ...(opts.signal ? { signal: opts.signal } : {}),
        })
        if (install.exitCode !== 0) {
          throw new Error(`cannot install the remote file helper: ${(install.stderr || install.output || 'node failed').trim()}`)
        }
        let info
        try { info = JSON.parse(String(install.stdout || '').trim()) } catch { info = undefined }
        if (!info?.ok) throw new Error('the remote file helper installation returned invalid output')
        return {
          target,
          path: helperPath,
          home,
          isWindows: home.isWindows,
          platform: info.platform,
          arch: info.arch,
          node: info.node,
        }
      })()
      helperCache.set(key, helperPromise)
      helperPromise.catch(() => { if (helperCache.get(key) === helperPromise) helperCache.delete(key) })
    }
    const helper = await helperPromise
    return { ...helper, target }
  }

  async function requestWithState(state, request, opts = {}) {
    const input = Buffer.from(JSON.stringify(request), 'utf8').toString('base64')
    const script = `node ${quoteRemoteArgument(state.path, state.isWindows)}`
    const result = await run(state.target, script, {
      input,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
    let parsed
    try {
      parsed = JSON.parse(String(result.stdout || '').trim())
    } catch {
      const detail = String(result.stderr || result.output || '').trim()
      throw new Error(`remote file helper returned invalid output${detail ? `: ${detail}` : ''}`)
    }
    if (!parsed?.ok) {
      const error = new Error(String(parsed?.error?.message || 'remote file operation failed'))
      if (parsed?.error?.code) error.code = parsed.error.code
      throw error
    }
    return parsed.result
  }

  async function request(workspace, payload, opts = {}) {
    const state = await stateFor(workspace, opts)
    return requestWithState(state, payload, opts)
  }

  async function ensureRg(workspace, opts = {}) {
    const state = await stateFor(workspace, opts)
    const key = `${endpointKey(state.target)}|${state.platform}|${state.arch}|${state.home?.path || ''}`
    const cached = rgCache.get(key)
    if (cached) return cached
    const task = (async () => {
      let remote = undefined
      try { remote = await requestWithState(state, { op: 'which', command: 'rg' }, opts) } catch {}
      if (remote) return remote
      const localPath = await localRg()
      if (!localPath || !existsSync(localPath)) {
        throw new Error('ripgrep is not available on the remote server and no local fallback binary was found')
      }
      if (state.platform !== process.platform || state.arch !== process.arch) {
        throw new Error(`ripgrep is not available on the remote server (remote ${state.platform}/${state.arch}; local binary is ${process.platform}/${process.arch})`)
      }
      const bytes = readFileSync(localPath)
      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12)
      const api = remotePathApi(state.isWindows)
      const rgPath = api.join(state.home.path, HELPER_DIR, `rg-${hash}${state.isWindows ? '.exe' : ''}`)
      await requestWithState(state, {
        op: 'cacheWrite',
        path: rgPath,
        gzipBase64: gzipSync(bytes).toString('base64'),
      }, { ...opts, timeoutMs: 180000 })
      return rgPath
    })()
    rgCache.set(key, task)
    task.catch(() => { if (rgCache.get(key) === task) rgCache.delete(key) })
    return task
  }

  return {
    stateFor,
    request,
    requestWithState,
    ensureRg,
    helperHash: sourceHash,
  }
}

function fsError(FsError, error, fallbackCode = 'FS_IO_ERROR') {
  if (error instanceof FsError) return error
  const code = typeof error?.code === 'string' && error.code.startsWith('FS_') ? error.code : fallbackCode
  const message = String(error?.message || error || 'remote file operation failed')
  return new FsError(message, code)
}

function resolveDefaultPolicy(ctx, deps) {
  try {
    const resolved = deps.resolvePolicy ? deps.resolvePolicy() : ctx?.get?.('sandboxPolicy')?.resolve?.()
    if (resolved && typeof resolved.mode === 'string') return resolved
  } catch {}
  return undefined
}

function mapPolicyForRemote(workspace, policy) {
  const mode = policy?.mode ?? 'danger-full-access'
  const mappedRoots = []
  const addRoot = (root) => {
    if (typeof root !== 'string' || !root) return
    const mapped = mapAbsoluteToWorkspace(workspace, root)
    if (mapped !== undefined) {
      if (!mappedRoots.includes(mapped)) mappedRoots.push(mapped)
    }
  }
  addRoot(policy?.workspaceRoot)
  for (const root of policy?.additionalWritableRoots || []) addRoot(root)
  return {
    mode,
    workspaceRoot: mappedRoots[0] ?? workspace.remoteRoot,
    ...(mappedRoots.length > 1 ? { additionalWritableRoots: mappedRoots.slice(1) } : {}),
  }
}

function rejectsLocalMutationInRemoteWorkspace(ctx, deps, policyOverride) {
  const policy = policyOverride ?? resolveDefaultPolicy(ctx, deps)
  if (!policy?.workspaceRoot) return false
  return Boolean(findRemoteWorkspace(policy.workspaceRoot))
}

function makeRemoteFsHandlers(ctx, deps) {
  const { FsError, client } = deps

  async function remoteCall(workspace, request, opts = {}) {
    try {
      return await client.request(workspace, request, opts)
    } catch (error) {
      throw fsError(FsError, error)
    }
  }

  function policyFor(workspace, policy) {
    const resolved = policy ?? resolveDefaultPolicy(ctx, deps)
    return mapPolicyForRemote(workspace, resolved)
  }

  function ensureRemoteMutationAllowed(original, target, policy) {
    if (decodeRemoteTarget(target?.targetKey)) return
    if (rejectsLocalMutationInRemoteWorkspace(ctx, deps, policy)) {
      throw new FsError(
        `cannot modify "${targetDisplayPath(target) ?? 'file'}": this remote project workspace edits files on the server; use a local workspace for local files`,
        'FS_PERMISSION_DENIED',
      )
    }
  }

  return {
    async resolve(inputPath, opts = {}) {
      const mapping = mapPathToRemote(inputPath, { cwd: opts.cwd })
      if (!mapping) {
        // DSH host operations resolve a workspace directory without a
        // Session cwd. Record when such a placeholder is deliberately kept
        // local, which is what keeps a new Session header on the placeholder.
        if (opts.cwd === undefined) {
          const workspace = findRemoteWorkspace(inputPath)
          if (workspace) {
            deps?.diagnostic?.({
              event: 'unscoped-placeholder-kept-local',
              service: 'fs',
              path: inputPath,
              remoteRoot: workspace.remoteRoot,
            })
          }
        }
        return undefined
      }
      const resolved = await remoteCall(mapping.workspace, { op: 'resolve', path: mapping.remotePath }, { signal: opts.signal })
      return {
        target: {
          targetKey: targetKeyForRemote(mapping.workspace, resolved.real),
          displayPath: resolved.display,
        },
      }
    },
    async stat(target, signal) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      if (!decoded) return undefined
      const info = await remoteCall(decoded.workspace, { op: 'stat', path: decoded.path }, { signal })
      return info === null || info === undefined ? undefined : info
    },
    async lstat(inputPath, opts = {}, signal) {
      const mapping = mapPathToRemote(inputPath, { cwd: opts?.cwd })
      if (!mapping) return undefined
      const info = await remoteCall(mapping.workspace, { op: 'lstat', path: mapping.remotePath }, { signal })
      return info === null || info === undefined ? undefined : info
    },
    async readText(target, signal) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      if (!decoded) return undefined
      return remoteCall(decoded.workspace, {
        op: 'readText', path: decoded.path, display: targetDisplayPath(target),
      }, { signal })
    },
    async streamText(target, signal) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      if (!decoded) return undefined
      const text = await remoteCall(decoded.workspace, {
        op: 'readText', path: decoded.path, display: targetDisplayPath(target),
      }, { signal })
      return (async function* stream() {
        if (text) yield text
      })()
    },
    async readBytes(target, signal, maxBytes) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      if (!decoded) return undefined
      const result = await remoteCall(decoded.workspace, {
        op: 'readBytes', path: decoded.path, display: targetDisplayPath(target), maxBytes,
      }, { signal })
      return Buffer.from(result.dataBase64, 'base64')
    },
    async readByteRange(target, range, signal) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      if (!decoded) return undefined
      const result = await remoteCall(decoded.workspace, {
        op: 'readByteRange', path: decoded.path, display: targetDisplayPath(target),
        offset: range.offset, length: range.length,
      }, { signal })
      return Buffer.from(result.dataBase64, 'base64')
    },
    async listDir(target, signal) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      if (!decoded) return undefined
      const entries = await remoteCall(decoded.workspace, {
        op: 'list', path: decoded.path, display: targetDisplayPath(target),
      }, { signal })
      return entries.map((entry) => {
        const type = entry.info?.type === 'file' || entry.info?.type === 'directory' ? entry.info.type : 'other'
        return {
          name: entry.name,
          type,
          target: {
            targetKey: targetKeyForRemote(decoded.workspace, entry.real),
            displayPath: entry.display,
          },
          ...(entry.info ? { version: entry.info.version } : {}),
          ...(type === 'file' && typeof entry.info?.size === 'number' ? { size: entry.info.size } : {}),
        }
      })
    },
    async writeText(target, content, expected, signal, sandboxPolicy) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      const originalTarget = target
      ensureRemoteMutationAllowed(undefined, originalTarget, sandboxPolicy)
      if (!decoded) return undefined
      const policy = policyFor(decoded.workspace, sandboxPolicy)
      const result = await remoteCall(decoded.workspace, {
        op: 'writeText',
        path: decoded.path,
        display: targetDisplayPath(target),
        content,
        ...(expected ? { expected } : {}),
        policy,
        basisMaxBytes: deps.basisMaxBytes ?? DEFAULT_BASIS_MAX_BYTES,
      }, { signal })
      return { ...result, after: content.replaceAll('\r\n', '\n') }
    },
    async writeBytes(target, data, expected, signal, sandboxPolicy) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      ensureRemoteMutationAllowed(undefined, target, sandboxPolicy)
      if (!decoded) return undefined
      const policy = policyFor(decoded.workspace, sandboxPolicy)
      const result = await remoteCall(decoded.workspace, {
        op: 'writeBytes',
        path: decoded.path,
        display: targetDisplayPath(target),
        contentBase64: Buffer.from(data).toString('base64'),
        ...(expected ? { expected } : {}),
        policy,
      }, { signal })
      return { operation: result.operation, version: result.version }
    },
    async editText(target, edit, expected, signal, sandboxPolicy) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      ensureRemoteMutationAllowed(undefined, target, sandboxPolicy)
      if (!decoded) return undefined
      const policy = policyFor(decoded.workspace, sandboxPolicy)
      return remoteCall(decoded.workspace, {
        op: 'editText',
        path: decoded.path,
        display: targetDisplayPath(target),
        edit,
        ...(expected?.version ? { expected: expected.version } : {}),
        policy,
      }, { signal })
    },
    async patchText(target, hunks, expected, signal, sandboxPolicy) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      ensureRemoteMutationAllowed(undefined, target, sandboxPolicy)
      if (!decoded) return undefined
      const policy = policyFor(decoded.workspace, sandboxPolicy)
      return remoteCall(decoded.workspace, {
        op: 'patchText',
        path: decoded.path,
        display: targetDisplayPath(target),
        hunks,
        ...(expected?.version ? { expected: expected.version } : {}),
        policy,
      }, { signal })
    },
    async deleteFile(target, expected, signal, sandboxPolicy) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      ensureRemoteMutationAllowed(undefined, target, sandboxPolicy)
      if (!decoded) return undefined
      const policy = policyFor(decoded.workspace, sandboxPolicy)
      return remoteCall(decoded.workspace, {
        op: 'deleteFile',
        path: decoded.path,
        display: targetDisplayPath(target),
        ...(expected?.version ? { expected: expected.version } : {}),
        policy,
        basisMaxBytes: deps.basisMaxBytes ?? DEFAULT_BASIS_MAX_BYTES,
      }, { signal })
    },
    async moveFile(source, destination, options, signal, sandboxPolicy) {
      const from = decodeRemoteTarget(source?.targetKey)
      const to = decodeRemoteTarget(destination?.targetKey)
      if (!from && !to) {
        ensureRemoteMutationAllowed(undefined, source, sandboxPolicy)
        return undefined
      }
      if (!from || !to || from.workspace.serverId !== to.workspace.serverId || from.workspace.root !== to.workspace.root) {
        throw new FsError('cannot move between a remote project and a local file', 'FS_PERMISSION_DENIED')
      }
      const policy = policyFor(from.workspace, sandboxPolicy)
      const result = await remoteCall(from.workspace, {
        op: 'moveFile',
        source: { path: from.path, display: targetDisplayPath(source) },
        destination: { path: to.path, display: targetDisplayPath(destination) },
        ...(options?.hunks ? { hunks: options.hunks } : {}),
        ...(options?.expectedSource?.version ? { expectedSource: options.expectedSource.version } : {}),
        ...(options?.expectedDestination ? { expectedDestination: options.expectedDestination } : {}),
        policy,
        basisMaxBytes: deps.basisMaxBytes ?? DEFAULT_BASIS_MAX_BYTES,
      }, { signal })
      const outcome = {
        sourceBefore: result.sourceBefore,
        destination: result.destination,
        sourceDeleted: result.sourceDeleted,
      }
      if (result.sourceFailure) outcome.sourceFailure = result.sourceFailure
      return outcome
    },
    async watch(target, changed, signal) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      if (!decoded) return undefined
      let closed = false
      const close = async () => { closed = true }
      void (async () => {
        let previous
        try {
          previous = (await remoteCall(decoded.workspace, { op: 'stat', path: decoded.path }, { signal }))?.version
        } catch (error) {
          if (!signal?.aborted) changed(error instanceof Error ? error : new Error(String(error)))
          return
        }
        while (!closed && !signal.aborted) {
          try {
            await delay(1000, undefined, { signal })
            if (closed) break
            const current = (await remoteCall(decoded.workspace, { op: 'stat', path: decoded.path }, { signal }))?.version
            if (current !== previous) {
              previous = current
              changed()
            }
          } catch (error) {
            if (signal.aborted || closed) break
            changed(error instanceof Error ? error : new Error(String(error)))
          }
        }
      })()
      return close
    },
  }
}

/**
 * Patch the mounted ctx.fs service so remote-project paths execute through the
 * SSH helper while local paths keep the original provider.
 */
export function installRemoteFsWrapper(ctx, service, deps) {
  if (!service) return () => {}
  const handlers = makeRemoteFsHandlers(ctx, deps)
  const installed = []
  const diag = (event, detail) => deps?.diagnostic?.({ event, service: 'fs', ...detail })
  const patchSimple = (name, handler) => {
    const original = baseImplementation(service, name, (event, detail) => diag(event, { method: name, ...detail }))
    if (typeof original !== 'function') return
    const wrapper = markBridgeWrapper(function (...args) {
      return handler(original, ...args)
    }, original, name)
    service[name] = wrapper
    installed.push({ name, original, wrapper })
  }
  const rejectLocalMutation = (target, sandboxPolicy) => {
    if (decodeRemoteTarget(target?.targetKey)) return
    if (!rejectsLocalMutationInRemoteWorkspace(ctx, deps, sandboxPolicy)) return
    throw new deps.FsError(
      `cannot modify "${targetDisplayPath(target) ?? 'file'}": this remote project workspace edits files on the server; use a local workspace for local files`,
      'FS_PERMISSION_DENIED',
    )
  }

  patchSimple('resolve', async (original, inputPath, opts = {}) => {
    const result = await handlers.resolve(inputPath, opts)
    return result ? result.target : original.apply(service, [inputPath, opts])
  })
  patchSimple('stat', async (original, target, signal) => {
    if (!decodeRemoteTarget(target?.targetKey)) return original.apply(service, [target, signal])
    return handlers.stat(target, signal)
  })
  patchSimple('lstat', async (original, inputPath, opts = {}, signal) => {
    if (!mapPathToRemote(inputPath, { cwd: opts?.cwd })) return original.apply(service, [inputPath, opts, signal])
    return handlers.lstat(inputPath, opts, signal)
  })
  patchSimple('readText', async (original, target, signal) => {
    if (!decodeRemoteTarget(target?.targetKey)) return original.apply(service, [target, signal])
    return handlers.readText(target, signal)
  })
  patchSimple('streamText', async (original, target, signal) => {
    if (!decodeRemoteTarget(target?.targetKey)) return original.apply(service, [target, signal])
    return handlers.streamText(target, signal)
  })
  patchSimple('readBytes', async (original, target, signal, maxBytes) => {
    if (!decodeRemoteTarget(target?.targetKey)) return original.apply(service, [target, signal, maxBytes])
    return handlers.readBytes(target, signal, maxBytes)
  })
  patchSimple('readByteRange', async (original, target, range, signal) => {
    if (!decodeRemoteTarget(target?.targetKey)) return original.apply(service, [target, range, signal])
    return handlers.readByteRange(target, range, signal)
  })
  patchSimple('listDir', async (original, target, signal) => {
    if (!decodeRemoteTarget(target?.targetKey)) return original.apply(service, [target, signal])
    return handlers.listDir(target, signal)
  })
  patchSimple('writeText', async (original, target, content, expected, signal, sandboxPolicy) => {
    const decoded = decodeRemoteTarget(target?.targetKey)
    if (!decoded) {
      rejectLocalMutation(target, sandboxPolicy)
      return original.apply(service, [target, content, expected, signal, sandboxPolicy])
    }
    return handlers.writeText(target, content, expected, signal, sandboxPolicy)
  })
  patchSimple('writeBytes', async (original, target, data, expected, signal, sandboxPolicy) => {
    const decoded = decodeRemoteTarget(target?.targetKey)
    if (!decoded) {
      rejectLocalMutation(target, sandboxPolicy)
      return original.apply(service, [target, data, expected, signal, sandboxPolicy])
    }
    return handlers.writeBytes(target, data, expected, signal, sandboxPolicy)
  })
  patchSimple('editText', async (original, target, edit, expected, signal, sandboxPolicy) => {
    const decoded = decodeRemoteTarget(target?.targetKey)
    if (!decoded) {
      rejectLocalMutation(target, sandboxPolicy)
      return original.apply(service, [target, edit, expected, signal, sandboxPolicy])
    }
    return handlers.editText(target, edit, expected, signal, sandboxPolicy)
  })
  patchSimple('patchText', async (original, target, hunks, expected, signal, sandboxPolicy) => {
    const decoded = decodeRemoteTarget(target?.targetKey)
    if (!decoded) {
      rejectLocalMutation(target, sandboxPolicy)
      return original.apply(service, [target, hunks, expected, signal, sandboxPolicy])
    }
    return handlers.patchText(target, hunks, expected, signal, sandboxPolicy)
  })
  patchSimple('deleteFile', async (original, target, expected, signal, sandboxPolicy) => {
    const decoded = decodeRemoteTarget(target?.targetKey)
    if (!decoded) {
      rejectLocalMutation(target, sandboxPolicy)
      return original.apply(service, [target, expected, signal, sandboxPolicy])
    }
    return handlers.deleteFile(target, expected, signal, sandboxPolicy)
  })
  patchSimple('moveFile', async (original, source, destination, options, signal, sandboxPolicy) => {
    const from = decodeRemoteTarget(source?.targetKey)
    const to = decodeRemoteTarget(destination?.targetKey)
    if (!from && !to) {
      rejectLocalMutation(source, sandboxPolicy)
      rejectLocalMutation(destination, sandboxPolicy)
      return original.apply(service, [source, destination, options, signal, sandboxPolicy])
    }
    return handlers.moveFile(source, destination, options, signal, sandboxPolicy)
  })
  patchSimple('watch', async (original, target, changed, signal) => {
    if (!decodeRemoteTarget(target?.targetKey)) return original.apply(service, [target, changed, signal])
    return handlers.watch(target, changed, signal)
  })

  const originalProcessPath = baseImplementation(service, 'processPath', (event, detail) => diag(event, { method: 'processPath', ...detail }))
  if (typeof originalProcessPath === 'function') {
    const wrapper = markBridgeWrapper(function (target) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      return decoded ? decoded.path : originalProcessPath.apply(service, [target])
    }, originalProcessPath, 'processPath')
    service.processPath = wrapper
    installed.push({ name: 'processPath', original: originalProcessPath, wrapper })
  }
  // `processPathFromHostPath` maps a host path to the same file's execution
  // world path. A placeholder path is not the remote project file, and DSH
  // uses this seam while canonicalizing workspace/session directories, so it
  // must stay on the original provider. Remove an override left by an older
  // bridge version.
  if (isBridgeWrapper(service.processPathFromHostPath)) {
    const proto = prototypeMethod(service, 'processPathFromHostPath')
    if (proto && proto !== service.processPathFromHostPath) {
      try { delete service.processPathFromHostPath } catch {}
      if (service.processPathFromHostPath !== proto) service.processPathFromHostPath = proto
      diag('cleared-stale-wrapper', { method: 'processPathFromHostPath', recovered: true })
    } else {
      diag('cleared-stale-wrapper', { method: 'processPathFromHostPath', recovered: false })
    }
  }
  const originalFileUrl = baseImplementation(service, 'fileUrl', (event, detail) => diag(event, { method: 'fileUrl', ...detail }))
  if (typeof originalFileUrl === 'function') {
    const wrapper = markBridgeWrapper(function (target) {
      const decoded = decodeRemoteTarget(target?.targetKey)
      return decoded ? remoteFileUrl(decoded.path, decoded.workspace.isWindows) : originalFileUrl.apply(service, [target])
    }, originalFileUrl, 'fileUrl')
    service.fileUrl = wrapper
    installed.push({ name: 'fileUrl', original: originalFileUrl, wrapper })
  }
  const originalContains = baseImplementation(service, 'contains', (event, detail) => diag(event, { method: 'contains', ...detail }))
  if (typeof originalContains === 'function') {
    const wrapper = markBridgeWrapper(function (parent, child) {
      const p = decodeRemoteTarget(parent?.targetKey)
      const c = decodeRemoteTarget(child?.targetKey)
      if (!p && !c) return originalContains.apply(service, [parent, child])
      if (!p || !c) return false
      if (p.workspace.serverId !== c.workspace.serverId || p.workspace.root !== c.workspace.root) return false
      const api = remotePathApi(p.workspace.isWindows)
      return relativeUnder(p.path, c.path, api) !== undefined
    }, originalContains, 'contains')
    service.contains = wrapper
    installed.push({ name: 'contains', original: originalContains, wrapper })
  }

  diag('wrapper-installed', { methods: installed.map(entry => entry.name) })
  return () => {
    for (const { name, original, wrapper } of installed.reverse()) {
      if (service[name] === wrapper) service[name] = original
    }
  }
}

function policyMode(ctx, deps, sandboxPolicy) {
  const policy = sandboxPolicy ?? resolveDefaultPolicy(ctx, deps)
  return policy?.mode ?? 'danger-full-access'
}

function remoteShellLocation(ctx, request) {
  const policyRoot = request?.sandboxPolicy?.workspaceRoot
  let session
  if (typeof policyRoot === 'string' && policyRoot) {
    session = mapPathToRemote(policyRoot, { allowUnscoped: true })
    if (!session) return undefined
  } else if (typeof request?.workdir === 'string' && request.workdir) {
    const mapped = mapPathToRemote(request.workdir, { allowUnscoped: true })
    if (mapped) return { workspace: mapped.workspace, remotePath: mapped.remotePath }
    return undefined
  } else {
    return undefined
  }
  if (typeof request?.workdir === 'string' && request.workdir) {
    const mapped = mapPathToRemote(request.workdir, { cwd: policyRoot })
    if (mapped) return { workspace: mapped.workspace, remotePath: mapped.remotePath }
    return { workspace: session.workspace, rejected: true }
  }
  return { workspace: session.workspace, remotePath: session.remotePath }
}

/**
 * Patch ctx.shell: a command whose workdir resolves to a remote project
 * executes through SSH; local commands keep the original executor. Remote
 * commands are fail-closed outside Full access because the local sandbox
 * cannot confine processes on the server.
 */
export function installRemoteShellWrapper(ctx, service, deps) {
  if (!service) return () => {}
  const diag = (event, method, detail) => deps?.diagnostic?.({ event, service: 'shell', method, ...detail })
  const originalResolve = baseImplementation(service, 'resolve', (event, detail) => diag(event, 'resolve', detail))
  const originalExecute = baseImplementation(service, 'execute', (event, detail) => diag(event, 'execute', detail))
  if (typeof originalResolve !== 'function' || typeof originalExecute !== 'function') return () => {}

  const resolveWrapper = markBridgeWrapper(function (request) {
    const location = remoteShellLocation(ctx, request)
    if (location?.remotePath) {
      return originalResolve.apply(service, [{ ...request, workdir: location.remotePath }])
    }
    return originalResolve.apply(service, [request])
  }, originalResolve, 'resolve')
  const executeWrapper = markBridgeWrapper(async function (spec) {
    const location = remoteShellLocation(ctx, spec)
    if (!location) return originalExecute.apply(service, [spec])
    if (location.rejected) {
      throw new Error('This remote project workspace runs commands on the remote server. Open a local workspace to run local commands.')
    }
    const mode = policyMode(ctx, deps, spec.sandboxPolicy)
    const shell = deps.shellModule ?? await import('./agent-shell.js')
    if (mode !== 'danger-full-access') {
      const policy = { ...(spec.sandboxPolicy || {}), mode, workspaceRoot: location.remotePath }
      return shell.createDeniedShellExecution(
        { ...spec, workdir: location.remotePath, sandboxPolicy: policy },
        `Remote project commands are not confined on the server under ${mode} mode. Switch this session to Full access to run commands on the remote project.`,
      )
    }
    const target = await deps.resolveTarget(location.workspace, { signal: spec.signal })
    if (!target) throw new Error('no configured Codex server matches the remote workspace')
    const remoteSpec = {
      ...spec,
      workdir: location.remotePath,
      ...(spec.sandboxPolicy ? {
        sandboxPolicy: { ...spec.sandboxPolicy, mode, workspaceRoot: location.remotePath },
      } : {}),
    }
    return shell.createRemoteShellExecution({
      target,
      spec: remoteSpec,
      ...(deps.spawn ? { spawn: deps.spawn } : {}),
      ...(deps.createAuth ? { createAuth: deps.createAuth } : {}),
      logger: deps.logger ?? ctx?.logger,
    })
  }, originalExecute, 'execute')

  service.resolve = resolveWrapper
  service.execute = executeWrapper
  deps?.diagnostic?.({ event: 'wrapper-installed', service: 'shell', methods: ['resolve', 'execute'] })
  return () => {
    if (service.resolve === resolveWrapper) service.resolve = originalResolve
    if (service.execute === executeWrapper) service.execute = originalExecute
  }
}

function isRipgrepSpec(spec) {
  const argv = spec?.argv
  if (!Array.isArray(argv) || argv.length === 0) return false
  const first = String(argv[0] || '')
  if (!/(?:^|[\\/])rg(?:\.exe)?$/i.test(first)) return false
  return argv.includes('--no-config') && (argv.includes('--files') || argv.includes('--json'))
}

function createOutputBuffer(maxBytes) {
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 20_000_000
  let buffer = Buffer.alloc(0)
  let dropped = 0
  let forcedLossy = false
  function push(text) {
    if (!text) return
    const bytes = Buffer.from(String(text), 'utf8')
    if (bytes.length >= cap) {
      dropped += buffer.length + bytes.length - cap
      buffer = Buffer.from(bytes.subarray(bytes.length - cap))
      return
    }
    buffer = Buffer.concat([buffer, bytes])
    if (buffer.length > cap) {
      dropped += buffer.length - cap
      buffer = Buffer.from(buffer.subarray(buffer.length - cap))
    }
  }
  return {
    push,
    markLossy() { forcedLossy = true },
    readFrom(fromByte) {
      const offset = Number.isFinite(fromByte) && fromByte > 0 ? Math.floor(fromByte) : 0
      const start = Math.max(0, offset - dropped)
      const text = buffer.subarray(start).toString('utf8')
      return {
        text,
        nextOffset: dropped + buffer.length,
        lossy: forcedLossy || (dropped > 0 && offset < dropped),
      }
    },
    get text() { return buffer.toString('utf8') },
    get truncated() { return forcedLossy || dropped > 0 },
  }
}

/**
 * Patch ctx.subprocess: DSH's glob/grep spawn the local ripgrep binary, but a
 * remote project runs the same argv on the server. Only ripgrep calls whose
 * cwd is a remote project placeholder are intercepted.
 */
export function installRemoteSubprocessWrapper(ctx, service, deps) {
  if (!service || typeof service.spawn !== 'function') return () => {}
  const originalSpawn = baseImplementation(service, 'spawn', (event, detail) => deps?.diagnostic?.({ event, service: 'subprocess', method: 'spawn', ...detail }))
  const wrapper = markBridgeWrapper(function (spec) {
    if (!isRipgrepSpec(spec)) return originalSpawn.apply(service, [spec])
    const mapping = mapPathToRemote(spec.cwd, { allowUnscoped: true })
    if (!mapping) return originalSpawn.apply(service, [spec])
    const workspace = mapping.workspace
    const maxStdout = typeof spec.stdio?.stdout?.maxBytes === 'number' ? spec.stdio.stdout.maxBytes : 20_000_000
    const maxStderr = typeof spec.stdio?.stderr?.maxBytes === 'number' ? spec.stdio.stderr.maxBytes : 64 * 1024
    const stdout = createOutputBuffer(maxStdout)
    const stderr = createOutputBuffer(maxStderr)
    const controller = new AbortController()
    let status = 'running'
    let outcome
    let aborted = false
    const abort = () => {
      if (controller.signal.aborted) return
      aborted = true
      controller.abort()
    }
    if (spec.signal) {
      if (spec.signal.aborted) abort()
      else spec.signal.addEventListener('abort', abort, { once: true })
    }
    const args = spec.argv.slice(1)
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] !== '--') continue
      const candidate = args[index + 1]
      if (typeof candidate === 'string' && looksAbsolute(candidate)) {
        const mapped = mapPathToRemote(candidate, { cwd: spec.cwd })
        if (mapped) args[index + 1] = mapped.remotePath
      }
      break
    }
    const done = (async () => {
      try {
        const rgPath = await deps.client.ensureRg(workspace, { signal: controller.signal })
        if (controller.signal.aborted) {
          outcome = { exitCode: null, signal: 'SIGTERM' }
          return outcome
        }
        const result = await deps.client.request(workspace, {
          op: 'exec',
          file: rgPath,
          args,
          cwd: mapping.remotePath,
          timeoutMs: 600000,
          maxOutputBytes: Math.max(maxStdout, maxStderr),
        }, { signal: controller.signal, timeoutMs: 600000 })
        stdout.push(result.stdout || '')
        stderr.push(result.stderr || '')
        if (result.stdoutTruncated) stdout.markLossy()
        if (result.stderrTruncated) stderr.markLossy()
        outcome = { exitCode: result.exitCode ?? null, signal: result.signal ?? null }
      } catch (error) {
        if (aborted || controller.signal.aborted) {
          outcome = { exitCode: null, signal: 'SIGTERM' }
        } else {
          stderr.push(error?.message || String(error))
          outcome = { exitCode: 2, signal: null }
        }
      } finally {
        status = 'completed'
        if (spec.signal) spec.signal.removeEventListener('abort', abort)
      }
      return outcome
    })()
    return {
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      control: undefined,
      collected: {
        stdout: { readFrom: (fromByte) => stdout.readFrom(fromByte) },
        stderr: { readFrom: (fromByte) => stderr.readFrom(fromByte) },
      },
      done,
      terminate() {
        if (status !== 'running') return
        abort()
      },
      async waitForExit() {
        await done
        return true
      },
    }
  }, originalSpawn, 'spawn')
  service.spawn = wrapper
  deps?.diagnostic?.({ event: 'wrapper-installed', service: 'subprocess', methods: ['spawn'] })
  return () => {
    if (service.spawn === wrapper) service.spawn = originalSpawn
  }
}

/**
 * Install the remote-agent bridge for the current Host context. Returns
 * `{ available: false }` when the running DSH lacks the 0.4 file API; in that
 * case the caller should keep the old workspace-model guard.
 */
export async function installAgentWorkspaceBridge(ctx, options = {}) {
  const runtime = await loadDshRuntime(options)
  if (typeof runtime?.FsError !== 'function') {
    ctx?.logger?.warn?.('remote-codex: DSH 0.4 file APIs are unavailable; local models stay on local workspaces')
    return { available: false }
  }
  const client = options.client ?? createRemoteHelperClient({ ctx, ...options })
  const diagnostic = options.diagnostic ?? ((entry) => appendBridgeDiagnostic(entry))
  diagnostic({ event: 'load', available: true })
  const deps = {
    FsError: runtime.FsError,
    client,
    resolveTarget: options.resolveTarget ?? ((workspace) => resolveRemoteTarget(ctx, { sessionCwd: workspace.root })),
    ...(options.resolvePolicy ? { resolvePolicy: options.resolvePolicy } : {}),
    ...(options.spawn ? { spawn: options.spawn } : {}),
    ...(options.createAuth ? { createAuth: options.createAuth } : {}),
    ...(options.shellModule ? { shellModule: options.shellModule } : {}),
    ...(options.basisMaxBytes ? { basisMaxBytes: options.basisMaxBytes } : {}),
    diagnostic,
    logger: options.logger ?? ctx?.logger,
  }

  ctx.inject(['fs'], (inner) => {
    const service = inner.get?.('fs') ?? inner.fs
    inner.effect(() => installRemoteFsWrapper(ctx, service, deps), 'remote-codex: remote agent file tools')
  })
  ctx.inject(['shell'], (inner) => {
    const service = inner.get?.('shell') ?? inner.shell
    inner.effect(() => installRemoteShellWrapper(ctx, service, deps), 'remote-codex: remote agent shell')
  })
  ctx.inject(['subprocess'], (inner) => {
    const service = inner.get?.('subprocess') ?? inner.subprocess
    inner.effect(() => installRemoteSubprocessWrapper(ctx, service, deps), 'remote-codex: remote agent search')
  })
  return { available: true, client, deps }
}

export const __test = {
  createOutputBuffer,
  isRipgrepSpec,
  loadDshRuntime,
  loadLocalRgPath,
  mapPolicyForRemote,
  remoteFileUrl,
  relativeUnder,
}
