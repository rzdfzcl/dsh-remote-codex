// @local/dsh-remote-codex/remote-context
// Resolve which remote host and directory a conversation belongs to.
//
// A remote workspace created by dsh-remote contains `.dsh-remote-meta.json`
// at its local mirror root. That metadata is the source of truth for the SSH
// host, port, user and remote directory. The matching dsh-remote machine entry
// supplies the already-saved SSH credential. Without a remote workspace the
// plugin's own Host settings remain a fallback for local-workspace tool calls.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readConfig, legacyRunDefaults, readPassword } from './host-config.js'
import { posixQuote, runSshCollect } from './remote-ssh.js'

export function readRemoteWorkspaceMeta(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const file = join(cwd, '.dsh-remote-meta.json')
  try {
    if (!existsSync(file)) return undefined
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    if (!meta || typeof meta.host !== 'string' || meta.host.length === 0) return undefined
    const port = Number(meta.port)
    return {
      host: meta.host,
      port: Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.trunc(port) : 22,
      username: typeof meta.username === 'string' ? meta.username : '',
      remotePath: typeof meta.remotePath === 'string' ? meta.remotePath : '',
      alias: typeof meta.alias === 'string' ? meta.alias : '',
    }
  } catch {
    return undefined
  }
}

export function isRemoteWorkspaceCwd(cwd) {
  return readRemoteWorkspaceMeta(cwd) !== undefined
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function readMachines() {
  try {
    const parsed = JSON.parse(readFileSync(join(dshHome(), 'remote-workspaces', 'machines.json'), 'utf8'))
    if (Array.isArray(parsed?.list)) return parsed.list
    if (Array.isArray(parsed)) return parsed
    return []
  } catch {
    return []
  }
}

function pathKey(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** Find the dsh-remote machine entry that owns this workspace. */
function findMachine(meta) {
  const alias = meta.alias || ''
  let best
  let bestScore = 0
  for (const machine of readMachines()) {
    if (!machine || typeof machine !== 'object') continue
    let score = 0
    if (alias && (machine.name === alias || machine.host === alias)) score += 4
    if (machine.host === meta.host || machine.name === meta.host) score += 4
    if (machine.username && machine.username === meta.username) score += 1
    if (machine.port && Number(machine.port) === Number(meta.port)) score += 1
    if (machine.workspace && meta.remotePath && pathKey(machine.workspace) === pathKey(meta.remotePath)) score += 2
    if (score > bestScore) {
      bestScore = score
      best = machine
    }
  }
  return bestScore >= 4 ? best : undefined
}

/** Resolve the Session's workspace directory (local mirror for remote workspaces). */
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

/**
 * Resolve host + auth + remote directory for one operation.
 * @returns {Promise<object|undefined>} undefined when nothing is configured.
 */
export async function resolveRemoteTarget(ctx, config, options = {}) {
  const cfg = readConfig(ctx, config)
  const legacy = legacyRunDefaults(ctx, config)
  const cwd = options.cwdOverride || options.sessionCwd || resolveSessionCwd(ctx, options.sessionId)
  const meta = options.meta || readRemoteWorkspaceMeta(cwd)
  const isWindowsPath = (value) => /^[A-Za-z]:[\\/]/.test(value || '')

  if (meta) {
    const machine = findMachine(meta)
    let password = typeof machine?.password === 'string' ? machine.password : ''
    const privateKeyPath = typeof machine?.privateKeyPath === 'string' ? machine.privateKeyPath : ''
    const passphrase = typeof machine?.passphrase === 'string' ? machine.passphrase : ''
    const useAgent = Boolean(machine?.useAgent)
    if (!password && !privateKeyPath && !useAgent) {
      password = (await readPassword(ctx)) || envPassword()
    }
    const remotePath = options.cwdOverride || meta.remotePath || legacy.remoteCwd || ''
    return {
      host: meta.host,
      port: meta.port,
      username: meta.username,
      password,
      privateKeyPath,
      passphrase,
      useAgent,
      sshBinary: '',
      sshOptions: [],
      remotePath,
      command: '',
      timeoutMs: cfg.timeoutMs,
      maxOutputChars: cfg.maxOutputChars,
      source: 'workspace',
      workspaceCwd: cwd,
      isWindows: isWindowsPath(remotePath) || isWindowsPath(legacy.command),
    }
  }

  if (!cfg.host) return undefined
  const remotePath = options.cwdOverride || legacy.remoteCwd || ''
  return {
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    password: (await readPassword(ctx)) || envPassword(),
    privateKeyPath: cfg.privateKeyPath,
    passphrase: '',
    useAgent: false,
    sshBinary: '',
    sshOptions: [],
    remotePath,
    command: legacy.command || '',
    timeoutMs: cfg.timeoutMs,
    maxOutputChars: cfg.maxOutputChars,
    source: 'settings',
    workspaceCwd: cwd,
    isWindows: isWindowsPath(remotePath) || isWindowsPath(legacy.command),
  }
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

/**
 * Find the remote Codex CLI without requiring the user to type a versioned
 * WindowsApps path. Results are cached briefly per SSH endpoint. When the
 * remote platform is not known from the workspace path, both platforms are
 * tried so the settings fallback works for Windows and POSIX hosts alike.
 */
export async function discoverCodexCommand(ctx, target, config) {
  const legacy = legacyRunDefaults(ctx, config)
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
  if (!command) command = legacy.command || 'codex'
  commandCache.set(key, { value: command, at: Date.now() })
  return command
}
