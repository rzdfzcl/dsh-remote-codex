// @local/dsh-remote-codex
// Host plugin: run Codex CLI on an SSH remote host through the local OpenSSH
// client, without depending on dsh-remote or third-party npm packages.
//
// The settings page configures the SSH host and limits; the remote run
// options (Codex command, working directory, approval mode) are chosen per
// conversation from the composer control and stored in a Host-side session
// store (see session-options.js). The remote_codex tool reads both.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readConfig,
  legacyRunDefaults,
  saveConfig,
  describePassword,
  readPassword,
  storePassword,
} from './host-config.js'
import { createRunOptionsStore, normalizeRunOptions } from './session-options.js'

export const inject = ['tools']

function fail(message, code) {
  const error = new Error(message)
  if (code) error.code = code
  return error
}

function winQuote(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`
}

function posixQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

function buildRemoteScript(config, prompt, model, sandbox, isWindows) {
  const args = ['exec', '--skip-git-repo-check', '--color', 'never']
  if (config.approvalMode) args.push(config.approvalMode)
  if (sandbox) args.push('--sandbox', sandbox)
  if (model) args.push('--model', model)
  if (Array.isArray(config.extraArgs)) args.push(...config.extraArgs)
  const token = randomUUID().replace(/-/g, '')
  const encoded = Buffer.from(prompt, 'utf8').toString('base64')
  const cmd = config.command || 'codex'

  if (isWindows) {
    const base = `${config.remoteCwd || 'C:\\'}\\.dsh-remote-codex-${token}`
    const b64 = `${base}.b64`
    const input = `${base}.prompt`
    const lines = [
      `cd /d ${winQuote(config.remoteCwd || 'C:\\')}`,
      `echo ${encoded}>${winQuote(b64)}`,
      `certutil -decode ${winQuote(b64)} ${winQuote(input)} >nul`,
      `del /q ${winQuote(b64)} >nul 2>&1`,
      `${cmd.startsWith('"') ? cmd : winQuote(cmd)} ${args.map(winQuote).join(' ')} < ${winQuote(input)}`,
      `exit /b %ERRORLEVEL%`
    ]
    return lines.join(' && ')
  }

  const promptFile = `/tmp/.dsh-remote-codex-${token}.prompt`
  const parts = []
  if (config.remoteCwd) parts.push(`cd ${posixQuote(config.remoteCwd)} || exit 127`)
  parts.push(`printf '%s' ${posixQuote(encoded)} | base64 -d > ${posixQuote(promptFile)} || exit 127`)
  parts.push(`trap 'rm -f ${posixQuote(promptFile)}' EXIT`)
  parts.push(`exec ${posixQuote(cmd)} ${args.map(posixQuote).join(' ')} < ${posixQuote(promptFile)}`)
  return parts.join(' && ')
}

function runSsh(config, remoteScript, signal, env) {
  return new Promise((resolve, reject) => {
    const args = ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15']
    if (config.privateKeyPath) args.push('-i', config.privateKeyPath)
    if (Array.isArray(config.sshOptions)) args.push(...config.sshOptions)
    if (config.port && Number(config.port) !== 22) args.push('-p', String(config.port))
    const target = config.username ? `${config.username}@${config.host}` : config.host
    args.push(target, remoteScript)

    const child = spawn(config.sshBinary || 'ssh', args, { windowsHide: true, env })
    let stdout = ''
    let stderr = ''
    let settled = false
    const cleanup = signal
      ? (() => {
          const onAbort = () => {
            if (!settled) {
              child.kill()
              reject(fail('Remote Codex execution cancelled.', 'CANCELLED'))
              settled = true
            }
          }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
          return () => signal.removeEventListener('abort', onAbort)
        })()
      : () => {}

    const timer = setTimeout(() => {
      if (!settled) {
        child.kill()
        reject(fail(`Remote Codex execution timed out after ${config.timeoutMs} ms.`, 'TIMEOUT'))
        settled = true
      }
    }, config.timeoutMs || 600000)

    const done = (error, exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      const max = config.maxOutputChars || 24000
      const combined = stdout + (stderr ? `\n[stderr]\n${stderr}` : '')
      const output = combined.slice(0, max)
      if (error) return reject(error)
      resolve({ exitCode, output: output.trim() || '(no output)', truncated: combined.length > max })
    }

    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', err => done(fail(`Cannot start SSH client: ${err.message}`, 'SSH_SPAWN_ERROR')))
    child.on('close', code => done(null, code ?? -1))
  })
}

async function withAskpass(secret, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-codex-'))
  const isWindows = process.platform === 'win32'
  const askpass = join(dir, isWindows ? 'askpass.cmd' : 'askpass.sh')
  const ps1 = isWindows ? join(dir, 'askpass.ps1') : ''
  const script = isWindows
    ? `@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}"\r\n`
    : `#!/bin/sh\nprintf '%s\\n' ${posixQuote(secret)}\n`
  try {
    if (isWindows) await writeFile(ps1, `Write-Output '${secret.replace(/'/g, "''")}'`, 'utf8')
    await writeFile(askpass, script, { encoding: 'utf8', mode: 0o700 })
    const env = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'none' }
    return await fn(env)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function createRemoteCodexTool(getConfig, getPassword, getRunOptions) {
  return {
    name: 'remote_codex',
    description: 'Run Codex CLI on the configured SSH remote host and return its final answer. Runs with the remote run options chosen in this conversation (approval mode, remote working directory, command); configure the SSH host in the Remote Codex settings.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task instructions for Codex.' },
        cwd: { type: 'string', description: 'Remote working directory override for this call.' },
        model: { type: 'string', description: 'Codex model override.' },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Codex sandbox policy for shell commands.'
        }
      },
      required: ['prompt']
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          exitCode: { type: 'integer' },
          output: { type: 'string' },
          truncated: { type: 'boolean' }
        },
        required: ['exitCode', 'output']
      },
      render: (args, value) => [{ type: 'text', text: `Codex exit ${value.exitCode}\n${value.output}` }]
    },
    execute: async (args, exec) => {
      const cfg = getConfig()
      if (!cfg.host) throw fail('Remote Codex host is not configured. Set host in the Remote Codex plugin settings.', 'NOT_CONFIGURED')
      const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
      const run = getRunOptions(sessionId)
      const merged = {
        ...cfg,
        command: run.command || 'codex',
        remoteCwd: args.cwd ? String(args.cwd) : run.remoteCwd,
        approvalMode: run.approvalMode,
      }
      const isWindows = /^[A-Za-z]:[\\/]/.test(merged.remoteCwd || '') || /^[A-Za-z]:[\\/]/.test(merged.command || '')
      const remoteScript = buildRemoteScript(merged, args.prompt, args.model, args.sandbox, isWindows)
      const password = await getPassword()
      if (password) {
        return withAskpass(password, (env) => runSsh(merged, remoteScript, exec.signal, env))
      }
      return runSsh(merged, remoteScript, exec.signal)
    }
  }
}

