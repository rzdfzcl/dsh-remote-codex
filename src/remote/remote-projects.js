// @local/dsh-remote-codex/remote-projects
// Discover the project directories registered in the remote Codex config.
// The plugin turns each of them into one DSH workspace.

import { spawn } from 'node:child_process'
import { projectPathKey } from '../projects/project-path.js'
import { checkThread, findTaskTurn } from '../managed/thread-history.mjs'
import net from 'node:net'
import {
  FIRST_PORT as PERSISTENT_APP_SERVER_PORT, createRetirementMonitor, inspectServers, verifyServerVersion,
} from './persistent-server.js'
import {
  cmdQuote,
  createSshAuth,
  ensureHostKey,
  posixQuote,
  runSshCollect,
  sshArguments,
  sshForwardArguments,
} from './remote-ssh.js'

export const REQUEST_CLEARED = Symbol('server request cleared')

const COMMAND_CACHE_TTL_MS = 5 * 60 * 1000
const commandCache = new Map()
const APP_SERVER_TIMEOUT_MS = 20000
const THREAD_SYNC_TIMEOUT_MS = 60000
const GOAL_CONTROL_ACTIONS = new Set(['edit', 'pause', 'resume', 'clear', 'refresh'])

// Codex rejects unknown source-kind names, so list every variant the running
// app-server understands before filtering locally for interactive threads.
const THREAD_SOURCE_KINDS = [
  'cli',
  'vscode',
  'exec',
  'appServer',
  'subAgent',
  'subAgentReview',
  'subAgentCompact',
  'subAgentThreadSpawn',
  'subAgentOther',
  'unknown',
]
const INTERACTIVE_THREAD_SOURCES = new Set(['cli', 'vscode', 'appServer', 'unknown'])

function readConfigScript(target) {
  if (target.isWindows) {
    const ps = [
      '$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }',
      '$file = Join-Path $codexHome "config.toml"',
      'if (Test-Path -LiteralPath $file) { [Console]::Out.Write((Get-Content -Raw -LiteralPath $file)) }',
    ].join('; ')
    const encoded = Buffer.from(ps, 'utf16le').toString('base64')
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  }
  const inner = 'cat "${CODEX_HOME:-$HOME/.codex}/config.toml" 2>/dev/null || true'
  return `sh -lc '${inner.replace(/'/g, "'\\''")}'`
}

function normalizeRemotePath(value) {
  return projectPathKey(value)
}

function projectName(path) {
  const trimmed = String(path || '').replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || trimmed || 'Codex'
}

