import timers from 'node:timers/promises'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { findServer, readCodexWorkspaceMeta, serverWorkspaceDir, workspaceRoot } from './server-config.js'
import { resolveRemoteTarget } from '../remote/remote-context.js'
import { runSshCollect } from '../remote/remote-ssh.js'
import { mappedRevealPath } from '../projects/live-mapping.js'
import { relativeProjectFile } from '../projects/project-path.js'
import { taskStatus } from '../tasks/task-workspaces.js'

export function installMappedReveal(service) {
  const controller = service.typertRemote?.service ?? service
  const original = controller.openWorkspacePath
  if (typeof original !== 'function') return () => {}
  const descriptor = Object.getOwnPropertyDescriptor(controller, 'openWorkspacePath')
  controller.openWorkspacePath = wrapped
  async function wrapped(request, ...args) {
    if (request?.action === 'reveal') {
      const path = mappedRevealPath(request.path)
      if (path !== request.path) request = { ...request, path }
    }
    return original.call(this, request, ...args)
  }
  return () => {
    if (controller.openWorkspacePath !== wrapped) return
    if (descriptor) Object.defineProperty(controller, 'openWorkspacePath', descriptor)
    else delete controller.openWorkspacePath
  }
}

const reader = readFileSync(new URL('../remote/read-workspace.cjs', import.meta.url), 'utf8')

// The sidebar builds absolute child paths from the session's displayed cwd.
// The host may have canonicalized that cwd (junctions, Windows short names).
function sameDirectory(a, b) {
  if (relative(a, b) === '') return true
  try { return relative(realpathSync.native(a), realpathSync.native(b)) === '' }
  catch { return false }
}

function projectPath(cwd, path) {
  if (typeof path !== 'string') throw new Error('Invalid workspace path')
  if (!isAbsolute(path)) return path
  function child(root) {
    const rel = relative(root, path)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return
    return rel.split(sep).join('/') || '.'
  }
  const direct = child(cwd)
  if (direct !== undefined) return direct
  // Only resolve trusted roots locally. Children exist on the SSH host.
  const registered = join(workspaceRoot(), basename(dirname(resolve(cwd))), basename(cwd))
  if (sameDirectory(registered, cwd)) {
    return child(registered) ?? child(realpathSync.native(cwd)) ?? path
  }
  return path
}

// DSH 0.4 passes a WorkspaceLocation. Native calls must retain its host
// selection and any other fields, including when translating SSHFS paths.
function mappedLocation(location, cwd) {
  const path = typeof location === 'string' ? location : location?.path
  const local = mappedRevealPath(path, cwd)
  if (local === path) return location
  return typeof location === 'string' ? local : { ...location, path: local }
}

export async function remoteFile(target, request, signal, run = runSshCollect) {
  signal?.throwIfAborted()
  const payload = Buffer.from(JSON.stringify({ ...request, root: target.remotePath })).toString('base64')
  const result = await run(target, 'node --input-type=commonjs -', {
    input: reader + "\npreview(JSON.parse(Buffer.from('" + payload + "', 'base64').toString()))\n",
    signal, timeoutMs: 30000,
  })
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || 'Remote file preview failed')
  const reply = JSON.parse(result.stdout)
  if (reply.error) throw new Error(reply.error)
  if (request.op === 'readBytes') reply.data = Buffer.from(reply.data, 'base64')
  return reply
}

