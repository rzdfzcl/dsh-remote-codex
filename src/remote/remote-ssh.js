// @local/dsh-remote-codex/remote-ssh
// Minimal SSH helpers around the local OpenSSH client. No third-party npm
// package is used, and no DSH package is imported from here.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const CONNECT_TIMEOUT_SECONDS = 15
const HOST_KEY_FAILURE = /REMOTE HOST IDENTIFICATION HAS CHANGED|POSSIBLE DNS SPOOFING|Host key for .+ has changed|Offending .+ key in|Host key verification failed/i

function sshBinary(target) {
  return target?.sshBinary || 'ssh'
}

function keygenBinary(target) {
  const binary = sshBinary(target)
  if (binary === 'ssh') return 'ssh-keygen'
  const sibling = join(dirname(binary), process.platform === 'win32' ? 'ssh-keygen.exe' : 'ssh-keygen')
  return existsSync(sibling) ? sibling : 'ssh-keygen'
}

function passwordConfigured(target) {
  return typeof target?.password === 'string' && target.password.length > 0
}

/** True when a failed SSH result was stopped by host key verification. */
export function isHostKeyFailure(result) {
  if (!result || result.exitCode === 0) return false
  return HOST_KEY_FAILURE.test(String(result.stderr || ''))
}

/** Only an explicitly configured password authorizes replacing a changed host key. */
export function canRebuildHostKey(target) {
  return passwordConfigured(target)
}

function sshAuthOptions(target) {
  const usePassword = passwordConfigured(target)
  const usePassphrase = typeof target?.passphrase === 'string' && target.passphrase.length > 0
  const args = []
  if (!usePassword && !usePassphrase) args.push('-o', 'BatchMode=yes')
  if (target?.privateKeyPath && !usePassword) args.push('-i', target.privateKeyPath)
  if (Array.isArray(target?.sshOptions)) args.push(...target.sshOptions)
  if (target?.port && Number(target.port) !== 22) args.push('-p', String(target.port))
  return args
}

function sshDestination(target) {
  return target.username ? `${target.username}@${target.host}` : target.host
}

function runLocal(command, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000
    let child
    let timer
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    try {
      child = spawn(command, args, {
        windowsHide: true,
        env: options.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ exitCode: -1, stdout: '', stderr: String(error?.message || error) })
      return
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ exitCode: -1, stdout, stderr: `${stderr}\n[timeout]`.trim() })
    }, timeoutMs)
    child.stdout?.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.stderr?.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => finish({
      exitCode: -1,
      stdout,
      stderr: `${stderr}\n${error.message || error}`.trim(),
    }))
    child.on('close', (code) => finish({ exitCode: code ?? -1, stdout, stderr }))
  })
}

function splitSshWords(value) {
  const words = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match
  while ((match = pattern.exec(String(value || '')))) words.push(match[1] ?? match[2] ?? match[3])
  return words
}

/**
 * Ask the real OpenSSH client which hostname, port and known_hosts files it
 * actually uses. That resolves ~/.ssh/config aliases, HostKeyAlias, ProxyJump
 * and custom UserKnownHostsFile options exactly as the connection will.
 */
async function hostKeyLookup(target) {
  const result = await runLocal(
    sshBinary(target),
    ['-G', ...sshAuthOptions(target), sshDestination(target)],
    { timeoutMs: 15000 },
  )
  const values = {}
  if (result.exitCode === 0) {
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = line.match(/^(\S+)\s+(.*)$/)
      if (match && !(match[1] in values)) values[match[1]] = match[2].trim()
    }
  }
  const port = Number(values.port) > 0 ? Number(values.port) : (Number(target?.port) || 22)
  const host = (values.hostkeyalias || values.hostname || target?.host || '').trim()
  const files = splitSshWords(values.userknownhostsfile)
  if (files.length === 0) files.push(join(homedir(), '.ssh', 'known_hosts'))
  return { host, port, files }
}

function knownHostsEntryName(host, port) {
  const name = String(host || '').toLowerCase()
  return port === 22 ? name : `[${name}]:${port}`
}

let hostKeyRecovery = Promise.resolve()

/**
 * Remove the stale known_hosts entries of a server so the next OpenSSH
 * connection with StrictHostKeyChecking=accept-new records the key it
 * presents. Only call this after a server with a configured password has
 * rejected its previously trusted host key. The OpenSSH client keeps the
 * previous file as known_hosts.old for manual recovery.
 */