function unescapeTomlBasic(value) {
  return String(value || '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
}

/**
 * Parse the top-level `[projects.'<directory>']` entries of a Codex config.
 * Other config sections and nested project tables are ignored.
 * @param {string} text - remote Codex config.toml
 * @returns {{ path: string, name: string }[]} unique projects in file order
 */
export function parseCodexProjects(text) {
  const projects = []
  const seen = new Set()
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('[')) continue
    const match = line.match(/^\[\s*projects\s*\.\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*\]\s*(?:#.*)?$/)
    if (!match) continue
    const value = (match[1] !== undefined ? match[1] : unescapeTomlBasic(match[2])).trim()
    if (!value) continue
    const key = normalizeRemotePath(value)
    if (seen.has(key)) continue
    seen.add(key)
    projects.push({ path: value, name: projectName(value) })
  }
  return projects
}

/**
 * Read the remote Codex config.toml as text. A missing file reads as an empty
 * config; an unreachable host or failed command is an error.
 * @param {object} target - remote SSH target
 * @returns {Promise<string>}
 */
export async function readRemoteCodexConfig(target) {
  const result = await runSshCollect(target, readConfigScript(target), {
    timeoutMs: 15000,
    maxOutputChars: 200000,
  })
  if (result.exitCode !== 0) {
    const detail = String(result.stderr || result.output || '').trim().slice(0, 500)
    throw new Error(`remote Codex config read failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`)
  }
  return result.stdout
}

/**
 * Read the remote Codex config and return its registered projects.
 * Failure to read the config is an error so the caller can keep existing
 * workspaces instead of mistaking an unreachable host for an empty list.
 * @param {object} target - remote SSH target
 * @returns {Promise<{ path: string, name: string }[]>}
 */
export async function discoverCodexProjects(target) {
  return parseCodexProjects(await readRemoteCodexConfig(target))
}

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
    'if ($c -and $c.Source -and (Test-Path -LiteralPath $c.Source) -and $c.Source -notmatch "\\\\WindowsApps\\\\OpenAI\\.Codex_") { [Console]::Out.WriteLine($c.Source); exit 0 }',
    "$p = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1",
    'if ($p) {',
    "  $f = Join-Path $p.InstallLocation 'app\\resources\\codex.exe'",
    '  if (Test-Path -LiteralPath $f) { [Console]::Out.WriteLine($f); exit 0 }',
    '}',
    'if ($c -and $c.Source) { [Console]::Out.WriteLine($c.Source); exit 0 }',
    'exit 1',
  ].join('\n')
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
export async function discoverCodexCommand(ctx, target, refresh = false) {
  // Model discovery can copy an automatically discovered, versioned Store
  // path onto the target. Refresh those paths but respect custom commands.
  if (target.command && !(refresh && /[\\/]WindowsApps[\\/]OpenAI\.Codex_/i.test(target.command))) {
    return target.command
  }
  const key = `${target.host}:${target.port || 22}:${target.username || ''}`
  const cached = commandCache.get(key)
  if (!refresh && cached && Date.now() - cached.at < COMMAND_CACHE_TTL_MS) return cached.value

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

function appServerCommand(target, command) {
  return `${target.isWindows ? cmdQuote(command) : posixQuote(command)} app-server`
}

async function withCodexAppServer(target, work, options = {}) {
  const command = await discoverCodexCommand(undefined, target)
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : APP_SERVER_TIMEOUT_MS
  await ensureHostKey(target)
  const auth = await createSshAuth(target)
  let child
  try {
    child = spawn(target.sshBinary || 'ssh', sshArguments(target, appServerCommand(target, command)), {
      windowsHide: true,
      env: auth.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    await auth.cleanup()
    throw error
  }

  let buffer = ''
  let stderr = ''
  let nextId = 0
  const lifetime = new AbortController()
  const { signal } = lifetime
  const pending = new Map()

  // A transport failure ends the whole batch, including requests made by
  // per-thread error handlers after the original deadline has fired.
  const terminate = (error) => {
    if (signal.aborted) return
    lifetime.abort(error)
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
    try { child.stdin.end() } catch {}
    try { child.kill() } catch {}
  }
  const request = (method, params) => new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const id = ++nextId
    pending.set(id, { resolve, reject })
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    } catch (error) {
      terminate(error)
    }
  })

  child.stdin.on('error', terminate)
  child.stdout.on('error', terminate)
  child.stderr.on('error', terminate)
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000) })
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (!message || message.id === undefined) continue
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      if (message.error) {
        waiter.reject(new Error(String(message.error.message || 'Codex app server error')))
      } else {
        waiter.resolve(message.result)
      }
    }
  })
  child.on('error', terminate)
  child.on('close', () => {
    terminate(new Error(stderr.trim() || 'Codex app server exited.'))
  })
  const timer = setTimeout(() => {
    terminate(new Error(`Codex app server timed out after ${timeoutMs} ms.`))
  }, timeoutMs)

  try {
    await request('initialize', {
      clientInfo: { name: 'dsh-remote-codex', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    signal.throwIfAborted()
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
    return await work(request, signal)
  } finally {
    clearTimeout(timer)
    terminate(new Error('Codex app server query ended.'))
    await auth.cleanup()
  }
}

export function readAccountLimits(target) {
  return withCodexAppServer(target, async request => {
    const result = await request('account/rateLimits/read', {})
    return result?.rateLimitsByLimitId?.codex ?? result?.rateLimits
  }, { timeoutMs: 10000 })
}

function goalControlError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function findFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : 0
      server.close((error) => {
        if (error) reject(error)
        else if (!port) reject(new Error('Could not allocate a local loopback port.'))
        else resolve(port)
      })
    })
  })
}

export function waitForLocalPort(port, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let retry, socket, settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(retry)
      signal?.removeEventListener('abort', abort)
      socket?.destroy()
      if (error) reject(error)
      else resolve()
    }
    const abort = () => finish(signal.reason ?? new Error('SSH tunnel closed.'))
    const deadline = setTimeout(() => finish(new Error(
      `The SSH tunnel on local port ${port} did not become ready.`,
    )), timeoutMs)
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    const attempt = () => {
      if (settled) return
      let probe
      try { probe = net.connect({ host: '127.0.0.1', port }) }
      catch (error) { return finish(error) }
      socket = probe
      const failed = () => {
        if (settled || socket !== probe) return
        socket = undefined
        probe.destroy()
        retry = setTimeout(attempt, 300)
      }
      probe.once('connect', () => { if (socket === probe) finish() })
      probe.once('error', failed)
      probe.setTimeout(5000, failed)
    }
    attempt()
  })
}

