// @local/dsh-remote-codex/remote-context
// Resolve which configured Codex server and remote directory a conversation
// belongs to. This plugin is standalone: workspace markers and server records
// are its own, not dsh-remote's.

import { posixQuote, runSshCollect } from './remote-ssh.js'
import {
  findServer,
  readCodexWorkspaceMeta,
  readServerPassword,
  readServers,
} from './server-config.js'

export const DEFAULT_COMMAND_TIMEOUT_MS = 600000

export function isRemoteWorkspaceCwd(cwd) {
  return readCodexWorkspaceMeta(cwd) !== undefined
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
    remotePath,
    command: '',
    timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
    source: 'server',
    serverId: server.id,
    isWindows: /^[A-Za-z]:[\\/]/.test(remotePath),
  }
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
  return targetFromServer(ctx, server, meta)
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

const commandCache = new Map()
const COMMAND_CACHE_TTL_MS = 5 * 60 * 1000

function pickCodexPath(stdout) {
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^warning\b/i.test(line) || /^error\b/i.test(line)) continue
    if (/(^|[\\/])codex(\.exe|\.cmd|\.bat)?$/i.test(line)) return line
  }
  return ''
}

async function findWindowsCodex(target) {
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    '$c = Get-Command codex',
    'if ($c -and $c.Source) { [Console]::Out.WriteLine($c.Source); exit 0 }',
    "$p = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1",
    'if ($p) {',
    "  $f = Join-Path $p.InstallLocation 'app\\resources\\codex.exe'",
    '  if (Test-Path -LiteralPath $f) { [Console]::Out.WriteLine($f); exit 0 }',
    '}',
    'exit 1',
  ].join('; ')
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  const result = await runSshCollect(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`, {
    timeoutMs: 30000,
    maxOutputChars: 4000,
  })
  return pickCodexPath(result.stdout)
}

async function findPosixCodex(target) {
  const result = await runSshCollect(target, `sh -lc ${posixQuote('command -v codex 2>/dev/null || true')}`, {
    timeoutMs: 30000,
    maxOutputChars: 4000,
  })
  return pickCodexPath(result.stdout)
}

/** Find the remote Codex CLI without requiring a versioned WindowsApps path. */
export async function discoverCodexCommand(ctx, target) {
  if (target.command) return target.command
  const key = `${target.host}:${target.port || 22}:${target.username || ''}`
  const cached = commandCache.get(key)
  if (cached && Date.now() - cached.at < COMMAND_CACHE_TTL_MS) return cached.value

  let command = ''
  const tryWindows = async () => {
    try { return await findWindowsCodex(target) } catch { return '' }
  }
  const tryPosix = async () => {
    try { return await findPosixCodex(target) } catch { return '' }
  }
  if (target.isWindows) {
    command = await tryWindows()
    if (!command) command = await tryPosix()
  } else {
    command = await tryPosix()
    if (!command) command = await tryWindows()
  }
  if (!command) command = 'codex'
  commandCache.set(key, { value: command, at: Date.now() })
  return command
}
