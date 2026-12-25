// @local/dsh-remote-codex
// Host plugin: use Codex CLI on the remote host that owns the selected remote
// workspace, as the conversation's model backend. It also keeps the optional
// remote_codex tool and the Host settings page as a fallback for local
// workspaces. No dsh-remote package is imported and no third-party npm package
// is required; the local OpenSSH client is the transport.

import {
  readConfig,
  saveConfig,
  describePassword,
  readPassword,
  storePassword,
} from './host-config.js'
import {
  resolveRemoteTarget,
  discoverCodexCommand,
  isRemoteWorkspaceCwd,
} from './remote-context.js'
import { runSshCollect } from './remote-ssh.js'
import {
  RemoteCodexAdapter,
  REMOTE_CODEX_PROVIDER,
  REMOTE_CODEX_MODEL,
  buildCodexRemoteScript,
} from './codex-bridge.js'
import {
  getCodexModelCatalog,
  resolveDefaultRemoteTarget,
} from './remote-models.js'

export const inject = ['tools', 'llm']

function fail(message, code) {
  const error = new Error(message)
  if (code) error.code = code
  return error
}

function createRemoteCodexTool(ctx, config) {
  return {
    name: 'remote_codex',
    description: 'Run Codex CLI on the remote host that owns the current remote workspace (or the configured fallback SSH host) and return its final answer. Codex uses its own remote configuration, model, and tools.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task instructions for Codex.' },
        cwd: { type: 'string', description: 'Remote working directory override for this call.' },
        model: { type: 'string', description: 'Codex model override. Omit to use the remote Codex configuration.' },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Codex sandbox policy override. Omit to use the remote Codex configuration.'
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
      render: (_args, value) => [{ type: 'text', text: `Codex exit ${value.exitCode}\n${value.output}` }]
    },
    execute: async (args, exec) => {
      const sessionCwd = exec?.agent?.session?.header?.cwd
      const target = await resolveRemoteTarget(ctx, config, {
        sessionCwd,
        cwdOverride: args?.cwd ? String(args.cwd) : undefined,
        forTool: true,
      })
      if (!target) {
        throw fail('Remote Codex host is not configured. Select a remote workspace or set a host in the Remote Codex plugin settings.', 'NOT_CONFIGURED')
      }
      const command = await discoverCodexCommand(ctx, target, config)
      target.command = command
      const extraArgs = []
      if (args?.model) extraArgs.push('--model', String(args.model))
      if (args?.sandbox) extraArgs.push('--sandbox', String(args.sandbox))
      const remoteScript = buildCodexRemoteScript(target, command, { extraArgs })
      const result = await runSshCollect(target, remoteScript, {
        signal: exec?.signal,
        input: String(args?.prompt ?? ''),
        timeoutMs: target.timeoutMs,
        maxOutputChars: target.maxOutputChars,
      })
      return { exitCode: result.exitCode, output: result.output, truncated: Boolean(result.truncated) }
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
      const target = await resolveRemoteTarget(ctx, state.rawConfig, {})
      if (!target) return jsonResponse(400, { ok: false, error: 'host is not configured' })
      const result = await runSshCollect(target, 'echo DSH_REMOTE_CODEX_OK', {
        timeoutMs: target.timeoutMs,
        maxOutputChars: target.maxOutputChars,
      })
      const ok = result.exitCode === 0 && result.output.includes('DSH_REMOTE_CODEX_OK')
      return jsonResponse(200, { ok, exitCode: result.exitCode, output: result.output })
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
  const state = { getConfig, rawConfig: config }

  // Register the remote Codex provider used by conversations in remote workspaces.
  const adapter = new RemoteCodexAdapter(ctx, () => config)
  ctx.effect(() => {
    const handle = ctx.llm.registerAdapter([REMOTE_CODEX_PROVIDER], adapter)
    return () => handle()
  }, 'dsh-remote-codex: LLM adapter')

  // A conversation in a dsh-remote workspace automatically starts on the
  // remote Codex provider when its agent is created or resumed. The selected
  // model comes from remote Codex's own model catalog (for example GPT-6.2
  // Sol), not a synthetic "Codex" entry. A user-selected real catalog model is
  // preserved for a live session; the user can switch it in DSH's model selector.
  ctx.on('agent/created', async (payload) => {
    try {
      const agent = payload && payload.agent
      const header = agent?.session?.header
      if (header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0) return
      if (!isRemoteWorkspaceCwd(header?.cwd)) return
      const target = await resolveRemoteTarget(ctx, config, { sessionCwd: header.cwd })
      if (!target) return
      let catalog
      try {
        catalog = await getCodexModelCatalog(ctx, config, target)
      } catch (error) {
        ctx.logger?.warn?.(`remote-codex: remote model discovery failed: ${error?.message || error}`)
      }
      const current = agent?.model?.current?.()
      if (current && current.provider === REMOTE_CODEX_PROVIDER && catalog && !catalog.fallback
        && catalog.models.some((model) => model.id === current.model)) {
        return
      }
      const model = catalog?.defaultModel || catalog?.models?.[0]?.id || REMOTE_CODEX_MODEL
      if (current && current.provider === REMOTE_CODEX_PROVIDER && current.model === model) return
      agent?.model?.select?.({ provider: REMOTE_CODEX_PROVIDER, model })
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: failed to select remote Codex model: ${error?.message || error}`)
    }
  })

  ctx.effect(() => ctx.tools.register(createRemoteCodexTool(ctx, config)), 'dsh-remote-codex: tool')

  // Discover the remote Codex catalog at startup so DSH's model selector lists
  // the same models as remote Codex even before the first new conversation.
  // Also upgrade live conversations that still carry the old synthetic id.
  void (async () => {
    try {
      const target = await resolveDefaultRemoteTarget(ctx, config)
      if (!target) return
      const catalog = await getCodexModelCatalog(ctx, config, target)
      if (!catalog || catalog.fallback) return
      const model = catalog.defaultModel || catalog.models[0]?.id || REMOTE_CODEX_MODEL
      const agents = ctx.get?.('agents')
      const list = typeof agents?.list === 'function' ? agents.list() : []
      for (const agent of list) {
        try {
          const header = agent?.session?.header
          if (header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0) continue
          if (!isRemoteWorkspaceCwd(header?.cwd)) continue
          const current = agent?.model?.current?.()
          if (!current || current.provider !== REMOTE_CODEX_PROVIDER) continue
          if (catalog.models.some((entry) => entry.id === current.model)) continue
          if (current.model !== model) agent.model.select({ provider: REMOTE_CODEX_PROVIDER, model })
        } catch {
          // One unattached agent must not stop discovery for others.
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: remote model discovery failed: ${error?.message || error}`)
    }
  })()

  registerConfigRoutes(ctx, state)
}