function openCodexAppServerWebSocket(url, timeoutMs, options = {}) {
  if (typeof WebSocket !== 'function') {
    return Promise.reject(new Error('This DSH runtime does not provide a WebSocket client.'))
  }
  const ws = new WebSocket(url)
  let nextId = 0
  const pending = new Map()

  const rejectPending = (error) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    pending.clear()
  }
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`Codex app-server ${method} timed out.`))
    }, 30000)
    pending.set(id, { resolve, reject, timer })
    try {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    }
  })

  ws.addEventListener('message', (event) => {
    let message
    try { message = JSON.parse(String(event.data)) } catch { return }
    if (!message) return
    if (typeof message.method === 'string') {
      if (message.id === undefined) {
        try { options.onNotification?.(message) } catch {}
        return
      }
      if (typeof options.onServerRequest !== 'function') {
        options.onObservedRequest?.()
        return
      }
      Promise.resolve()
        .then(() => options.onServerRequest(message))
        .then((result) => {
          if (result === REQUEST_CLEARED || ws.readyState !== 1) return
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: result === undefined ? null : result }))
        })
        .catch((error) => {
          if (ws.readyState !== 1) return
          ws.send(JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: Number.isInteger(error?.code) ? error.code : -32603,
              message: String(error?.message || error),
            },
          }))
        })
      return
    }
    if (message.id === undefined || !pending.has(message.id)) return
    const waiter = pending.get(message.id)
    pending.delete(message.id)
    clearTimeout(waiter.timer)
    if (message.error) waiter.reject(Object.assign(new Error(String(message.error.message || 'Codex app-server error')), { rpcCode: message.error.code }))
    else waiter.resolve(message.result)
  })
  ws.addEventListener('close', (event) => {
    rejectPending(new Error(String(event?.reason || 'Codex app-server connection closed.')))
    try { options.onClose?.(event) } catch {}
  })
  ws.addEventListener('error', () => {
    rejectPending(new Error('Codex app-server WebSocket connection failed.'))
  })

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close() } catch {}
      reject(new Error('Timed out connecting to the remote Codex app-server.'))
    }, timeoutMs)
    let opened = false
    ws.addEventListener('open', () => {
      if (opened) return
      opened = true
      clearTimeout(timer)
      resolve({
        ws,
        request,
        close: () => {
          rejectPending(new Error('Codex app-server connection closed.'))
          try { ws.close() } catch {}
        },
      })
    }, { once: true })
    ws.addEventListener('error', () => {
      if (opened) return
      clearTimeout(timer)
      reject(new Error('Codex app-server WebSocket connection failed.'))
    }, { once: true })
  })
}

// DSH backend tunnel for the hosted HTTP service. The host and credential
// record are selected by the trusted workspace binding, not the browser.
export async function openHostedTaskHttpTunnel(target, remotePort) {
  if (!target?.serverId || !target.host || !Number.isSafeInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new Error('Invalid hosted task tunnel binding')
  }
  const localPort = await findFreeLocalPort()
  await ensureHostKey(target)
  const auth = await createSshAuth(target)
  const allowed = new Set(['PATH','HOME','USERPROFILE','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','LANG','LC_ALL',
    'PROGRAMDATA','APPDATA','LOCALAPPDATA','PATHEXT','COMSPEC','SSH_AUTH_SOCK','SSH_ASKPASS','SSH_ASKPASS_REQUIRE','DISPLAY'])
  const env = Object.fromEntries(Object.entries(auth.env || process.env).filter(([name,value]) =>
    allowed.has(name.toUpperCase()) && typeof value === 'string'))
  let tunnel, closed = false
  const readiness = new AbortController()
  const close = async () => {
    if (closed) return
    closed = true
    readiness.abort()
    try { tunnel?.kill() } catch {}
    await auth.cleanup()
  }
  try {
    tunnel = spawn(target.sshBinary || 'ssh', sshForwardArguments(target,localPort,remotePort), {
      env, windowsHide:true, stdio:['ignore','ignore','pipe'],
    })
    // Drain stderr without logging possibly sensitive host diagnostics.
    tunnel.stderr.resume()
    const exited = new Promise((_,reject) => {
      tunnel.once('error', reject)
      tunnel.once('close', () => reject(new Error('Hosted task SSH tunnel closed')))
    })
    await Promise.race([waitForLocalPort(localPort,20000,readiness.signal),exited])
    const isOpen = () => !closed && tunnel.exitCode === null && tunnel.signalCode === null
    if (!isOpen()) throw new Error('Hosted task SSH tunnel unavailable')
    tunnel.once('close',()=>void close())
    return { port:localPort, close, isOpen }
  } catch (error) {
    await close()
    throw error
  }
}

// The hosted worker already runs on the remote host. Reuse its local
// app-server endpoint; never launch one or expose it to non-loopback traffic.
export async function openHostedAppServerConnection(port = PERSISTENT_APP_SERVER_PORT, options = {}) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback app-server port')
  const client = await openCodexAppServerWebSocket(`ws://127.0.0.1:${port}`, 10000, options)
  try {
    const initialized = await client.request('initialize', {
      clientInfo: { name: options.clientName || 'dsh-remote-hosted-worker', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    client.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }))
    return { request: client.request, close: client.close, codexHome: initialized?.codexHome, userAgent: initialized?.userAgent }
  } catch (error) {
    client.close()
    throw error
  }
}

/**
 * Open a long-lived app-server connection through an SSH loopback tunnel.
 * Unlike withCodexAppServerWebSocket, the caller owns the returned handle and
 * must close it. Server requests (for example command approvals) are delivered
 * to options.onServerRequest and their resolved value is sent back as the
 * JSON-RPC result.
 */
export async function openCodexAppServerConnection(target, options = {}) {
  if (options.transport === 'daemon' || options.endpoint) return openTunnel(target, options)
  if (options.existingOnly) {
    const [endpoint] = await inspectServers(target)
    if (!endpoint) throw new Error('No existing Codex app-server.')
    return openTunnel(target, { ...options, endpoint })
  }
  return withCurrentServer(target, endpoint => openTunnel(target, { ...options, endpoint }))
}

const retirement = createRetirementMonitor(openTunnel)
export const stopServerRetirement = retirement.close