// ---------- Host API (one handler for Web and Desktop carriers) ----------

function jsonResponse(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function parseBody(bodyText) {
  try {
    return bodyText.trim() ? JSON.parse(bodyText) : {}
  } catch {
    return undefined
  }
}

async function handleApi(ctx, state, url, method, bodyText) {
  try {
    const parsed = new URL(url, 'http://localhost')
    const pathname = parsed.pathname
    if (pathname === '/dsh-remote-codex/config') {
      if (method === 'GET') {
        return jsonResponse(200, { ok: true, config: state.getConfig(), password: await describePassword(ctx) })
      }
      if (method === 'POST') {
        const body = parseBody(bodyText)
        if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
        const saved = await saveConfig(ctx, { ...state.getConfig(), ...(body.config || {}) })
        return jsonResponse(200, { ok: true, config: saved })
      }
      return jsonResponse(405, { ok: false, error: 'method not allowed' })
    }
    if (pathname === '/dsh-remote-codex/password') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      await storePassword(ctx, body.password)
      return jsonResponse(200, { ok: true, password: await describePassword(ctx) })
    }
    if (pathname === '/dsh-remote-codex/test') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const cfg = state.getConfig()
      if (!cfg.host) return jsonResponse(400, { ok: false, error: 'host is not configured' })
      const password = await readPassword(ctx)
      const run = (env) => runSsh(cfg, 'echo DSH_REMOTE_CODEX_OK', undefined, env)
      const result = password ? await withAskpass(password, run) : await run(undefined)
      const ok = result.exitCode === 0 && result.output.includes('DSH_REMOTE_CODEX_OK')
      return jsonResponse(200, { ok, exitCode: result.exitCode, output: result.output })
    }
    if (pathname === '/dsh-remote-codex/session-options') {
      if (method === 'GET') {
        const sessionId = parsed.searchParams.get('sessionId') || ''
        if (!sessionId) return jsonResponse(400, { ok: false, error: 'sessionId is required' })
        return jsonResponse(200, { ok: true, options: state.runOptions.get(sessionId) })
      }
      if (method === 'POST') {
        const body = parseBody(bodyText)
        if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (!sessionId) return jsonResponse(400, { ok: false, error: 'sessionId is required' })
        const options = state.runOptions.set(sessionId, normalizeRunOptions(body.options && typeof body.options === 'object' ? body.options : body, state.runOptions.get(sessionId)))
        return jsonResponse(200, { ok: true, options })
      }
      return jsonResponse(405, { ok: false, error: 'method not allowed' })
    }
    return jsonResponse(404, { ok: false, error: 'not found' })
  } catch (error) {
    return jsonResponse(400, { ok: false, error: String(error?.message || error) })
  }
}

function readNodeBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > 256 * 1024) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(buf)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function registerConfigRoutes(ctx, state) {
  const apiPaths = [
    '/dsh-remote-codex/config',
    '/dsh-remote-codex/password',
    '/dsh-remote-codex/test',
    '/dsh-remote-codex/session-options',
  ]

  // Web carrier: plain HTTP routes on the Web server, guarded by DSH's own
  // browser admission (auth defaults to "required").
  ctx.inject(['webServer'], (inner) => {
    const webServer = inner.get('webServer')
    inner.effect(() => {
      const disposers = []
      for (const path of apiPaths) {
        try {
          disposers.push(webServer.register({
            kind: 'exact',
            path,
            handler: async (req, res) => {
              const bodyText = req.method === 'POST' ? await readNodeBody(req).catch(() => '') : ''
              const response = await handleApi(ctx, state, req.url || path, req.method || 'GET', bodyText)
              const text = await response.text()
              res.writeHead(response.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              res.end(text)
            },
          }))
        } catch (error) {
          ctx.logger?.warn?.(`remote-codex: route ${path} not registered: ${error?.message || error}`)
        }
      }
      return () => { for (const dispose of disposers) dispose?.() }
    }, 'dsh-remote-codex: web routes')
  })

  // Desktop carrier (dsh-app: protocol): exact Fetch routes on the shared API.
  ctx.inject(['connection'], (inner) => {
    const connection = inner.get('connection')
    if (typeof connection?.fetch?.register !== 'function') return
    inner.effect(() => {
      const disposers = []
      for (const path of apiPaths) {
        try {
          disposers.push(connection.fetch.register({
            path: '/api' + path,
            methods: ['GET', 'POST'],
            requestBody: 'buffered',
            fetch: async (request) => {
              const bodyText = request.method === 'POST' ? await request.text() : ''
              // The Fetch route is mounted under /api; handleApi matches the plugin path without it.
              const url = new URL(request.url, 'http://localhost')
              return handleApi(ctx, state, path + url.search, request.method, bodyText)
            },
          }))
        } catch (error) {
          ctx.logger?.warn?.(`remote-codex: fetch route ${path} not registered: ${error?.message || error}`)
        }
      }
      return () => Promise.all(disposers.map((dispose) => dispose?.().catch?.(() => {})))
    }, 'dsh-remote-codex: connection fetch routes')
  })
}

export async function apply(ctx, config) {
  const getConfig = () => readConfig(ctx, config)
  const getPassword = () => readPassword(ctx)
  const runOptions = createRunOptionsStore(legacyRunDefaults(ctx, config))
  const state = { getConfig, runOptions }

  ctx.effect(() => {
    const tool = createRemoteCodexTool(getConfig, getPassword, (sessionId) => runOptions.get(sessionId))
    return ctx.tools.register(tool)
  })

  registerConfigRoutes(ctx, state)
}