import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import { findServer, readCodexWorkspaceMeta, serverWorkspaceDir, workspaceRoot } from './server-config.js'
import { resolveRemoteTarget } from '../remote/remote-context.js'
import { runSshCollect } from '../remote/remote-ssh.js'
import { mappedRevealPath } from '../projects/live-mapping.js'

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

// DSH may send a path already expanded against the local placeholder.
function projectPath(cwd, path) {
  if (typeof path !== 'string') throw new Error('Invalid workspace path')
  if (!isAbsolute(path)) return path
  const rel = relative(cwd, path)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return path
  return rel.split(sep).join('/') || '.'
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
  for (const op of ['list', 'stat', 'read', 'readBytes']) {
    const original = files[op]
    if (typeof original !== 'function') continue
    const descriptor = Object.getOwnPropertyDescriptor(files, op)
    const wrapped = async function (scope, path, ...args) {
      const cwd = scope?.workspaceRoot
      if (!cwd || relative(workspaceRoot(), dirname(dirname(cwd))) !== '') {
        return original.apply(this, arguments)
      }
      const meta = readCodexWorkspaceMeta(cwd)
      if (!meta?.remotePath || meta.mapping) return original.apply(this, arguments)
      const server = findServer(ctx, meta.serverId)
      if (!server || relative(serverWorkspaceDir(server), dirname(cwd)) !== '') {
        throw new Error('Unknown remote workspace')
      }
      const target = await resolveRemoteTarget(ctx, { sessionCwd: cwd })
      // Both credential lookup and SSH can outlive the original binding.
      function checkBinding() {
        const current = readCodexWorkspaceMeta(cwd)
        const endpoint = findServer(ctx, server.id)
        if (disposed || scope.workspaceRoot !== cwd || !target || !endpoint ||
            current?.mapping || current?.serverId !== server.id || current.remotePath !== meta.remotePath ||
            target.serverId !== server.id || target.remotePath !== meta.remotePath ||
            endpoint.dirName !== server.dirName ||
            ['host', 'port', 'username', 'privateKeyPath'].some(key => endpoint[key] !== target[key])) {
          throw new Error('Remote workspace changed')
        }
      }
      checkBinding()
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
      const result = await load(target, request, args[op === 'read' || op === 'readBytes' ? 1 : 0])
      checkBinding()
      return result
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
    restore.forEach(dispose => dispose())
  }
}
