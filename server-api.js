// @local/dsh-remote-codex/server-api
// Host HTTP/Fetch API for the server settings page.

import { runSshCollect } from './remote-ssh.js'
import {
  describeServers,
  findServer,
  listCodexWorkspaceIds,
  migrateLegacyServers,
  readServers,
  readServerPassword,
  saveServers,
  syncCodexWorkspaces,
  workspaceRoot,
} from './server-config.js'
import { serverQuota, sessionStats } from './codex-stats.js'
import { sharedThreadStore } from './codex-threads.js'
import { resolveSessionCwd, isRemoteWorkspaceCwd, resolveRemoteTarget, resolveDefaultRemoteTarget } from './remote-context.js'
import { getCodexModelCatalog } from './remote-models.js'
import {
  controlRemoteGoal,
  controlRemoteTurn,
  mappedRemoteThread,
  decideRemoteApproval,
  ensureRemoteApprovalBridge,
  listRemoteApprovals,
  readRemoteGoalForSession,
  syncCodexSessions,
} from './codex-sessions.js'
import {
  addLocalProject,
  checkLocalProject,
  listLocalProjects,
  listProjectGitBindings,
  syncLocalProject,
  syncLocalProjectViaGit,
} from './local-projects.js'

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

function isWindowsPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value || '')
}

