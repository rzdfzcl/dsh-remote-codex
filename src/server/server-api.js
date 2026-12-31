// @local/dsh-remote-codex/server-api
// Host HTTP/Fetch API for the server settings page.

import { runSshCollect } from '../remote/remote-ssh.js'
import { listMappings, mappingOnline, readMapping, removeMapping } from '../projects/live-mapping.js'
import { mappingAccess } from '../projects/mapping-access.js'
import { workspaceMainDirectory } from './server-config.js'
import { createHash } from 'node:crypto'
import {
  describeServers,
  findServer,
  listCodexWorkspaceIds,
  listProjectMetas,
  serverWorkspaceDir,
  migrateLegacyServers,
  readServers,
  readServerPassword,
  readCodexWorkspaceMeta,
  saveServers,
  syncCodexWorkspaces,
  workspaceRoot,
} from './server-config.js'
import { serverQuota, sessionStats } from '../codex/codex-stats.js'
import { sharedThreadStore } from '../codex/codex-threads.js'
import { chooseIsolation, reviewTask, changeTask, taskStatus } from '../tasks/task-workspaces.js'
import { turnSnapshot } from '../codex/codex-turns.js'
import { managedAvailable, managedStatus, remoteQueue, projectOperation } from '../managed/managed-client.js'
import { resolveSessionCwd, isRemoteWorkspaceCwd, resolveRemoteTarget, resolveDefaultRemoteTarget } from '../remote/remote-context.js'
import { getCodexModelCatalog } from '../remote/remote-models.js'
import {
  controlRemoteGoal,
  verifySessionProject,
  mappedRemoteThread,
  decideRemoteApproval,
  listRemoteApprovals,
  readRemoteGoalForSession,
  syncCodexSessions,
  syncManagedReplies,
} from '../codex/codex-sessions.js'
import {
  addWorkspace,
  createWorkspaceFolder,
  listWorkspaceFolders,
  listLocalProjects,
  listProjectGitBindings,
  syncLocalProject,
  syncLocalProjectViaGit,
} from '../projects/local-projects.js'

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

const EXTRAS_TTL_MS = 30000

function serverExtrasKey(servers) {
  return JSON.stringify((servers || []).map((server) => [
    server?.id, server?.name, server?.host, server?.port, server?.username, server?.privateKeyPath, server?.dirName,
  ]))
}

function startWorkspaceSync(ctx, state, servers, force = false) {
  const now = Date.now()
  if (state.syncPending) {
    if (force) state.syncAgain = true
    return
  }
  if (!force && now - state.lastWorkspaceSync < 30000) return
  state.lastWorkspaceSync = now
  state.syncPending = true
  void syncCodexWorkspaces(ctx, servers)
    .catch(() => {})
    .finally(() => {
      state.syncPending = false
      if (state.syncAgain) {
        state.syncAgain = false
        startWorkspaceSync(ctx, state, readServers(ctx, state.rawConfig), true)
      }
    })
}

// Local-project and Git-binding scans need SSH per project. Settings cards do
// not need them to render, so serve cached values immediately and refresh in
// the background. The client retries while extrasPending is true.
function serverExtras(ctx, state, servers) {
  const key = serverExtrasKey(servers)
  const cache = state.extras
  if (!cache) return { localProjects: [], gitProjects: [], extrasPending: false }
  const now = Date.now()
  if ((cache.key !== key || now - cache.at >= EXTRAS_TTL_MS) && !cache.pending) {
    const pendingKey = key
    cache.pending = (async () => {
      try {
        const [localProjects, gitProjects] = await Promise.all([
          listLocalProjects(ctx, servers),
          listProjectGitBindings(ctx, servers),
        ])
        cache.key = pendingKey
        cache.at = Date.now()
        cache.localProjects = localProjects
        cache.gitProjects = gitProjects
      } catch {
        cache.at = Date.now()
      } finally {
        cache.pending = null
      }
    })()
  }
  return {
    localProjects: cache.key === key ? cache.localProjects : [],
    gitProjects: cache.key === key ? cache.gitProjects : [],
    extrasPending: Boolean(cache.pending),
  }
}

function isWindowsPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value || '')
}