export function recoverHostKey(target) {
  const run = async () => {
    if (!canRebuildHostKey(target)) return { recovered: false, reason: 'no-password' }
    const { host, port, files } = await hostKeyLookup(target)
    if (!host) return { recovered: false, reason: 'no-host' }
    const entry = knownHostsEntryName(host, port)
    let removed = false
    for (const file of files) {
      const result = await runLocal(
        keygenBinary(target),
        ['-R', entry, '-f', file],
        { timeoutMs: 15000 },
      )
      const output = `${result.stdout}\n${result.stderr}`
      if (result.exitCode === 0 && !/not found/i.test(output)) removed = true
    }
    return { recovered: removed, host, port, files, knownHosts: files[0], entry }
  }
  const next = hostKeyRecovery.then(run, run)
  hostKeyRecovery = next.then(() => {}, () => {})
  return next
}

function hostKeyRecoveredNotice(recovery) {
  return `[remote-codex] SSH host key for ${recovery.entry} changed; replaced the stale entry in ${recovery.knownHosts}.`
}

/**
 * Pre-flight for long-lived SSH children (tunnels, proxies, mount transports)
 * that cannot simply be re-spawned after start. When a password is configured
 * and the trusted host key no longer matches the server, drop the stale
 * known_hosts entry before spawning; the child then records the new key via
 * accept-new. Without a configured password the check is a no-op.
 */
export async function ensureHostKey(target) {
  if (!canRebuildHostKey(target)) return undefined
  const probe = await runLocal(sshBinary(target), [
    '-T',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes',
    '-o', 'PreferredAuthentications=none',
    '-o', `ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`,
    ...sshAuthOptions(target),
    sshDestination(target),
    'true',
  ], { timeoutMs: 20000 })
  if (!isHostKeyFailure(probe)) return undefined
  const recovery = await recoverHostKey(target)
  if (!recovery.recovered) return undefined
  console.warn(hostKeyRecoveredNotice(recovery))
  return recovery
}

export function posixQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/** Quote one cmd.exe word. Values here are paths, flags, or ids, not free text. */
export function cmdQuote(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`
}

/**
 * Build a temporary SSH_ASKPASS helper for password or key-passphrase
 * authentication. The secret is never put on a command line: the helper reads
 * it from a private temporary file and prints it.
 */
export async function createSshAuth(target) {
  const password = typeof target?.password === 'string' ? target.password : ''
  const passphrase = typeof target?.passphrase === 'string' ? target.passphrase : ''
  const secret = password || passphrase
  if (!secret) return { env: undefined, cleanup: async () => {} }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-codex-'))
  const isWindows = process.platform === 'win32'
  const askpass = join(dir, isWindows ? 'askpass.cmd' : 'askpass.sh')
  try {
    if (isWindows) {
      const ps1 = join(dir, 'askpass.ps1')
      await writeFile(ps1, `Write-Output '${secret.replace(/'/g, "''")}'`, 'utf8')
      await writeFile(askpass, `@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}"\r\n`, 'utf8')
    } else {
      await writeFile(askpass, `#!/bin/sh\nprintf '%s\\n' ${posixQuote(secret)}\n`, { encoding: 'utf8', mode: 0o700 })
    }
    return {
      env: { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'none' },
      cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}),
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

export function sshArguments(target, remoteScript) {
  const args = [
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`,
    ...sshAuthOptions(target),
    sshDestination(target),
  ]
  args.push(remoteScript)
  return args
}

/**
 * Build arguments for a localhost-only SSH port forward. Goal control talks to
 * a persistent app-server on the remote machine through this tunnel; the
 * app-server itself never listens on a public interface.
 * @param {object} target - remote SSH target
 * @param {number} localPort - local loopback port
 * @param {number} remotePort - remote loopback port
 * @returns {string[]}
 */
export function sshForwardArguments(target, localPort, remotePort) {
  const args = [
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    ...sshAuthOptions(target),
  ]
  args.push('-N', '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`)
  args.push(sshDestination(target))
  return args
}