async function handleApi(ctx, state, url, method, bodyText) {
  try {
    const parsed = new URL(url, 'http://localhost')
    const pathname = parsed.pathname
    if (pathname === '/dsh-remote-codex/servers') {
      if (method === 'GET') {
        try { await migrateLegacyServers(ctx, state.rawConfig) } catch {}
        const servers = readServers(ctx, state.rawConfig)
        // Self-heal: recreate the Codex parent/child workspaces if they were
        // removed from DSH's workspace registry while the directories remain.
        try { await syncCodexWorkspaces(ctx, servers) } catch {}
        const [localProjects, gitProjects] = await Promise.all([
          listLocalProjects(ctx, servers),
          listProjectGitBindings(ctx, servers),
        ])
        return jsonResponse(200, {
          ok: true,
          servers: await describeServers(ctx, servers),
          workspaceRoot: workspaceRoot(),
          workspaceIds: await listCodexWorkspaceIds(ctx),
          localProjects,
          gitProjects,
        })
      }
      if (method === 'POST') {
        const body = parseBody(bodyText)
        if (body === undefined || !Array.isArray(body.servers)) {
          return jsonResponse(400, { ok: false, error: 'servers must be an array' })
        }
        const servers = await saveServers(ctx, body.servers, state.rawConfig)
        await syncCodexWorkspaces(ctx, servers)
        void (async () => {
          try {
            const target = await resolveDefaultRemoteTarget(ctx)
            if (target) await getCodexModelCatalog(ctx, target)
          } catch {}
        })()
        const [localProjects, gitProjects] = await Promise.all([
          listLocalProjects(ctx, servers),
          listProjectGitBindings(ctx, servers),
        ])
        return jsonResponse(200, {
          ok: true,
          servers: await describeServers(ctx, servers),
          workspaceRoot: workspaceRoot(),
          workspaceIds: await listCodexWorkspaceIds(ctx),
          localProjects,
          gitProjects,
        })
      }
      return jsonResponse(405, { ok: false, error: 'method not allowed' })
    }
    if (pathname === '/dsh-remote-codex/sync') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      const serverId = typeof body.serverId === 'string' ? body.serverId : ''
      const servers = readServers(ctx, state.rawConfig)
      const server = serverId ? findServer(ctx, serverId, state.rawConfig) : servers[0]
      if (!server) {
        return jsonResponse(200, {
          ok: false,
          error: 'server not found',
          projects: 0,
          workspaceIds: await listCodexWorkspaceIds(ctx),
        })
      }
      const result = await syncCodexWorkspaces(ctx, [server])
      const workspaceIds = await listCodexWorkspaceIds(ctx)
      const item = result && Array.isArray(result.servers)
        ? result.servers.find((entry) => entry.server && entry.server.id === server.id)
        : undefined
      if (!item) {
        return jsonResponse(200, { ok: false, error: 'project discovery failed', projects: 0, workspaceIds })
      }
      if (item.projects === null) {
        return jsonResponse(200, {
          ok: false,
          error: String(item.error || 'cannot read remote Codex projects'),
          projects: 0,
          workspaceIds,
        })
      }
      const count = Array.isArray(item.children) ? item.children.length : item.projects.length
      return jsonResponse(200, { ok: true, projects: count, workspaceIds })
    }
    if (pathname === '/dsh-remote-codex/sessions/sync') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      const serverId = typeof body.serverId === 'string' ? body.serverId : ''
      const servers = readServers(ctx, state.rawConfig)
      const server = serverId ? findServer(ctx, serverId, state.rawConfig) : servers[0]
      if (!server) return jsonResponse(200, { ok: false, error: 'server not found' })
      const sessions = await syncCodexSessions(ctx, server)
      return jsonResponse(200, {
        ok: Number(sessions.failed) === 0,
        sessions,
      })
    }
    if (pathname === '/dsh-remote-codex/session-stats') {
      if (method !== 'GET') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const sessionId = parsed.searchParams.get('sessionId')?.trim()
      if (!sessionId) return jsonResponse(400, { ok: false, error: 'sessionId is required' })
      let target = await resolveRemoteTarget(ctx, { sessionId })
      const id = sharedThreadStore().get(sessionId)
      const mapping = id && target ? null : mappedRemoteThread(sessionId)
      if (!target && mapping) target = await resolveRemoteTarget(ctx, { serverId: mapping.serverId })
      if (!target) return jsonResponse(200, { remote: false })
      const threadId = id || mapping?.threadId
      return jsonResponse(200, {
        remote: true,
        serverId: target.serverId || null,
        stats: await sessionStats(target, threadId),
      })
    }
    if (pathname === '/dsh-remote-codex/server-quota') {
      if (method !== 'GET') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const serverId = parsed.searchParams.get('serverId')?.trim()
      const target = serverId
        ? await resolveRemoteTarget(ctx, { serverId })
        : await resolveDefaultRemoteTarget(ctx)
      if (!target) return jsonResponse(200, { ok: false, quota: null })
      return jsonResponse(200, { ok: true, quota: await serverQuota(target) || null })
    }
    if (pathname === '/dsh-remote-codex/session-turn') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (!body || typeof body.sessionId !== 'string' || !['status', 'steer', 'interrupt'].includes(body.action)) {
        return jsonResponse(400, { ok: false, error: 'Invalid turn request.' })
      }
      return jsonResponse(200, { ok: true, ...await controlRemoteTurn(ctx, state.rawConfig, body) })
    }
    if (pathname === '/dsh-remote-codex/session-goal') {
      if (method === 'GET') {
        const sessionId = String(parsed.searchParams.get('sessionId') || '').trim()
        if (!sessionId) return jsonResponse(400, { ok: false, error: 'sessionId is required' })
        const entry = mappedRemoteThread(sessionId)
        return jsonResponse(200, {
          ok: true, remote: Boolean(entry || isRemoteWorkspaceCwd(resolveSessionCwd(ctx, sessionId))),
          threadId: entry?.threadId, goal: entry ? readRemoteGoalForSession(sessionId, entry) || null : null,
        })
      }
      if (method === 'POST') {
        const body = parseBody(bodyText)
        if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        const action = typeof body.action === 'string' ? body.action.trim() : ''
        if (!sessionId) {
          return jsonResponse(400, { ok: false, error: 'sessionId is required', code: 'GOAL_INVALID_SESSION' })
        }
        if (!['edit', 'pause', 'resume', 'clear', 'refresh'].includes(action)) {
          return jsonResponse(400, { ok: false, error: 'unsupported goal action', code: 'GOAL_INVALID_ACTION' })
        }
        const goal = await controlRemoteGoal(
          ctx,
          state.rawConfig,
          sessionId,
          action,
          action === 'edit' ? body.objective : undefined,
        )
        return jsonResponse(200, { ok: true, goal: goal || null })
      }
      return jsonResponse(405, { ok: false, error: 'method not allowed' })
    }
    if (pathname === '/dsh-remote-codex/session-approvals') {
      if (method === 'GET') {
        const sessionId = String(parsed.searchParams.get('sessionId') || '').trim()
        if (!sessionId) return jsonResponse(400, { ok: false, error: 'sessionId is required' })
        let ensureError = ''
        try {
          await ensureRemoteApprovalBridge(ctx, state.rawConfig, sessionId)
        } catch (error) {
          ensureError = String(error?.message || error)
        }
        const snapshot = listRemoteApprovals(sessionId)
        if (ensureError && !snapshot.bridge.error) {
          snapshot.bridge = {
            ...snapshot.bridge,
            error: ensureError,
            errorCode: 'APPROVAL_BRIDGE_FAILED',
          }
        }
        return jsonResponse(200, {
          ok: true,
          approvals: snapshot.approvals,
          bridge: snapshot.bridge,
        })
      }
      if (method === 'POST') {
        const body = parseBody(bodyText)
        if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : ''
        const decision = typeof body.decision === 'string' ? body.decision.trim() : ''
        if (!sessionId || !approvalId || !decision) {
          return jsonResponse(400, { ok: false, error: 'sessionId, approvalId and decision are required' })
        }
        decideRemoteApproval(sessionId, approvalId, decision, body.answers)
        return jsonResponse(200, { ok: true })
      }
      return jsonResponse(405, { ok: false, error: 'method not allowed' })
    }
    if (pathname === '/dsh-remote-codex/test') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      const input = body.server && typeof body.server === 'object' ? body.server : {}
      const existing = typeof input.id === 'string' ? findServer(ctx, input.id, state.rawConfig) : undefined
      const server = { ...(existing || {}), ...input }
      if (!server.host) return jsonResponse(400, { ok: false, error: 'host is required' })
      const password = typeof body.password === 'string' && body.password.length > 0
        ? body.password
        : ((server.id ? await readServerPassword(ctx, server.id) : '')
          || process.env.DSH_REMOTE_CODEX_PASSWORD
          || process.env.TENCENT_CLOUD_PASSWORD
          || '')
      const target = {
        host: String(server.host),
        port: Number(server.port) || 22,
        username: typeof server.username === 'string' ? server.username : '',
        privateKeyPath: typeof server.privateKeyPath === 'string' ? server.privateKeyPath : '',
        password,
        passphrase: '',
        useAgent: false,
        sshBinary: '',
        sshOptions: [],
        remotePath: typeof server.remotePath === 'string' ? server.remotePath : '',
        command: '',
        timeoutMs: 30000,
        isWindows: isWindowsPath(server.remotePath),
      }
      const result = await runSshCollect(target, 'echo DSH_REMOTE_CODEX_OK', {
        timeoutMs: 30000,
        maxOutputChars: 4000,
      })
      const ok = result.exitCode === 0 && result.output.includes('DSH_REMOTE_CODEX_OK')
      return jsonResponse(200, { ok, exitCode: result.exitCode, output: result.output })
    }
    if (pathname === '/dsh-remote-codex/local-project/check') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      return jsonResponse(200, await checkLocalProject(ctx, body))
    }
    if (pathname === '/dsh-remote-codex/local-project') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      return jsonResponse(200, await addLocalProject(ctx, body))
    }
    if (pathname === '/dsh-remote-codex/local-project/sync') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      return jsonResponse(200, await syncLocalProject(ctx, body))
    }
    if (pathname === '/dsh-remote-codex/local-project/git-sync') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      return jsonResponse(200, await syncLocalProjectViaGit(ctx, body))
    }
    return jsonResponse(404, { ok: false, error: 'not found' })
  } catch (error) {
    return jsonResponse(400, {
      ok: false,
      error: String(error?.message || error),
      ...(error?.code ? { code: error.code } : {}),
    })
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

export function registerServerApi(ctx, rawConfig) {
  const state = { rawConfig }
  const apiPaths = [
    '/dsh-remote-codex/servers',
    '/dsh-remote-codex/sync',
    '/dsh-remote-codex/sessions/sync',
    '/dsh-remote-codex/session-stats',
    '/dsh-remote-codex/server-quota',
    '/dsh-remote-codex/session-turn',
    '/dsh-remote-codex/session-goal',
    '/dsh-remote-codex/session-approvals',
    '/dsh-remote-codex/test',
    '/dsh-remote-codex/local-project/check',
    '/dsh-remote-codex/local-project',
    '/dsh-remote-codex/local-project/sync',
    '/dsh-remote-codex/local-project/git-sync',
  ]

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
    }, 'dsh-remote-codex: web server routes')
  })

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