function taskProjectKey({serverId,host,port,username,remotePath}) {
  return createHash('sha256').update(JSON.stringify([serverId,host,port,username,remotePath])).digest('hex')
}

function taskProjects(ctx,state) {
  const projects=new Map()
  for (const server of readServers(ctx,state.rawConfig)) {
    if (!server.host || !managedAvailable({serverId:server.id})) continue
    for (const item of listProjectMetas(serverWorkspaceDir(server), server.id)) {
      const meta=readCodexWorkspaceMeta(item.dir)
      if (meta?.serverId!==server.id || meta.remotePath!==item.path) continue
      const key=taskProjectKey({...server,serverId:server.id,remotePath:item.path})
      projects.set(key,{key,server:server.name,name:item.name,remotePath:item.path,dir:item.dir})
    }
  }
  return projects
}

async function projectResponse(target,parsed,method,bodyText) {
  if (method==='POST' || parsed.searchParams.has('job')) {
    const action=method==='POST' ? parseBody(bodyText) ?? null : undefined
    return jsonResponse(200,await projectOperation(target,parsed.searchParams,action))
  }
  const before=Number(parsed.searchParams.get('before') || 0)
  if (!Number.isSafeInteger(before) || before<0) return jsonResponse(400,{ error:'Invalid cursor.' })
  return jsonResponse(200,await remoteQueue(target,{op:'overview',before}))
}