export async function withCurrentServer(target, connect) {
  const command = await discoverCodexCommand(undefined, target, true)
  return retirement.connect(target, command, connect)
}

async function openTunnel(target, options) {
  const proxy = options.transport === 'daemon'
  const command = proxy ? await discoverCodexCommand(undefined, target, true) : null
  const port = options.endpoint?.port
  let localPort = proxy ? 0 : await findFreeLocalPort()
  await ensureHostKey(target)
  const auth = await createSshAuth(target)
  const args = proxy
    ? sshArguments(target, appServerCommand(target, command) + ' proxy')
    : sshForwardArguments(target, localPort, port)
  const tunnel = spawn(target.sshBinary || 'ssh', args, {
    windowsHide: true,
    env: auth.env,
    stdio: proxy ? 'pipe' : ['ignore', 'ignore', 'pipe'],
  })
  let relay, socket
  let stderr = ''
  tunnel.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000)
  })
  let client
  let cleanupPromise
  let closeNotified = false
  let initializedSuccessfully = false
  const readiness = new AbortController()
  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        readiness.abort()
        try { if (client) client.close() } catch {}
        relay?.close()
        socket?.destroy()
        try { tunnel.kill() } catch {}
        try { await auth.cleanup() } catch {}
      })()
    }
    return cleanupPromise
  }
  const notifyClosed = (event) => {
    if (closeNotified) return
    closeNotified = true
    void cleanup()
    if (initializedSuccessfully) {
      try { options.onClose?.(event) } catch {}
    }
  }
  const exited = new Promise((_, reject) => {
    tunnel.once('error', reject)
    tunnel.once('close', () => {
      socket?.destroy()
      reject(new Error(stderr.trim() || 'SSH connection closed.'))
    })
  })
  const connect = async () => {
    if (proxy) {
      // app-server proxy carries raw WebSocket frames over SSH stdio.
      tunnel.stdin.on('error', () => socket?.destroy())
      relay = net.createServer((peer) => {
        if (socket || cleanupPromise) return peer.destroy()
        socket = peer
        relay.close()
        peer.on('error', () => peer.destroy())
        peer.pipe(tunnel.stdin)
        tunnel.stdout.pipe(peer)
      })
      await new Promise((resolve, reject) => {
        relay.once('error', reject)
        relay.listen(localPort, '127.0.0.1', resolve)
      })
      localPort = relay.address().port
    } else {
      await waitForLocalPort(localPort, Number(options.tunnelTimeoutMs) > 0 ? Number(options.tunnelTimeoutMs) : 20000, readiness.signal)
    }
    if (cleanupPromise) throw new Error('SSH connection closed.')
    client = await openCodexAppServerWebSocket(
      `ws://127.0.0.1:${localPort}`,
      Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : 10000,
      {
        onServerRequest: options.onServerRequest,
        onObservedRequest: options.onObservedRequest,
        onNotification: options.onNotification,
        onClose: (event) => notifyClosed(event),
      },
    )
    if (cleanupPromise) {
      client.close()
      throw new Error('SSH connection closed.')
    }
    const initialized = await client.request('initialize', {
      clientInfo: { name: options.clientName || 'dsh-remote-codex', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    if (options.endpoint?.version) verifyServerVersion(initialized, options.endpoint.version)
    client.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }))
    initializedSuccessfully = true
    return {
      codexHome: initialized?.codexHome,
      request: client.request,
      ws: client.ws,
      close: async () => {
        notifyClosed({})
        await cleanup()
      },
    }
  }
  try {
    return await Promise.race([connect(), exited])
  } catch (error) {
    if (error && !error.code && stderr.trim() && error.message !== stderr.trim()) {
      error.message = `${error.message} (${stderr.trim().slice(-400)})`
    }
    await cleanup()
    throw error
  }
}

async function loaded(request, threadId) {
  const seen = new Set()
  let cursor
  do {
    seen.add(cursor)
    const page = await request('thread/loaded/list', { cursor, limit: 100 })
    if (page.data.includes(threadId)) return true
    cursor = page.nextCursor
  } while (cursor && !seen.has(cursor))
  return false
}

// Probe only existing endpoints. Never retry a mutation on another server.
export async function openThreadConnection(target, threadId, options = {}) {
  let lastError
  const activation = options.requireCurrent && !options.existingOnly
  const candidates = [{ transport: 'daemon' }]
  while (candidates.length) {
    const { transport, endpoint } = candidates.shift()
    let connection
    let selected = false
    try {
      connection = await openCodexAppServerConnection(target, {
        ...options, transport, endpoint, existingOnly: true,
        ...(activation && endpoint ? { onServerRequest: undefined, onNotification: undefined } : {}),
        onClose: event => { if (selected) options.onClose?.(event) },
      })
      if (await loaded(connection.request, threadId)) {
        if (activation && endpoint) {
          // Do not issue goal/set on a replacement while an old writer
          // still has the thread loaded. Follow-up controls stay on the writer.
          return await withCurrentServer(target, current => {
            if (current.pid !== endpoint.pid || current.port !== endpoint.port ||
                current.stamp !== endpoint.stamp) {
              throw goalControlError('CODEX_THREAD_BUSY', 'The previous Codex server still owns this thread.')
            }
            return openTunnel(target,{...options,endpoint:current})
          })
        }
        selected = true
        return connection
      }
    } catch (error) {
      if (activation && endpoint) throw error
      lastError = error
    } finally {
      if (!selected) await connection?.close()
    }
    if (transport === 'daemon') {
      // A new Goal activation must not run on a retired plugin generation.
      // Monitoring, approvals and cancellation still follow the original writer.
      const endpoints = await inspectServers(target)
      for (const endpoint of endpoints) candidates.push({ transport: 'plugin', endpoint })
    }
  }
  if (options.existingOnly) {
    throw goalControlError('THREAD_UNAVAILABLE', 'No reachable Codex app-server has this thread loaded.' +
      (lastError ? ' ' + lastError.message : ''))
  }
  return openCodexAppServerConnection(target, options)
}