function spawnSsh(target, remoteScript, env) {
  return spawn(target.sshBinary || 'ssh', sshArguments(target, remoteScript), {
    windowsHide: true,
    env: env || process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

async function runSshCollectOnce(target, remoteScript, options = {}) {
  const { signal, timeoutMs, maxOutputChars, input } = options
  const auth = await createSshAuth(target)
  return new Promise((resolve, reject) => {
    const child = spawnSsh(target, remoteScript, auth.env)
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      auth.cleanup()
      reject(Object.assign(new Error(`Remote command timed out after ${timeoutMs} ms.`), { code: 'TIMEOUT' }))
    }, timeoutMs || 600000)
    const abort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch {}
      auth.cleanup()
      reject(Object.assign(new Error('Remote command cancelled.'), { code: 'CANCELLED' }))
    }
    if (signal) {
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    // An SSH chunk can end in the middle of a multibyte JSON string.
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    child.stdin.on('error', () => {})
    try { child.stdin.end(input === undefined ? '' : String(input)) } catch {}
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', abort)
      auth.cleanup()
      reject(Object.assign(new Error(`Cannot start SSH client: ${error.message}`), { code: 'SSH_SPAWN_ERROR' }))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', abort)
      auth.cleanup()
      const max = maxOutputChars || 24000
      const combined = stdout + (stderr ? `\n[stderr]\n${stderr}` : '')
      resolve({
        exitCode: code ?? -1,
        output: (combined.slice(0, max) || '(no output)').trim(),
        truncated: combined.length > max,
        stdout,
        stderr,
      })
    })
  })
}

/**
 * Run one remote command and collect its output (tool calls, discovery, test).
 * If the server rejects its previously trusted host key and has a configured
 * password, replace the stale known_hosts entry once and retry.
 */
export async function runSshCollect(target, remoteScript, options = {}) {
  const result = await runSshCollectOnce(target, remoteScript, options)
  if (!isHostKeyFailure(result) || !canRebuildHostKey(target)) return result
  const recovery = await recoverHostKey(target)
  if (!recovery.recovered) return result
  const retried = await runSshCollectOnce(target, remoteScript, options)
  const notice = hostKeyRecoveredNotice(recovery)
  const stderr = retried.stderr ? `${retried.stderr.trimEnd()}\n${notice}` : notice
  const max = options.maxOutputChars || 24000
  const combined = retried.stdout + `\n[stderr]\n${stderr}`
  return {
    exitCode: retried.exitCode,
    output: (combined.slice(0, max) || '(no output)').trim(),
    truncated: combined.length > max,
    stdout: retried.stdout,
    stderr,
    hostKeyRebuilt: recovery,
  }
}

/**
 * Stream one remote command's stdout lines. Stdin carries the prompt, so long
 * Codex prompts never touch an 8k Windows command line. The caller owns the
 * mutable `state` object; after iteration it holds exitCode/stderr/aborted.
 */
export async function* runSshLines(target, remoteScript, options = {}) {
  const { signal, timeoutMs = 600000, input, state } = options
  const st = state || { exitCode: null, stderr: '', aborted: false, timedOut: false }
  let rebuilt
  for (let attempt = 0; ; attempt += 1) {
    st.exitCode = null
    st.signal = undefined
    st.stderr = ''
    st.aborted = false
    st.timedOut = false
    const auth = await createSshAuth(target)
    const child = spawnSsh(target, remoteScript, auth.env)
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let closed = false
    const closePromise = new Promise((resolve) => {
      child.on('close', (code, sig) => {
        closed = true
        st.exitCode = code ?? -1
        st.signal = sig
        resolve()
      })
      child.on('error', (error) => {
        st.stderr = `${st.stderr}\n[spawn error] ${error.message}`.slice(-16000)
        st.exitCode = -1
        closed = true
        resolve()
      })
    })
    child.stderr.on('data', (chunk) => {
      st.stderr = (st.stderr + chunk.toString('utf8')).slice(-16000)
    })
    child.stdin.on('error', () => {})
    const abort = () => {
      st.aborted = true
      if (!closed) { try { child.kill() } catch {} }
    }
    let timer
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        st.timedOut = true
        if (!closed) { try { child.kill() } catch {} }
      }, timeoutMs)
    }
    if (signal) {
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    try {
      try { child.stdin.end(input === undefined ? '' : String(input)) } catch {}
      for await (const line of reader) {
        yield line
      }
      if (!closed) await Promise.race([closePromise, new Promise((resolve) => setTimeout(resolve, 2000))])
    } finally {
      if (!closed) { try { child.kill() } catch {} }
      reader.close()
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', abort)
      await auth.cleanup()
    }
    const retry = attempt === 0
      && !st.aborted
      && !st.timedOut
      && canRebuildHostKey(target)
      && isHostKeyFailure({ exitCode: st.exitCode, stderr: st.stderr })
    if (!retry) {
      if (rebuilt) {
        st.stderr = `${st.stderr ? `${st.stderr.trimEnd()}\n` : ''}${hostKeyRecoveredNotice(rebuilt)}`.slice(-16000)
        st.hostKeyRebuilt = rebuilt
      }
      return
    }
    if (signal?.aborted) return
    const recovery = await recoverHostKey(target)
    if (!recovery.recovered) return
    rebuilt = recovery
  }
}