async function handleApi(ctx, state, url, method, bodyText) {
  try {
    const parsed = new URL(url, 'http://localhost')
    const pathname = parsed.pathname
    if (pathname === '/dsh-remote-codex/servers') {
      if (method === 'GET') {
        try { await migrateLegacyServers(ctx, state.rawConfig) } catch {}
        const servers = readServers(ctx, state.rawConfig)
        // Return settings immediately. Workspace self-healing and the
        // local/Git binding scans run in the background.
        startWorkspaceSync(ctx, state, servers)
        const extras = serverExtras(ctx, state, servers)
        return jsonResponse(200, {
          ok: true,
          servers: await describeServers(ctx, servers),
          workspaceRoot: workspaceRoot(),
          workspaceIds: await listCodexWorkspaceIds(ctx),
          localProjects: extras.localProjects,
          gitProjects: extras.gitProjects,
          extrasPending: extras.extrasPending,
          syncing: Boolean(state.syncPending),
        })
      }
      if (method === 'POST') {
        const body = parseBody(bodyText)
        if (body === undefined || !Array.isArray(body.servers)) {
          return jsonResponse(400, { ok: false, error: 'servers must be an array' })
        }
        const servers = await saveServers(ctx, body.servers, state.rawConfig)
        state.extras = { key: '', at: 0, localProjects: [], gitProjects: [], pending: null }
        startWorkspaceSync(ctx, state, servers, true)
        const extras = serverExtras(ctx, state, servers)
        void (async () => {
          try {
            const target = await resolveDefaultRemoteTarget(ctx)
            if (target) await getCodexModelCatalog(ctx, target)
          } catch {}
        })()
        return jsonResponse(200, {
          ok: true,
          servers: await describeServers(ctx, servers),
          workspaceRoot: workspaceRoot(),
          workspaceIds: await listCodexWorkspaceIds(ctx),
          localProjects: extras.localProjects,
          gitProjects: extras.gitProjects,
          extrasPending: extras.extrasPending,
          syncing: Boolean(state.syncPending),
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
    if (pathname === '/dsh-remote-codex/task') {
      if (!['GET', 'POST'].includes(method)) return jsonResponse(405, { error: 'method not allowed' })
      if (parsed.searchParams.has('projects')) {
        if (method!=='GET') return jsonResponse(405,{error:'Read only.'})
        const projects=Array.from(taskProjects(ctx,state).values(),({key,server,name,remotePath})=>({key,server,name,remotePath}))
        return jsonResponse(200,{projects})
      }
      if (parsed.searchParams.has('projectKey')) {
        const key=parsed.searchParams.get('projectKey')
        const selected=taskProjects(ctx,state).get(key)
        if (!selected || parsed.searchParams.get('overview')!=='1') return jsonResponse(403,{error:'Managed project required.'})
        const target=await resolveRemoteTarget(ctx,{sessionCwd:selected.dir})
        if (!target || taskProjectKey(target)!==key) return jsonResponse(409,{error:'Project changed.'})
        return await projectResponse(target,parsed,method,bodyText)
      }
      const sessionId = parsed.searchParams.get('sessionId')?.trim()
      if (!sessionId) return jsonResponse(400, { error: 'sessionId is required' })
      const project = readCodexWorkspaceMeta(resolveSessionCwd(ctx, sessionId))
      if (!project?.remotePath || project.mapping) return method === 'GET'
        ? jsonResponse(200, { available: false })
        : jsonResponse(400, { error: 'Remote project required.' })
      const linked = () => Boolean(sharedThreadStore().get(sessionId) || mappedRemoteThread(sessionId))
      const canManage = managedAvailable(project)
      if (parsed.searchParams.get('overview') === '1') {
        if (!canManage) return jsonResponse(403,{ error:'Managed server required.' })
        const target = await resolveRemoteTarget(ctx, { sessionId })
        if (!target || target.remotePath !== project.remotePath || target.serverId !== project.serverId) {
          return jsonResponse(400,{ error:'Project changed.' })
        }
        return await projectResponse(target,parsed,method,bodyText)
      }
      if (method === 'POST') {
        const body = parseBody(bodyText)
        if (['commit','restore','publish','preview'].includes(body?.op)) {
          const target = await resolveRemoteTarget(ctx, { sessionId })
          if (!target) return jsonResponse(400, { error:'Server unavailable.' })
          const result = await changeTask(sessionId,target,body,async task => {
            if (task.managed && task.nonce) {
              const { job } = await managedStatus(sessionId,target,task)
              if (!['completed','cancelled','failed','interrupted'].includes(job.phase)) {
                throw new Error('Remote task is still active or unconfirmed.')
              }
            } else {
              const snapshot = turnSnapshot(sessionId)
              const entry = mappedRemoteThread(sessionId)
              if (snapshot?.status === 'running' || snapshot?.status === 'unknown' || entry?.pendingTurnId) {
                throw new Error('Remote turn unconfirmed. Refresh sessions first.')
              }
            }
          })
          return jsonResponse(200,result)
        }
        if (body?.op === 'cancel' || body?.op === 'answer') {
          const target = await resolveRemoteTarget(ctx, { sessionId })
          if (!target) return jsonResponse(400, { error: 'Server unavailable.' })
          return jsonResponse(200, await managedStatus(sessionId,target,taskStatus(sessionId,project),body))
        }
        if (typeof body?.enabled !== 'boolean') return jsonResponse(400, { error: 'Expected enabled flag.' })
        if (linked()) return jsonResponse(409, { error: 'Start a new session to change isolation.' })
        if (body.managed && !canManage) return jsonResponse(400, { error:'Managed tasks unavailable.' })
        chooseIsolation(sessionId, project, body.enabled, body.managed === true)
      }
      const task = taskStatus(sessionId, project)
      if (method === 'GET' && parsed.searchParams.get('changes') === '1') {
        if (!task?.ready) return jsonResponse(409, { error: 'Task worktree unavailable.' })
        const target = await resolveRemoteTarget(ctx, { sessionId })
        if (!target) return jsonResponse(400, { error: 'Server unavailable.' })
        return jsonResponse(200, await reviewTask(sessionId, target))
      }
      if (task?.managed && task.nonce) {
        const target = await resolveRemoteTarget(ctx, { sessionId })
        if (!target) return jsonResponse(400, { error: 'Server unavailable.' })
        const explicit = parsed.searchParams.has('after')
        const page = await managedStatus(sessionId,target,task,explicit ? { after:Number(parsed.searchParams.get('after')) } : {})
        if (!explicit) {
          task.progress = page.progress
          task.receipts = page.receipts
          if (!page.more && page.receipts.length) {
            try { page.sync = await syncManagedReplies(ctx,sessionId,target,task) }
            catch { page.sync = 'unavailable' }
          }
          delete page.events
          delete page.receipts
          delete page.progress
          delete task.receipts
        }
        task.remote = page
      } else if (task?.ready && !task.active && !task.completed) {
        const entry = mappedRemoteThread(sessionId)
        const snapshot = turnSnapshot(sessionId)
        if (snapshot && snapshot.threadId === entry?.threadId &&
            (!entry.pendingTurnId || entry.pendingTurnId === snapshot.turnId)) {
          task.outcome = snapshot.status
        } else if (entry?.pendingTurnId) {
          task.outcome = 'unknown'
        }
      }
      return jsonResponse(200, { available: Boolean(task) || !linked(), task, canManage })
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
        // Polling an imported session must never open or resume a Codex thread.
        return jsonResponse(200, { ok: true, ...listRemoteApprovals(sessionId) })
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
        verifySessionProject(ctx, sessionId)
        await decideRemoteApproval(sessionId, approvalId, decision, body.answers)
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
    if (pathname === '/dsh-remote-codex/workspace/folders/create') {
      if (method !== 'POST') return jsonResponse(405, { ok:false, error:'method not allowed' })
      const body = parseBody(bodyText)
      if (!body) return jsonResponse(400, { ok:false, error:'invalid JSON body' })
      return jsonResponse(200, await createWorkspaceFolder(ctx, body))
    }
    if (pathname === '/dsh-remote-codex/workspace/folders') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      return jsonResponse(200, await listWorkspaceFolders(ctx, body))
    }
    if (pathname === '/dsh-remote-codex/mapping') {
      const body = parseBody(bodyText)
      if (method !== 'POST' || !body) return jsonResponse(400,{error:'Mapping action required.'})
      if (body.action === 'add') {
        return jsonResponse(200, await addWorkspace(ctx, {
          location:'mapped', serverId:body.serverId, path:body.path,
          permissions:body.permissions, access:body.access,
        }))
      }
      const registry = ctx.get('workspaceRegistry')
      const workspaceIds = new Map()
      for (const ws of registry.list()) {
        const dir = workspaceMainDirectory(registry,ws)
        const mapping = readMapping(dir)
        if (mapping) workspaceIds.set(mapping.id,ws.id)
      }
      const mappings = []
      for (const mapping of listMappings()) {
        const workspaceId = workspaceIds.get(mapping.id)
        if (body.action === 'remove' && body.id === mapping.id && body.workspaceId === workspaceId) {
          removeMapping(mapping.root, mapping.id)
          return jsonResponse(200,{ok:true})
        }
        mappings.push({workspaceId,id:mapping.id,root:mapping.root,serverId:mapping.serverId,
          access:mappingAccess(mapping),online:mappingOnline(mapping.id)})
      }
      if (body.action === 'list') return jsonResponse(200,{ok:true,mappings})
      return jsonResponse(409,{error:'Mapping unavailable. Refresh the workspace.'})
    }
    if (pathname === '/dsh-remote-codex/workspace') {
      if (method !== 'POST') return jsonResponse(405, { ok: false, error: 'method not allowed' })
      const body = parseBody(bodyText)
      if (body === undefined) return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
      if (!['local','remote'].includes(body?.location)) return jsonResponse(400,{error:'Invalid workspace location.'})
      return jsonResponse(200, await addWorkspace(ctx, body))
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
  const state = {
    rawConfig,
    extras: { key: '', at: 0, localProjects: [], gitProjects: [], pending: null },
    syncPending: false,
    syncAgain: false,
    lastWorkspaceSync: 0,
  }
  const apiPaths = [
    '/dsh-remote-codex/servers',
    '/dsh-remote-codex/sync',
    '/dsh-remote-codex/sessions/sync',
    '/dsh-remote-codex/task',
    '/dsh-remote-codex/session-stats',
    '/dsh-remote-codex/server-quota',
    '/dsh-remote-codex/session-goal',
    '/dsh-remote-codex/session-approvals',
    '/dsh-remote-codex/test',
    '/dsh-remote-codex/workspace/folders',
    '/dsh-remote-codex/workspace/folders/create',
    '/dsh-remote-codex/workspace',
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
      // Folder access is only granted through DSH Connection, never webServer.
      for (const path of [...apiPaths, '/dsh-remote-codex/mapping']) {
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