export async function operateLiveTurn(request, threadId, { action, turnId, text, cwd }, signal) {
  const { thread } = await request('thread/read', { threadId, includeTurns: true })
  if (thread.id !== threadId) throw new Error('Unexpected remote thread.')
  if (cwd && (thread.cwd || action !== 'status')) checkThread(thread, threadId, cwd)
  let turn = thread.turns?.at(-1)
  if (!turn && thread.status?.type === 'active') {
    const page = await request('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1 })
    turn = page.data[0]
  }
  const current = (!thread.status?.type || thread.status.type === 'active') &&
    turn?.status === 'inProgress' && turn.id ? turn.id : null
  if (action === 'status') return { turnId: current, status: thread.status?.type, flags: thread.status?.activeFlags || [] }
  if (!current || current !== turnId) throw goalControlError('TURN_CHANGED', 'Remote turn changed. Refresh its status.')
  if (action === 'steer' && typeof text === 'string' && text.trim()) {
    signal?.throwIfAborted()
    await request('turn/steer', { threadId, expectedTurnId: current, input: [{ type: 'text', text }] })
  } else if (action === 'interrupt') {
    await request('turn/interrupt', { threadId, turnId: current })
  } else throw new Error('Invalid remote turn action or empty instruction.')
  return { turnId: current }
}

async function withCodexAppServerWebSocket(target, threadId, work, options = {}) {
  const connection = await openThreadConnection(target, threadId, options)
  try {
    return await work(connection.request)
  } finally {
    await connection.close()
  }
}

export function assertGoalMount(target, submitted = false) {
  if (target.mountSignal?.aborted) {
    throw goalControlError('GOAL_MOUNT_REVOKED', submitted
      ? 'Mount access revoked during Goal update. Refresh its status before retrying.'
      : 'Mount access revoked. Reconnect the project before continuing the Goal.')
  }
}

export async function verifyGoalThread(target, threadId, request) {
  assertGoalMount(target)
  const result = await request('thread/read', { threadId, includeTurns: false })
  assertGoalMount(target)
  checkThread(result?.thread, threadId, target.remotePath)
  if (target.verifyMount) {
    await target.verifyMount()
    assertGoalMount(target)
  }
}

/**
 * Control the Goal stored on a remote Codex thread. The mutation is sent to
 * the remote app-server that owns the thread; DSH never creates a local Goal.
 * `origin: "user"` marks it as an explicit user action, matching Codex's Goal
 * protocol distinction between user and automatic lifecycle mutations.
 * @param {object} target - remote SSH target
 * @param {string} threadId - remote Codex thread id
 * @param {'edit'|'pause'|'resume'|'clear'|'refresh'} action - Goal mutation or read
 * @param {string} [objective] - new objective for `edit`
 * @param {Function} [resumeWithBridge] - runs the Goal update and thread resume on one approval connection
 * @returns {Promise<object|null>} updated normalized Goal, or null after clear
 */
export async function controlCodexThreadGoal(target, threadId, action, objective, resumeWithBridge) {
  const id = typeof threadId === 'string' ? threadId.trim() : ''
  if (!id) throw goalControlError('GOAL_INVALID_THREAD', 'A remote Codex thread id is required.')
  if (!GOAL_CONTROL_ACTIONS.has(action)) {
    throw goalControlError('GOAL_INVALID_ACTION', `Unsupported remote Goal action: ${String(action)}`)
  }
  let nextObjective
  if (action === 'edit') {
    nextObjective = typeof objective === 'string' ? objective.trim() : ''
    if (!nextObjective) throw goalControlError('GOAL_INVALID_OBJECTIVE', 'The Goal objective cannot be empty.')
    if (nextObjective.length > 4000) {
      throw goalControlError('GOAL_INVALID_OBJECTIVE', 'The Goal objective is too long (maximum 4000 characters).')
    }
  }

  try {
    const update = async (request) => {
      if (action === 'refresh') {
        const result = await request('thread/goal/get', { threadId: id })
        return normalizeCodexGoal(result && result.goal) || null
      }
      if (target.remotePath || target.mountSignal) await verifyGoalThread(target, id, request)
      assertGoalMount(target)
      if (action === 'clear') {
        await request('thread/goal/clear', { threadId: id, origin: 'user' })
        assertGoalMount(target, true)
        return null
      }
      const params = { threadId: id, origin: 'user' }
      if (action === 'edit') params.objective = nextObjective
      if (action === 'pause') params.status = 'paused'
      if (action === 'resume') params.status = 'active'
      const result = await request('thread/goal/set', params)
      assertGoalMount(target, true)
      const goal = normalizeCodexGoal(result && result.goal)
      if (!goal) throw new Error('Codex returned no Goal after the update.')
      if (action === 'resume' && !resumeWithBridge) {
        // Codex app-server records an active Goal but does not start a turn for
        // an idle thread. Resuming the thread lets the app-server schedule the
        // Goal continuation after its resume response.
        if (target.remotePath || target.mountSignal) await verifyGoalThread(target, id, request)
        assertGoalMount(target, true)
        await request('thread/resume', { threadId: id })
        assertGoalMount(target, true)
      }
      return goal
    }
    assertGoalMount(target)
    if (action === 'resume' && resumeWithBridge) return await resumeWithBridge(update)
    return await withCodexAppServerWebSocket(target, id, update, { requireCurrent: action === 'resume' })
  } catch (error) {
    const message = String(error?.message || error)
    if (/already has an active writer/i.test(message) || /thread-store conflict/i.test(message)) {
      throw goalControlError(
        'CODEX_THREAD_BUSY',
        'Another client is running this thread. Continue there or retry after it releases the thread.',
      )
    }
    if (error && typeof error === 'object' && error.code) throw error
    throw goalControlError('CODEX_GOAL_CONTROL_FAILED', message)
  }
}

/**
 * Read the Codex project list from a fresh app-server process over stdio.
 * Each project carries its ordered source folders, so the caller can keep
 * them together as one DSH workspace instead of one workspace per folder.
 * Failure (an older Codex, a missing project/list method, a timeout) rejects
 * and lets the caller fall back to the config.toml project entries.
 * @param {object} target - remote SSH target
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ id: string, name: string, roots: string[] }[]>}
 */
export async function discoverCodexProjectGroups(target, options = {}) {
  return withCodexAppServer(target, async (request) => {
    const projects = []
    const seenIds = new Set()
    const seenCursors = new Set()
    let cursor
    for (;;) {
      const result = await request('project/list', cursor ? { cursor } : {})
      for (const project of Array.isArray(result?.data) ? result.data : []) {
        if (!project || typeof project !== 'object') continue
        const id = typeof project.id === 'string' ? project.id : ''
        if (id && seenIds.has(id)) continue
        if (id) seenIds.add(id)
        const roots = (Array.isArray(project.roots) ? project.roots : [])
          .map((root) => root && typeof root.path === 'string' ? root.path.trim() : '')
          .filter(Boolean)
        if (roots.length === 0) continue
        projects.push({
          id,
          name: typeof project.name === 'string' ? project.name.trim() : '',
          roots,
        })
      }
      const next = result && typeof result.nextCursor === 'string' ? result.nextCursor : null
      if (!next || seenCursors.has(next)) break
      seenCursors.add(next)
      cursor = next
    }
    return projects
  }, options)
}

/**
 * Write a DSH workspace edit back to its Codex project. Only the changed
 * fields are sent; the project id keeps the identity stable across renames.
 * @param {object} target - remote SSH target
 * @param {string} projectId - Codex project id from project/list
 * @param {{ name?: string, roots?: string[] }} changes - fields changed in DSH
 * @param {{ timeoutMs?: number }} [options]
 */
export async function updateCodexProject(target, projectId, changes, options = {}) {
  const id = typeof projectId === 'string' ? projectId.trim() : ''
  if (!id) throw new Error('Codex project id is required.')
  const params = { projectId: id }
  if (changes && typeof changes.name === 'string' && changes.name.trim()) {
    params.name = changes.name.trim()
  }
  if (changes && Array.isArray(changes.roots)) {
    const roots = []
    const seen = new Set()
    for (const raw of changes.roots) {
      const value = typeof raw === 'string' ? raw : (raw && typeof raw.path === 'string' ? raw.path : '')
      const path = String(value || '').trim()
      const key = normalizeRemotePath(path)
      if (!path || !key || seen.has(key)) continue
      seen.add(key)
      roots.push({ path })
    }
    if (roots.length === 0) throw new Error('A Codex project needs at least one source folder.')
    params.roots = roots
  }
  if (Object.keys(params).length === 1) return undefined
  return withCodexAppServer(target, async (request) => {
    const result = await request('project/update', params)
    return result && result.project ? result.project : result
  }, options)
}

export async function deleteCodexProject(target, projectId, options = {}) {
  if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('Codex project id is required.')
  return withCodexAppServer(target, request => request('project/delete', { projectId }), options)
}

function rootDirectoryName(value) {
  return projectPathKey(value)
}

function normalizeThreadSummary(thread) {
  if (!thread || typeof thread !== 'object' || typeof thread.id !== 'string' || !thread.id) return undefined
  return {
    id: thread.id,
    name: typeof thread.name === 'string' ? thread.name : '',
    cwd: typeof thread.cwd === 'string' ? thread.cwd : '',
    source: thread.source,
    threadSource: typeof thread.threadSource === 'string' ? thread.threadSource : '',
    projectId: typeof thread.projectId === 'string' && thread.projectId ? thread.projectId : null,
    parentThreadId: typeof thread.parentThreadId === 'string' && thread.parentThreadId
      ? thread.parentThreadId
      : null,
    ephemeral: thread.ephemeral === true,
    originator: typeof thread.originator === 'string' ? thread.originator : '',
    createdAt: Number(thread.createdAt) || 0,
    updatedAt: Number(thread.updatedAt) || 0,
  }
}

function safeMessageContent(content) {
  if (!Array.isArray(content)) return undefined
  return content.map((block) => {
    if (!block || typeof block !== 'object') return { type: 'unknown' }
    if (block.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text }
    if (block.type === 'image') return { type: 'image' }
    return { type: typeof block.type === 'string' ? block.type : 'unknown' }
  })
}

// Read-only fallback for CLI streams and saved turns without a live RPC.
export function questionText(item) {
  if (!['request_user_input', 'request_user_input_async', 'requestUserInput',
    'item/tool/requestUserInput', 'tool/requestUserInput'].includes(item?.name || item?.tool || item?.method || item?.type)) return ''
  let args = item.arguments ?? item.params ?? item
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return '' }
  }
  if (!Array.isArray(args?.questions)) return ''
  return args.questions.map(q => {
    const title = q?.question || q?.title
    if (typeof title !== 'string') return ''
    const options = Array.isArray(q.options) ? q.options : []
    return [title, ...options.map(o => typeof o === 'string' ? o : o?.label)
      .filter(label => typeof label === 'string').map(label => '- ' + label)].join('\n')
  }).filter(Boolean).join('\n\n')
}