// The gateway looks up methods on the service for each invocation. Keep its
// invocation receiver for native calls and restore the service on unload.
export function installRemoteFiles(ctx, service, load = remoteFile) {
  const files = service.typertRemote?.service ?? service
  const restore = []
  let disposed = false
  const lifetime = new AbortController()
  // Hand off the initial snapshot to the first request following ready.
  // Never reuse it across workspaces, endpoints or subsequent refreshes.
  const snapshots = new Map()
  function scopeRoot(scope, location) {
    if (location?.hostId !== undefined) return
    // The gateway supplies authorized roots. Never infer a local binding
    // from the session header when a host-specific scope was supplied.
    if (scope?.roots !== undefined) {
      const local = scope.roots.filter(root => root.host.kind === 'local')
      return local.length === 1 ? local[0].rootDir : undefined
    }
    return scope?.workspaceRoot
  }
  function remoteMeta(cwd) {
    if (!cwd || !sameDirectory(workspaceRoot(), dirname(dirname(resolve(cwd))))) return
    const meta = readCodexWorkspaceMeta(cwd)
    if (meta?.remotePath && !meta.mapping) return meta
  }

  async function bind(scope, cwd, meta, location) {
    const server = findServer(ctx, meta.serverId)
    if (!server || !sameDirectory(serverWorkspaceDir(server), dirname(resolve(cwd)))) {
      throw new Error('Unknown remote workspace')
    }
    const project = await resolveRemoteTarget(ctx, { sessionCwd: cwd })
    const sessionId = scope.sessionId
    const previewRoot = () => (sessionId && taskStatus(sessionId, project)?.cwd) || project?.remotePath
    const target = { ...project, remotePath: previewRoot() }
    // Both credential lookup and SSH can outlive the original binding.
    function checkBinding() {
      const current = readCodexWorkspaceMeta(cwd)
      const endpoint = findServer(ctx, server.id)
      if (disposed || scopeRoot(scope, location) !== cwd || scope.sessionId !== sessionId || !project || !endpoint ||
          current?.mapping || current?.serverId !== server.id || current.remotePath !== meta.remotePath ||
          target.serverId !== server.id || project.remotePath !== meta.remotePath || previewRoot() !== target.remotePath ||
          endpoint.dirName !== server.dirName ||
          ['host', 'port', 'username', 'privateKeyPath'].some(key => endpoint[key] !== target[key])) {
        throw new Error('Remote workspace changed')
      }
    }
    return async (request, signal) => {
      checkBinding()
      signal?.throwIfAborted()
      // Older activity records carry absolute remote paths. Resource paths
      // with a base file must stay relative to that file's directory.
      if (request.baseFile !== undefined) request.baseFile = relativeProjectFile(target.remotePath, request.baseFile)
      else request.path = relativeProjectFile(target.remotePath, request.path)
      const key = JSON.stringify([cwd, target.serverId, target.host, target.port, target.username,
        target.privateKeyPath, target.remotePath, request.path || '.', request.maxEntries])
      if (request.op !== 'observe' || request.initial) {
        const snapshot = snapshots.get(key)
        snapshots.delete(key)
        if ((request.op === 'list' || request.op === 'stat') &&
            snapshot && !snapshot.signal.aborted && performance.now() < snapshot.expires &&
            snapshot[request.op]) return snapshot[request.op]
      }
      const result = await load(target, request, signal)
      checkBinding()
      if (request.initial && !signal.aborted && (result.list || result.stat)) {
        if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value)
        snapshots.set(key, { list: result.list, stat: result.stat, signal, expires: performance.now() + 1000 })
        return { absolutePath: result.absolutePath, version: result.version }
      }
      return result
    }
  }

  for (const op of ['list', 'stat', 'read', 'readBytes', 'changes']) {
    const original = files[op]
    if (typeof original !== 'function') continue
    const descriptor = Object.getOwnPropertyDescriptor(files, op)
    const wrapped = op === 'changes' ? async function* (scope, location, signal) {
      const cwd = scopeRoot(scope, location)
      const meta = remoteMeta(cwd)
      if (!meta) {
        yield* original.call(this, scope, cwd ? mappedLocation(location, cwd) : location, signal)
        return
      }
      // DSH starts the initial directory listing only after the ready frame.
      const stop = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])])
      if (stop.aborted) return
      try {
        const path = typeof location === 'string' ? location : location.path
        const query = await bind(scope, cwd, meta, location)
        const request = { op: 'observe', path: projectPath(cwd, path) }
        let previous = await query({ ...request, initial: true, maxEntries: files.config.maxEntries }, stop)
        if (stop.aborted) return
        yield { kind: 'ready' }
        while (!stop.aborted) {
          await timers.setTimeout(10000, undefined, { signal: stop })
          const change = await query(request, stop)
          if (stop.aborted) return
          if (change.version !== previous.version) yield { kind: 'change', change }
          previous = change
        }
      } catch (error) {
        if (!stop.aborted) throw error
      } finally {
        for (const [key, snapshot] of snapshots) {
          if (snapshot.signal === stop) snapshots.delete(key)
        }
      }
    } : async function (scope, location, ...args) {
      const cwd = scopeRoot(scope, location)
      if (!cwd) return original.apply(this, arguments)
      const meta = remoteMeta(cwd)
      if (!meta) {
        if (op === 'readBytes' && args[0]?.baseFile !== undefined) {
          const baseFile = mappedRevealPath(args[0].baseFile, cwd)
          if (baseFile !== args[0].baseFile) args[0] = { ...args[0], baseFile }
        } else {
          location = mappedLocation(location, cwd)
        }
        return original.call(this, scope, location, ...args)
      }
      const path = typeof location === 'string' ? location : location.path
      const query = await bind(scope, cwd, meta, location)
      const { maxBytes, maxLines, maxEntries, maxFileBytes } = files.config
      const request = { op, path: projectPath(cwd, path), maxBytes, maxEntries, maxFileBytes }
      const options = args[0] ?? {}
      if (op === 'read') {
        request.offset = options.offset ?? 1
        request.limit = options.limit ?? maxLines
        if (!Number.isSafeInteger(request.offset) || request.offset < 1 ||
            !Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > maxLines) {
          throw new Error('Invalid line range')
        }
      }
      if (op === 'readBytes') {
        if (options.baseFile !== undefined) {
          request.path = path.replaceAll('\\', '/')
          if (!request.path || /^(?:\/|[a-z][a-z\d+.-]*:)/i.test(request.path)) {
            throw new Error('Expected a relative resource path')
          }
          request.baseFile = projectPath(cwd, options.baseFile)
        }
        if (options.range) {
          request.offset = options.range.offset ?? 0
          request.length = options.range.length ?? maxBytes
          if (!Number.isSafeInteger(request.offset) || request.offset < 0 ||
              !Number.isSafeInteger(request.length) || request.length < 1 || request.length > maxBytes ||
              !Number.isSafeInteger(request.offset + request.length)) throw new Error('Invalid byte range')
        }
      }
      return query(request, args[op === 'read' || op === 'readBytes' ? 1 : 0])
    }
    files[op] = wrapped
    restore.push(() => {
      if (files[op] !== wrapped) return
      if (descriptor) Object.defineProperty(files, op, descriptor)
      else delete files[op]
    })
  }
  return () => {
    disposed = true
    lifetime.abort()
    snapshots.clear()
    restore.forEach(dispose => dispose())
  }
}
