// @local/dsh-remote-codex/remote-context
// Resolve which configured Codex server and remote directory a conversation
// belongs to. This plugin is standalone: workspace markers and server records
// are its own, not dsh-remote's.

export { discoverCodexCommand } from './remote-projects.js'
import { connectMapping } from '../projects/live-mapping.js'
import { resolveRemoteHome } from './remote-home.js'
import {
  findServer,
  readCodexWorkspaceMeta,
  readServerPassword,
  readServers,
} from '../server/server-config.js'

export const DEFAULT_COMMAND_TIMEOUT_MS = 600000

export function isRemoteWorkspaceCwd(cwd) {
  return readCodexWorkspaceMeta(cwd) !== undefined
}

/**
 * Classify a Session directory for model routing.
 * - remote-project: this plugin's placeholder for a server or Codex project.
 *   Only Remote Codex can edit the directory it stands for.
 * - mapped-local: a local folder exposed to Remote Codex through a live
 *   mapping. Its files are local, so either model is safe.
 * - local: every other directory.
 */
export function inspectWorkspace(cwd) {
  const meta = readCodexWorkspaceMeta(cwd)
  if (!meta) return { kind: 'local' }
  return { kind: meta.mapping ? 'mapped-local' : 'remote-project', meta }
}

export function isRemoteProjectWorkspace(cwd) {
  return inspectWorkspace(cwd).kind === 'remote-project'
}

/** Resolve the Session's workspace directory. */
export function resolveSessionCwd(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  try {
    const sessions = ctx?.get?.('sessions')
    const session = sessions?.get?.(sessionId)
    if (typeof session?.header?.cwd === 'string') return session.header.cwd
  } catch {}
  try {
    const agents = ctx?.get?.('agents')
    const agent = agents?.get?.(sessionId)
    if (typeof agent?.session?.header?.cwd === 'string') return agent.session.header.cwd
  } catch {}
  return undefined
}

function envPassword() {
  return process.env.DSH_REMOTE_CODEX_PASSWORD || process.env.TENCENT_CLOUD_PASSWORD || ''
}

async function targetFromServer(ctx, server, meta) {
  if (!server || !server.host) return undefined
  const password = (await readServerPassword(ctx, server.id)) || envPassword()
  const remotePath = meta && typeof meta.remotePath === 'string' && meta.remotePath.trim()
    ? meta.remotePath.trim()
    : (server.remotePath || '')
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
    remotePath,
    command: '',
    timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
    source: 'server',
    serverId: server.id,
    isWindows: /^[A-Za-z]:[\\/]/.test(remotePath),
  }
  if (!target.remotePath) {
    const home = await resolveRemoteHome(target)
    if (home) {
      target.remotePath = home.path
      target.isWindows = home.isWindows
    }
  }
  return target
}

/**
 * Resolve the configured server for a session workspace, or for an explicit
 * server id (catalog prefetch/test). Local workspaces return undefined.
 */
export async function resolveRemoteTarget(ctx, options = {}) {
  let server
  let meta
  if (options.serverId) {
    server = findServer(ctx, options.serverId)
  } else {
    const cwd = options.sessionCwd || resolveSessionCwd(ctx, options.sessionId)
    meta = readCodexWorkspaceMeta(cwd)
    if (meta) server = findServer(ctx, meta.serverId)
  }
  const target = await targetFromServer(ctx, server, meta)
  if (target && meta?.mapping) {
    target.mappingId = meta.mapping.id
    if (options.requireMount) {
      const signal = await connectMapping(server, target, meta.mapping)
      target.mountSignal = signal
      // Reuse the live transport's proof probe. An old Goal must never
      // initiate a fresh mount or follow a replacement transport.
      target.verifyMount = async () => {
        signal.throwIfAborted()
        const current = await connectMapping(server, target, meta.mapping)
        signal.throwIfAborted()
        if (current !== signal) throw new Error('Local mapping changed. Reopen the project.')
      }
    }
  }
  return target
}

/** Pick the first configured server for global model-catalog discovery. */
export async function resolveDefaultRemoteTarget(ctx) {
  const servers = readServers(ctx)
  for (const server of servers) {
    if (!server.host) continue
    const target = await resolveRemoteTarget(ctx, { serverId: server.id })
    if (target) return target
  }
  return undefined
}
