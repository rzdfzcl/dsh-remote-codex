// @local/dsh-remote-codex/remote-ssh
// Minimal SSH helpers around the local OpenSSH client. No third-party npm
// package is used, and no DSH package is imported from here.

import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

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
  const args = ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15']
  const usePassword = typeof target.password === 'string' && target.password.length > 0
  const usePassphrase = typeof target.passphrase === 'string' && target.passphrase.length > 0
  if (!usePassword && !usePassphrase) args.push('-o', 'BatchMode=yes')
  if (target.privateKeyPath && !usePassword) args.push('-i', target.privateKeyPath)
  if (Array.isArray(target.sshOptions)) args.push(...target.sshOptions)
  if (target.port && Number(target.port) !== 22) args.push('-p', String(target.port))
  args.push(target.username ? `${target.username}@${target.host}` : target.host)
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
    '-o', 'ConnectTimeout=15',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
  ]
  const usePassword = typeof target.password === 'string' && target.password.length > 0
  const usePassphrase = typeof target.passphrase === 'string' && target.passphrase.length > 0
  if (!usePassword && !usePassphrase) args.push('-o', 'BatchMode=yes')
  if (target.privateKeyPath && !usePassword) args.push('-i', target.privateKeyPath)
  if (Array.isArray(target.sshOptions)) args.push(...target.sshOptions)
  if (target.port && Number(target.port) !== 22) args.push('-p', String(target.port))
  args.push('-N', '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`)
  args.push(target.username ? `${target.username}@${target.host}` : target.host)
  return args
}

function spawnSsh(target, remoteScript, env) {
  return spawn(target.sshBinary || 'ssh', sshArguments(target, remoteScript), {
    windowsHide: true,
    env: env || process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

/** Run one remote command and collect its output (tool calls, discovery, test). */
export async function runSshCollect(target, remoteScript, options = {}) {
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
 * Stream one remote command's stdout lines. Stdin carries the prompt, so long
 * Codex prompts never touch an 8k Windows command line. The caller owns the
 * mutable `state` object; after iteration it holds exitCode/stderr/aborted.
 */
export async function* runSshLines(target, remoteScript, options = {}) {
  const { signal, timeoutMs = 600000, input, state } = options
  const st = state || { exitCode: null, stderr: '', aborted: false, timedOut: false }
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
}