// Only the visible user/assistant messages are carried into DSH. Command,
// file-change and reasoning items stay in Codex, matching the plugin's live
// bridge, which also does not render Codex tool activity as DSH cards.
function visibleThreadItems(items) {
  const visible = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    if (item.type !== 'userMessage' && item.type !== 'agentMessage') {
      const text = questionText(item)
      if (text) visible.push({ type: 'agentMessage', id: item.id, text })
      continue
    }
    const entry = {
      type: item.type,
      id: typeof item.id === 'string' ? item.id : '',
      text: typeof item.text === 'string' ? item.text : '',
    }
    if (Array.isArray(item.content)) entry.content = safeMessageContent(item.content)
    if (typeof item.phase === 'string') entry.phase = item.phase
    if (Number.isFinite(Number(item.startedAtMs))) entry.startedAtMs = Number(item.startedAtMs)
    if (Number.isFinite(Number(item.completedAtMs))) entry.completedAtMs = Number(item.completedAtMs)
    visible.push(entry)
  }
  return visible
}

export function normalizeThreadDetail(thread) {
  const summary = normalizeThreadSummary(thread)
  if (!summary) return undefined
  return {
    ...summary,
    model: typeof thread.model === 'string' ? thread.model : '',
    turns: (Array.isArray(thread.turns) ? thread.turns : []).map((turn) => ({
      id: turn && typeof turn.id === 'string' ? turn.id : '',
      status: turn && typeof turn.status === 'string' ? turn.status : '',
      error: turn && turn.error && typeof turn.error === 'object'
        ? {
            message: typeof turn.error.message === 'string' ? turn.error.message : '',
            codexErrorInfo: typeof turn.error.codexErrorInfo === 'string' ? turn.error.codexErrorInfo : '',
          }
        : null,
      startedAt: turn && Number.isFinite(Number(turn.startedAt)) ? Number(turn.startedAt) : 0,
      completedAt: turn && Number.isFinite(Number(turn.completedAt)) ? Number(turn.completedAt) : 0,
      items: visibleThreadItems(turn && turn.items),
    })),
  }
}

function normalizeCodexGoal(goal) {
  if (!goal || typeof goal !== 'object') return undefined
  const objective = typeof goal.objective === 'string' ? goal.objective.trim() : ''
  if (!objective) return undefined
  const tokenBudget = goal.tokenBudget === null || goal.tokenBudget === undefined
    ? null
    : Number(goal.tokenBudget)
  return {
    threadId: typeof goal.threadId === 'string' ? goal.threadId : '',
    objective,
    status: typeof goal.status === 'string' ? goal.status : '',
    tokenBudget: tokenBudget !== null && Number.isFinite(tokenBudget) ? tokenBudget : null,
    tokensUsed: Number.isFinite(Number(goal.tokensUsed)) ? Number(goal.tokensUsed) : 0,
    timeUsedSeconds: Number.isFinite(Number(goal.timeUsedSeconds)) ? Number(goal.timeUsedSeconds) : 0,
    createdAt: Number.isFinite(Number(goal.createdAt)) ? Number(goal.createdAt) : 0,
    updatedAt: Number.isFinite(Number(goal.updatedAt)) ? Number(goal.updatedAt) : 0,
  }
}

/**
 * List every remote Codex thread, including the exec/subagent sources Codex
 * hides from its default interactive list. The returned metadata is the basis
 * for choosing which threads to import.
 * @param {object} target - remote SSH target
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<object[]>}
 */
export async function listCodexThreads(target, options = {}) {
  return withCodexAppServer(target, async (request) => {
    const threads = []
    const seenIds = new Set()
    const seenCursors = new Set()
    let cursor
    for (;;) {
      const params = { sourceKinds: THREAD_SOURCE_KINDS, limit: 100 }
      if (cursor) params.cursor = cursor
      const result = await request('thread/list', params)
      for (const thread of Array.isArray(result?.data) ? result.data : []) {
        const summary = normalizeThreadSummary(thread)
        if (!summary || seenIds.has(summary.id)) continue
        seenIds.add(summary.id)
        threads.push(summary)
      }
      const next = result && typeof result.nextCursor === 'string' ? result.nextCursor : null
      if (!next || seenCursors.has(next)) break
      seenCursors.add(next)
      cursor = next
    }
    return threads
  }, { timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : THREAD_SYNC_TIMEOUT_MS })
}

export async function hydrateThread(request, threadId, result) {
  if (result?.thread?.id !== threadId) throw new Error('Unexpected remote thread.')
  // Recent servers return metadata only even with includeTurns.
  if (result?.thread && !result.thread.turns?.length) {
    const turns = []
    const seen = new Set()
    let cursor
    do {
      seen.add(cursor)
      let page
      try {
        page = await request('thread/turns/list', {
          threadId, sortDirection: 'asc', itemsView: 'full', limit: 100, cursor,
        })
      } catch (error) {
        if (!cursor && /unknown method|method not found|unsupported method/i.test(error.message)) break
        throw error
      }
      turns.push(...page.data)
      cursor = page.nextCursor
    } while (cursor && !seen.has(cursor))
    result.thread.turns = turns
  }
  return result.thread
}

// A turn can finish and unload before a replacement server sees the
// reconnect. Read its persisted result without reactivating a dormant Goal.
export async function readTerminalTurn(target, threadId, turnId, read = withCodexAppServer) {
  if (!threadId || !turnId) return null
  return read(target, async request => {
    const result = await request('thread/read', { threadId, includeTurns: true })
    const thread = result?.thread
    if (thread?.id !== threadId) throw new Error('Unexpected remote thread.')
    if (target.remotePath) checkThread(thread, threadId, target.remotePath)
    const { turn } = await findTaskTurn(request, thread, { turnId })
    return ['completed','interrupted','failed'].includes(turn?.status) ? turn : null
  }, {timeoutMs: APP_SERVER_TIMEOUT_MS})
}

/**
 * Read one or more remote Codex threads in a single app-server process. The
 * result contains the thread metadata plus its visible user/assistant items.
 * @param {object} target - remote SSH target
 * @param {string[]} threadIds - remote thread ids
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ threads: object[], errors: { threadId: string, error: string }[], goals: Record<string, object>, goalErrors: { threadId: string, error: string }[] }>}
 */
export async function readCodexThreads(target, threadIds, options = {}) {
  const ids = []
  const seen = new Set()
  for (const raw of Array.isArray(threadIds) ? threadIds : []) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  if (ids.length === 0) return { threads: [], errors: [], goals: {}, goalErrors: [] }
  return withCodexAppServer(target, async (request, signal) => {
    const threads = []
    const errors = []
    const goals = {}
    const goalErrors = []
    for (const threadId of ids) {
      try {
        const result = await request('thread/read', { threadId, includeTurns: true })
        await hydrateThread(request, threadId, result)
        const detail = normalizeThreadDetail(result && result.thread)
        if (detail) threads.push(detail)
        else errors.push({ threadId, error: 'Codex returned no thread data.' })
      } catch (error) {
        signal.throwIfAborted()
        errors.push({ threadId, error: String(error?.message || error) })
      }
      try {
        const result = await request('thread/goal/get', { threadId })
        const goal = normalizeCodexGoal(result && result.goal)
        // A successful query with no goal is explicit null, distinct from a
        // failed query. Synchronization must not clear a DSH goal just because
        // the remote goal RPC failed.
        goals[threadId] = goal || null
      } catch (error) {
        signal.throwIfAborted()
        // Older Codex builds may not expose thread goals. Content sync must
        // continue even when no goal API is available.
        goalErrors.push({ threadId, error: String(error?.message || error) })
      }
    }
    return { threads, errors, goals, goalErrors }
  }, { timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : THREAD_SYNC_TIMEOUT_MS })
}

/**
 * Whether a listed Codex thread belongs to the app's interactive conversation
 * surface. Guardian/subagent threads have a parent or a structured source and
 * the plugin's own `codex exec` sessions use `exec`; none are new imports.
 * @param {object} thread - item from thread/list
 */
export function isInteractiveCodexThread(thread) {
  if (!thread || typeof thread !== 'object' || thread.ephemeral === true) return false
  if (typeof thread.parentThreadId === 'string' && thread.parentThreadId) return false
  if (typeof thread.source !== 'string' || !INTERACTIVE_THREAD_SOURCES.has(thread.source)) return false
  return true
}

/** Normalize a remote directory path for marker/thread cwd comparison. */
export function normalizeThreadCwd(value) {
  return rootDirectoryName(value)
}
