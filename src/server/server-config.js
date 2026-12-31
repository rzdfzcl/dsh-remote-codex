// @local/dsh-remote-codex/server-config
// Standalone Codex server configuration (no dsh-remote dependency).
//
// Non-secret server fields live in this plugin's Loader row config under
// `servers`; each server's SSH password lives in DSH's credential store.
// Each ready server gets a local placeholder workspace, and every Codex
// project registered on that server gets a nested placeholder workspace.
// Sessions run Codex in the project's remote directory; the placeholders
// contain only metadata naming the server and project to use.

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { projectPathKey } from '../projects/project-path.js'
import { readMapping, reconcileMappingServers } from '../projects/live-mapping.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  deleteCodexProject,
  discoverCodexProjectGroups,
  discoverCodexProjects,
  updateCodexProject,
} from '../remote/remote-projects.js'
import { resolveRemoteHome } from '../remote/remote-home.js'

export const WORKSPACE_META = '.codex-workspace.json'

export const OLD_CONFIG_KEYS = [
  'host',
  'port',
  'username',
  'privateKeyPath',
  'timeoutMs',
  'maxOutputChars',
  'command',
  'remoteCwd',
  'approvalMode',
]

const OLD_PASSWORD_KEY = 'dsh-remote-codex/ssh-password'

// Last DSH-side view of each Codex project workspace. DSH workspace saves are
// compared with it and written back to the matching Codex project.
const writeBackStates = new Map()
const cleanupIds = new Set()
let writeBackSuppressDepth = 0

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function workspaceRoot() {
  return join(dshHome(), 'codex-workspaces')
}

export function serverWorkspaceDir(server) {
  return join(workspaceRoot(), server.dirName || makeDirName(server))
}

function passwordKey(id) {
  return `dsh-remote-codex/server-${id}`
}

function rawOptions(ctx, fallback) {
  const entry = ctx?.fiber?.entry
  const fromEntry = entry?.options?.config && typeof entry.options.config === 'object'
    ? entry.options.config
    : undefined
  return { ...(fallback || {}), ...(fromEntry || {}) }
}

function newId() {
  return randomUUID().replace(/-/g, '').slice(0, 12)
}

function slug(value) {
  return String(value || '').normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
}

export function makeDirName(server) {
  const base = slug(server.name) || slug(server.host) || 'server'
  return `${base}-${String(server.id).slice(0, 8)}`
}

function normalizeServer(raw, existing) {
  if (!raw || typeof raw !== 'object') return undefined
  const source = { ...(existing || {}), ...raw }
  const id = typeof source.id === 'string' && source.id.trim() ? source.id.trim() : newId()
  const port = Number(source.port)
  const host = String(source.host ?? '').trim()
  const name = String(source.name ?? '').trim() || host || 'Codex'
  const server = {
    id,
    name,
    host,
    port: Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.trunc(port) : 22,
    username: String(source.username ?? '').trim(),
    privateKeyPath: String(source.privateKeyPath ?? '').trim(),
  }
  server.dirName = typeof source.dirName === 'string' && source.dirName.trim()
    ? source.dirName.trim()
    : makeDirName(server)
  return server
}

function readRawServers(ctx, fallback) {
  const raw = rawOptions(ctx, fallback)
  if (!Array.isArray(raw.servers)) return []
  const seen = new Set()
  const servers = []
  for (const item of raw.servers) {
    const server = normalizeServer(item)
    if (!server || seen.has(server.id)) continue
    seen.add(server.id)
    servers.push(server)
  }
  return servers
}

/** Read the configured Codex servers from this plugin's Loader row. */
export function readServers(ctx, fallback) {
  return readRawServers(ctx, fallback)
}

export function findServer(ctx, id, fallback) {
  if (typeof id !== 'string' || !id) return undefined
  return readRawServers(ctx, fallback).find((server) => server.id === id)
}

export function validateServers(servers) {
  for (const server of servers) {
    if (!server.host) throw new Error(`服务器「${server.name || server.id}」缺少主机地址。`)
    if (!/^[A-Za-z0-9._:\[\]%-]+$/.test(server.host)) {
      throw new Error(`服务器「${server.name || server.id}」的主机地址格式不正确，请检查是否把 SSH 密码粘贴或自动填充到了主机地址。`)
    }
  }
  return servers
}

async function editConfig(ctx, mutate) {
  const entry = ctx?.fiber?.entry
  const editor = ctx.get?.('configEditor')
  if (!entry || !editor || typeof editor.edit !== 'function') {
    throw new Error('无法保存服务器配置：configEditor 不可用。')
  }
  await editor.edit(entry, mutate)
}

export async function saveServers(ctx, inputs, fallback) {
  if (!Array.isArray(inputs)) throw new Error('servers must be an array')
  const existing = readRawServers(ctx, fallback)
  const existingById = new Map(existing.map((server) => [server.id, server]))
  const secrets = []
  for (const input of inputs) {
    if (!input || typeof input !== 'object') continue
    const newPassword = typeof input.password === 'string' ? input.password.trim() : ''
    const storedPassword = !newPassword && typeof input.id === 'string' && input.id
      ? String(await readServerPassword(ctx, input.id) || '').trim()
      : ''
    const secret = newPassword || storedPassword
    if (secret) secrets.push(secret)
  }
  for (const input of inputs) {
    if (!input || typeof input !== 'object') continue
    for (const value of [input.name, input.host, input.username, input.privateKeyPath]) {
      if (typeof value !== 'string') continue
      const field = value.trim()
      if (field && secrets.some((secret) => field === secret)) {
        throw new Error('服务器名称、主机地址、用户名或私钥路径不能填写或包含 SSH 密码，请检查是否粘贴或自动填充到了错误的输入框。')
      }
    }
  }
  const servers = []
  const seen = new Set()
  const passwordInputs = []
  for (const input of inputs) {
    const existingServer = input && typeof input.id === 'string' ? existingById.get(input.id) : undefined
    const server = normalizeServer(input, existingServer)
    if (!server || seen.has(server.id)) continue
    seen.add(server.id)
    servers.push(server)
    passwordInputs.push({ input, id: server.id })
  }
  validateServers(servers)
  reconcileMappingServers(servers)

  // Passwords: a non-empty password replaces; clearPassword removes; blank keeps.
  // A new server gets its id while normalizing, so pair the input with that
  // resolved id instead of the empty id sent by the browser.
  for (const { input, id } of passwordInputs) {
    if (!input) continue
    if (input.clearPassword === true) await deleteServerPassword(ctx, id)
    else if (typeof input.password === 'string' && input.password.length > 0) {
      await setServerPassword(ctx, id, input.password)
    }
  }
  for (const old of existing) {
    if (!seen.has(old.id)) await deleteServerPassword(ctx, old.id)
  }

  await editConfig(ctx, (current) => {
    const next = { ...current, servers }
    for (const key of OLD_CONFIG_KEYS) delete next[key]
    return next
  })
  return servers
}

export async function readServerPassword(ctx, id) {
  if (typeof id !== 'string' || !id) return ''
  const credentials = ctx.get?.('credentials')
  if (!credentials) return ''
  const record = await credentials.readRecord(passwordKey(id)).catch(() => undefined)
  return typeof record?.payload?.password === 'string' ? record.payload.password : ''
}

export async function setServerPassword(ctx, id, password) {
  const credentials = ctx.get?.('credentials')
  if (!credentials) throw new Error('Credential storage is unavailable.')
  await credentials.modifyRecord(passwordKey(id), async () => ({
    kind: 'grant',
    payload: { password: String(password ?? '') },
  }))
}

export async function deleteServerPassword(ctx, id) {
  const credentials = ctx.get?.('credentials')
  if (!credentials) return
  await credentials.deleteRecord(passwordKey(id)).catch(() => {})
}

// Sidebar membership is independent of SSH access and the workspace's real cwd.
function sidebarBindingFile(id) {
  const key = createHash('sha256').update(id).digest('hex')
  return join(dshHome(), 'remote-codex', 'sidebar', key + '.json')
}

export function bindSidebarWorkspace(id, serverId) {
  mkdirSync(join(dshHome(), 'remote-codex', 'sidebar'), { recursive: true })
  writeFileSync(sidebarBindingFile(id), JSON.stringify({ serverId }))
}

function sidebarServerId(workspace, dir) {
  try {
    return readMapping(dir)?.serverId || JSON.parse(readFileSync(sidebarBindingFile(workspace.id), 'utf8')).serverId
  } catch {
    return undefined
  }
}

export async function describeServers(ctx, servers) {
  const credentials = ctx.get?.('credentials')
  // Some sidebar slots provide only children and layout state, without a
  // workspace hook. Resolve badge ownership on the host from verified markers.
  const registry = ctx.get?.('workspaceRegistry')
  const owners = new Map(servers.map(server => [server.id, {
    root: normalizeComparePath(serverWorkspaceDir(server)), projectWorkspaceIds: [], localWorkspaceIds: [],
  }]))
  for (const workspace of registry?.list?.() || []) {
    const dir = workspaceMainDirectory(registry, workspace)
    const key = normalizeComparePath(dir)
    if (!workspace.id || !key) continue
    if (!key.startsWith(normalizeComparePath(workspaceRoot()) + '/')) {
      owners.get(sidebarServerId(workspace, dir))?.localWorkspaceIds.push(workspace.id)
      continue
    }
    const marker = readCodexWorkspaceMeta(dir)
    const owner = owners.get(marker?.serverId)
    if (!owner) continue
    if (key === owner.root) owner.serverWorkspaceId = workspace.id
    else if (marker.remotePath && key.startsWith(owner.root + '/')) owner.projectWorkspaceIds.push(workspace.id)
  }
  return Promise.all(servers.map(async (server) => {
    let hasPassword = false
    if (credentials && typeof credentials.describeRecord === 'function') {
      const info = await credentials.describeRecord(passwordKey(server.id)).catch(() => undefined)
      hasPassword = Boolean(info?.configured)
    }
    const {serverWorkspaceId, projectWorkspaceIds, localWorkspaceIds} = owners.get(server.id)
    return { ...server, hasPassword, serverWorkspaceId, projectWorkspaceIds, localWorkspaceIds }
  }))
}

/** Find an ~/.ssh/config Host alias whose HostName matches the given host. */
function findSshConfigAlias(host) {
  const target = String(host || '').trim().toLowerCase()
  if (!target) return ''
  let text = ''
  try {
    text = readFileSync(join(homedir(), '.ssh', 'config'), 'utf8')
  } catch {
    return ''
  }
  let aliases = []
  let hostName = ''
  let found = ''
  const flush = () => {
    if (!found && hostName && hostName.toLowerCase() === target) {
      found = aliases.find((alias) => alias && !/[*?!]/.test(alias)) || ''
    }
    aliases = []
    hostName = ''
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = line.match(/^([A-Za-z]+)\s+(.+)$/)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'host') {
      flush()
      aliases = value.split(/\s+/)
    } else if (key === 'hostname') {
      hostName = value
    }
  }
  flush()
  return found
}

/**
 * Migrate the old single-host row config into the new servers array once.
 * @returns {Promise<object[]>} configured servers after migration.
 */
let migrationPromise

export function migrateLegacyServers(ctx, fallback) {
  if (!migrationPromise) {
    migrationPromise = doMigrateLegacyServers(ctx, fallback).finally(() => { migrationPromise = undefined })
  }
  return migrationPromise
}

async function doMigrateLegacyServers(ctx, fallback) {
  const raw = rawOptions(ctx, fallback)
  if (Array.isArray(raw.servers)) return readRawServers(ctx, fallback)
  if (typeof raw.host !== 'string' || !raw.host.trim()) return []
  const id = newId()
  const alias = findSshConfigAlias(raw.host)
  const server = normalizeServer({
    id,
    name: alias || raw.host.trim(),
    host: alias || raw.host,
    port: raw.port,
    username: raw.username,
    privateKeyPath: raw.privateKeyPath,
  })
  if (!server) return []
  try {
    const credentials = ctx.get?.('credentials')
    const old = await credentials?.readRecord?.(OLD_PASSWORD_KEY).catch(() => undefined)
    const password = old?.payload?.password
    if (typeof password === 'string' && password) await setServerPassword(ctx, id, password)
  } catch {
    // Password migration is best-effort.
  }
  await editConfig(ctx, (current) => {
    const next = { ...current, servers: [server] }
    for (const key of OLD_CONFIG_KEYS) delete next[key]
    return next
  })
  return [server]
}

/** Read our own workspace marker; no dsh-remote metadata is involved. */
export function readCodexWorkspaceMeta(cwd) {
  if (typeof cwd !== 'string' || !cwd) return undefined
  // Only the private host registry may grant access to a local folder.
  const mapping = readMapping(cwd)
  if (mapping) return { serverId:mapping.serverId, remotePath:mapping.remotePath, mapping }
  try {
    const file = join(cwd, WORKSPACE_META)
    if (!existsSync(file)) return undefined
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    if (!meta || typeof meta !== 'object' || typeof meta.serverId !== 'string' || !meta.serverId) return undefined
    return {
      serverId: meta.serverId,
      ...(meta.removed === true ? { removed: true } : {}),
      ...(typeof meta.pendingDelete === 'string' ? { pendingDelete: meta.pendingDelete } : {}),
      ...(meta.manualRemote === true ? { manualRemote: true } : {}),
      ...(typeof meta.remotePath === 'string' && meta.remotePath.trim()
        ? { remotePath: meta.remotePath.trim() }
        : {}),
      ...(typeof meta.localPath === 'string' && meta.localPath.trim()
        ? { localPath: meta.localPath.trim() }
        : {}),
      ...(typeof meta.projectName === 'string' && meta.projectName.trim()
        ? { projectName: meta.projectName.trim() }
        : {}),
      ...(typeof meta.codexProjectId === 'string' && meta.codexProjectId.trim()
        ? { codexProjectId: meta.codexProjectId.trim() }
        : {}),
    }
  } catch {
    return undefined
  }
}

function basenameAny(value) {
  const trimmed = String(value || '').replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || ''
}

export function writeWorkspaceMeta(dir, server, project) {
  mkdirSync(dir, { recursive: true })
  const existing = readCodexWorkspaceMeta(dir)
  const meta = { version: project ? 2 : 1, serverId: server.id }
  if (project && project.path) {
    if (project.removed) meta.removed = true
    if (project.pendingDelete) meta.pendingDelete = project.pendingDelete
    meta.remotePath = project.path
    const sameRemote = existing?.serverId === server.id && existing.remotePath
      && normalizeComparePath(existing.remotePath) === normalizeComparePath(project.path)
    const localPath = typeof project.localPath === 'string' && project.localPath.trim()
      ? project.localPath.trim()
      : (sameRemote && existing.localPath ? existing.localPath : '')
    if (localPath) meta.localPath = localPath
    if (project.manualRemote || (sameRemote && existing.manualRemote)) meta.manualRemote = true
    if (project.name) meta.projectName = project.name
    else if (sameRemote && existing.projectName) meta.projectName = existing.projectName
    const codexProjectId = typeof project.codexProjectId === 'string' && project.codexProjectId.trim()
      ? project.codexProjectId.trim()
      : (sameRemote && !existing.removed && existing.codexProjectId ? existing.codexProjectId : '')
    if (codexProjectId) meta.codexProjectId = codexProjectId
  }
  writeFileSync(join(dir, WORKSPACE_META), JSON.stringify(meta, null, 2), 'utf8')
}

let syncChain = Promise.resolve()

function envPassword() {
  return process.env.DSH_REMOTE_CODEX_PASSWORD || process.env.TENCENT_CLOUD_PASSWORD || ''
}

export async function serverTargetFor(ctx, server) {
  const password = (await readServerPassword(ctx, server.id)) || envPassword()
  const configuredRoot = typeof server.remotePath === 'string' ? server.remotePath.trim() : ''
  const target = {
    host: server.host,
    port: server.port || 22,
    username: server.username,
    password,
    privateKeyPath: server.privateKeyPath,
    passphrase: '',
    sshBinary: '',
    sshOptions: [],
    remotePath: configuredRoot,
    isWindows: /^[A-Za-z]:[\\/]/.test(configuredRoot),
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

export function projectDirName(remotePath, server) {
  const trimmed = String(remotePath || '').replace(/[\\/]+$/, '')
  const base = slug(trimmed.split(/[\\/]/).pop() || '') || 'project'
  const name = key => base + '-' + createHash('sha1').update(key).digest('hex').slice(0, 8)
  const key = projectPathKey(remotePath)
  // Reuse pre-upgrade placeholders only if their actual marker agrees.
  const legacy = String(remotePath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (server && legacy !== key) {
    const marker = readCodexWorkspaceMeta(join(serverWorkspaceDir(server), name(legacy)))
    if (marker?.serverId === server.id && projectPathKey(marker.remotePath) === key) return name(legacy)
  }
  if (server) {
    const marker = readCodexWorkspaceMeta(join(serverWorkspaceDir(server), name(key)))
    if (marker && (marker.serverId !== server.id || projectPathKey(marker.remotePath) !== key)) {
      return name(JSON.stringify([server.id, key]))
    }
  }
  return name(key)
}

/** Main directory of a workspace entity (Workspace exposes environments, not path). */
export function workspaceMainDirectory(registry, workspace) {
  try {
    if (workspace && typeof workspace.path === 'string' && workspace.path) return workspace.path
    const environmentId = workspace && workspace.defaultEnvironmentId
    if (environmentId && registry?.environments && typeof registry.environments.mainDirectory === 'function') {
      return registry.environments.mainDirectory(environmentId) || ''
    }
  } catch {}
  return ''
}

/**
 * Every Codex project directory registered under a server workspace. The
 * marker under the server workspace is the durable record, so projects stay
 * listed even when the remote Codex config changes.
 */
function projectMarkers(serverDir, serverId) {
  let entries = []
  try { entries = readdirSync(serverDir, { withFileTypes: true }) } catch { return [] }
  const result = []
  for (const entry of entries) {
    if (!entry || !entry.isDirectory()) continue
    const dir = join(serverDir, entry.name)
    const meta = readCodexWorkspaceMeta(dir)
    if (!meta || (serverId && meta.serverId !== serverId) || typeof meta.remotePath !== 'string' || !meta.remotePath.trim()) continue
    result.push({ dir, meta })
  }
  return result
}

export function listProjectMetas(serverDir, serverId) {
  const result = []
  for (const { dir, meta } of projectMarkers(serverDir, serverId)) {
    if (meta.removed) continue
    result.push({
      path: meta.remotePath.trim(),
      manualRemote: meta.manualRemote === true,
      name: meta.projectName || basenameAny(meta.remotePath) || basenameAny(dir),
      localPath: typeof meta.localPath === 'string' && meta.localPath.trim() ? meta.localPath.trim() : '',
      dir,
    })
  }
  return result
}

/**
 * Projects that were added from a local DSH folder and map a local directory
 * to a remote directory.
 */
export function listLocalProjectMetas(serverDir, serverId) {
  return listProjectMetas(serverDir, serverId)
    .filter((meta) => meta.localPath)
    .map((meta) => ({
      path: meta.path,
      name: meta.name,
      localPath: meta.localPath,
      dir: meta.dir,
    }))
}

function normalizeProjectRoots(server, roots) {
  const rootNorm = server.remotePath ? normalizeComparePath(server.remotePath) : ''
  const seen = new Set()
  const result = []
  for (const raw of roots || []) {
    const path = typeof raw === 'string' ? raw : (raw && typeof raw.path === 'string' ? raw.path : '')
    const value = String(path || '').trim()
    const key = normalizeComparePath(value)
    if (!value || !key || (rootNorm && key === rootNorm) || seen.has(key)) continue
    seen.add(key)
    const localPath = raw && typeof raw === 'object' && typeof raw.localPath === 'string'
      ? raw.localPath.trim()
      : ''
    result.push({ path: value, ...(localPath ? { localPath } : {}) })
  }
  return result
}

function projectGroup(server, name, id, roots) {
  const normalized = normalizeProjectRoots(server, roots)
  if (normalized.length === 0) return undefined
  return {
    ...(id ? { id } : {}),
    name: String(name || '').trim() || basenameAny(normalized[0].path) || 'Codex',
    roots: normalized,
  }
}

function endpointKey(server) {
  return JSON.stringify([server.host, server.port || 22, server.username || ''])
}

function markRemoved(server, dir, meta, pendingDelete) {
  writeWorkspaceMeta(dir, server, {
    path: meta.remotePath, codexProjectId: meta.codexProjectId, removed: true, pendingDelete,
  })
}

function finishDelete(server, projectId) {
  for (const { dir, meta } of projectMarkers(serverWorkspaceDir(server), server.id)) {
    if (meta.pendingDelete === endpointKey(server) && meta.codexProjectId === projectId) {
      markRemoved(server, dir, meta)
    }
  }
}

function removeWorkspaceProject(ctx, rawConfig, snapshot, remote) {
  const { dir, server, meta } = snapshot
  const projectId = meta.codexProjectId
  const current = readCodexWorkspaceMeta(dir)
  if (current?.serverId !== server.id || current.remotePath !== meta.remotePath || current.codexProjectId !== projectId) return
  if (!projectId) {
    markRemoved(server, dir, meta)
    return
  }
  const endpoint = endpointKey(server)
  for (const marker of projectMarkers(serverWorkspaceDir(server), server.id)) {
    if (marker.meta.codexProjectId === projectId) markRemoved(server, marker.dir, marker.meta, endpoint)
  }
  const run = async () => {
    const latest = findServer(ctx, server.id, rawConfig)
    if (!latest || endpointKey(latest) !== endpoint || readCodexWorkspaceMeta(dir)?.pendingDelete !== endpoint) return
    const target = await remote.target(ctx, latest)
    const binding = readCodexWorkspaceMeta(dir)
    if (binding?.pendingDelete !== endpoint || binding.codexProjectId !== projectId) return
    await remote.delete(target, projectId)
    finishDelete(server, projectId)
  }
  syncChain = syncChain.then(run, run).catch(error => {
    ctx.logger?.warn?.(`remote-codex: project deletion pending until next sync: ${error?.message || error}`)
  })
  return syncChain
}

function removedRoot(server, projectId, path) {
  const dir = join(serverWorkspaceDir(server), projectDirName(path, server))
  const meta = readCodexWorkspaceMeta(dir)
  return meta?.removed && meta.serverId === server.id && (!projectId || meta.codexProjectId === projectId)
}

async function discoverServerProjects(ctx, server, remote) {
  const target = await remote.target(ctx, server)

  let projects
  let groupsError
  try {
    const groups = await remote.list(target)
    if (Array.isArray(groups)) {
      const seenRoots = new Set()
      projects = []
      for (const group of groups) {
        const project = projectGroup(server, group && group.name, group && group.id, group && group.roots)
        if (!project) continue
        project.roots = project.roots.filter((root) => {
          if (/[\\/]\.dsh-map-[^\\/]+(?:[\\/]|$)/i.test(root.path)) return false
          const key = normalizeComparePath(root.path)
          if (seenRoots.has(key)) return false
          seenRoots.add(key)
          return true
        })
        if (project.roots.length > 0) projects.push(project)
      }
    }
  } catch (error) {
    groupsError = error
  }
  if (!projects) {
    // Only older Codex builds without project/list should use config.toml.
    // A transient app-server failure must keep the existing workspaces
    // instead of re-importing every historical config.toml entry.
    if (groupsError && !/project\/list|method not found|unknown method|not supported|unsupported/i.test(String(groupsError?.message || groupsError))) {
      throw groupsError
    }
    const flat = await remote.config(target)
    projects = []
    const rootNorm = server.remotePath ? normalizeComparePath(server.remotePath) : ''
    const seen = new Set()
    for (const project of flat) {
      if (!project || typeof project.path !== 'string') continue
      if (/[\\/]\.dsh-map-[^\\/]+(?:[\\/]|$)/i.test(project.path)) continue
      const pathNorm = normalizeComparePath(project.path)
      if (!pathNorm || (rootNorm && pathNorm === rootNorm) || seen.has(pathNorm)) continue
      seen.add(pathNorm)
      projects.push({
        name: project.name || basenameAny(project.path) || 'Codex',
        roots: [{ path: project.path }],
      })
    }
  }

  // Retry only an outstanding deletion on the original endpoint and project id.
  const removed = new Set()
  for (const { meta } of projectMarkers(serverWorkspaceDir(server), server.id)) {
    if (!meta.removed || !meta.codexProjectId || meta.pendingDelete !== endpointKey(server)) continue
    if (removed.has(meta.codexProjectId)) continue
    const project = projects.find(item => item.id === meta.codexProjectId)
    if (!project) continue
    removed.add(project.id)
    try {
      await remote.delete(target, project.id)
      finishDelete(server, project.id)
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: project deletion still pending: ${error?.message || error}`)
    }
  }
  projects = projects.filter(project => !removed.has(project.id)
    && !project.roots.some(root => removedRoot(server, project.id, root.path)))

  // Keep manually selected remote directories without changing Codex trust.
  // Legacy download destinations are retained only for their original roots.
  for (const local of listProjectMetas(serverWorkspaceDir(server), server.id)) {
    if (!local.localPath && !local.manualRemote) continue
    const key = normalizeComparePath(local.path)
    if (!key || (server.remotePath && key === normalizeComparePath(server.remotePath))) continue
    let matched = false
    for (const project of projects) {
      for (const root of project.roots) {
        if (normalizeComparePath(root.path) !== key) continue
        if (local.localPath) root.localPath = local.localPath
        matched = true
      }
    }
    if (matched) continue
    projects.push({
      name: local.name || basenameAny(local.path) || 'Codex',
      roots: [{
        path: local.path,
        ...(local.localPath ? { localPath: local.localPath } : {}),
      }],
    })
  }
  return projects
}

async function withWriteBackSuppressed(work) {
  writeBackSuppressDepth += 1
  try {
    return await work()
  } finally {
    writeBackSuppressDepth -= 1
  }
}

async function ensureWorkspace(registry, dir, title) {
  let workspace = await registry.resolveByPath(dir)
  if (!workspace) {
    workspace = await registry.create(dir, title)
  } else if (workspace.title !== title && typeof workspace.setTitle === 'function') {
    await withWriteBackSuppressed(() => workspace.setTitle(title))
  }
  return workspace
}

function sameResourceList(left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (!a || !b || a.kind !== 'dir' || b.kind !== 'dir') return false
    if (normalizeComparePath(a.path) !== normalizeComparePath(b.path)) return false
  }
  return true
}

/**
 * Give one workspace every source folder of its Codex project. Folders the
 * plugin does not manage (for example directories the user added in DSH) are
 * kept after the project's own folders.
 */
async function setWorkspaceDirectories(environments, workspace, managedDirs, serverDir) {
  if (!workspace || !workspace.defaultEnvironmentId) return false
  if (!environments || typeof environments.get !== 'function' || typeof environments.setResources !== 'function') {
    return false
  }
  const environment = environments.get(workspace.defaultEnvironmentId)
  if (!environment) return false
  const existing = Array.isArray(environment.resources) ? environment.resources : []
  const serverNorm = normalizeComparePath(serverDir)
  const next = []
  const seen = new Set()
  for (const dir of managedDirs) {
    const key = normalizeComparePath(dir)
    if (!key || seen.has(key)) continue
    seen.add(key)
    next.push({ kind: 'dir', path: dir })
  }
  for (const resource of existing) {
    if (!resource || resource.kind !== 'dir' || typeof resource.path !== 'string') continue
    const key = normalizeComparePath(resource.path)
    if (!key || seen.has(key)) continue
    // Drop placeholder folders this plugin no longer assigns to the project;
    // user-added directories outside the plugin's server tree stay in place.
    if (key.startsWith(serverNorm + '/') && readCodexWorkspaceMeta(resource.path)) continue
    seen.add(key)
    next.push({ kind: 'dir', path: resource.path })
  }
  if (next.length === 0) return false
  if (!sameResourceList(existing, next)) {
    await withWriteBackSuppressed(() => environments.setResources(workspace.defaultEnvironmentId, next))
  }
  return true
}

const codexProjects = {
  target: serverTargetFor, list: discoverCodexProjectGroups, config: discoverCodexProjects, delete: deleteCodexProject,
}

/**
 * Register/refresh the sidebar hierarchy:
 *   <server> -> <Codex project> -> sessions.
 * The server workspace stays the first level; each remote Codex project is a
 * workspace nested under its server by directory path. The old shared "Codex"
 * parent is retired so it does not add an extra first level.
 */
export function syncCodexWorkspaces(ctx, servers, remote = codexProjects) {
  const run = async () => {
    const registry = ctx.get?.('workspaceRegistry')
    if (!registry || typeof registry.create !== 'function' || typeof registry.resolveByPath !== 'function') {
      return undefined
    }
    const ready = (servers || []).filter((server) => server && server.host)
    if (ready.length === 0) return undefined
    const root = workspaceRoot()
    mkdirSync(root, { recursive: true })
    // Retire the old Codex parent registration. Its directory stays because it
    // holds the server workspace folders; only the extra sidebar level goes.
    try {
      const parent = await registry.resolveByPath(root)
      const empty = parent && (parent.sessionIds?.length ?? 0) === 0
      if (empty && typeof registry.delete === 'function') await registry.delete(parent.id)
    } catch {
      // A parent that cannot be retired (for example because it still owns a
      // session) must not prevent the server workspaces from synchronizing.
    }

    const discovered = await Promise.all(ready.map(async (server) => {
      try {
        return { server, projects: await discoverServerProjects(ctx, server, remote) }
      } catch (error) {
        ctx.logger?.warn?.(
          `remote-codex: project discovery failed for ${server.name || server.host}: ${error?.message || error}`,
        )
        return { server, projects: null, error: String(error?.message || error) }
      }
    }))

    const result = []
    for (const { server, projects, error } of discovered) {
      const dir = serverWorkspaceDir(server)
      mkdirSync(dir, { recursive: true })
      writeWorkspaceMeta(dir, server)
      const serverTitle = server.name || server.host
      let serverWorkspace = await registry.resolveByPath(dir)
      if (!serverWorkspace) {
        serverWorkspace = await registry.create(dir, serverTitle)
      } else if (serverWorkspace.title !== serverTitle && typeof serverWorkspace.setTitle === 'function') {
        await serverWorkspace.setTitle(serverTitle)
      }

      const children = []
      if (projects !== null) {
        const environments = registry.environments
        const canGroup = Boolean(environments
          && typeof environments.get === 'function'
          && typeof environments.setResources === 'function')
        const desiredPaths = new Set()
        for (const project of projects) {
          if (!project || !Array.isArray(project.roots) || project.roots.length === 0) continue
          if (project.roots.some(root => removedRoot(server, project.id, root.path))) continue
          const entries = project.roots.map((root) => {
            const projectDir = join(dir, projectDirName(root.path, server))
            mkdirSync(projectDir, { recursive: true })
            writeWorkspaceMeta(projectDir, server, {
              path: root.path,
              name: project.name || basenameAny(root.path) || 'Codex',
              ...(project.id ? { codexProjectId: project.id } : {}),
              ...(root.localPath ? { localPath: root.localPath } : {}),
            })
            return { root, dir: projectDir }
          })
          const main = entries[0]
          const projectTitle = project.name || basenameAny(main.root.path) || 'Codex'
          const mainWorkspace = await ensureWorkspace(registry, main.dir, projectTitle)
          children.push(mainWorkspace)
          desiredPaths.add(normalizeComparePath(main.dir))

          let grouped = false
          if (canGroup) {
            try {
              grouped = await setWorkspaceDirectories(
                environments,
                mainWorkspace,
                entries.map((entry) => entry.dir),
                dir,
              )
            } catch (error) {
              ctx.logger?.warn?.(
                `remote-codex: cannot set workspace folders for ${projectTitle}: ${error?.message || error}`,
              )
            }
          }
          if (grouped) {
            if (project.id) {
              const remoteByDir = new Map()
              const roots = []
              for (const entry of entries) {
                remoteByDir.set(normalizeComparePath(entry.dir), entry.root.path)
                roots.push(entry.root.path)
              }
              writeBackStates.set(mainWorkspace.id, {
                serverId: server.id,
                projectId: project.id,
                title: String(mainWorkspace.title || '').trim(),
                roots,
                remoteByDir,
              })
            } else {
              writeBackStates.delete(mainWorkspace.id)
            }
            continue
          }
          writeBackStates.delete(mainWorkspace.id)

          // DSH without multi-folder workspaces: keep every source folder as
          // its own project workspace so no folder disappears.
          for (const entry of entries.slice(1)) {
            const title = basenameAny(entry.root.path) || projectTitle
            const workspace = await ensureWorkspace(registry, entry.dir, title)
            children.push(workspace)
            desiredPaths.add(normalizeComparePath(entry.dir))
          }
        }
        // Remove stale project workspaces under this server. The server
        // workspace and every other workspace stay in place.
        try {
          const list = typeof registry.list === 'function' ? registry.list() : []
          const serverNorm = normalizeComparePath(dir)
          for (const workspace of list) {
            if (!workspace || !workspace.id || workspace.id === serverWorkspace.id) continue
            const pathNorm = normalizeComparePath(workspaceMainDirectory(registry, workspace))
            if (!pathNorm.startsWith(serverNorm + '/')) continue
            if (desiredPaths.has(pathNorm)) continue
            if (typeof registry.delete === 'function') {
              cleanupIds.add(workspace.id)
              try { await registry.delete(workspace.id) } finally { cleanupIds.delete(workspace.id) }
              writeBackStates.delete(workspace.id)
            }
          }
        } catch {
          // Stale project cleanup is best-effort.
        }
      }
      result.push({
        server,
        projects,
        workspace: serverWorkspace,
        children,
        ...(error ? { error } : {}),
      })
    }
    return { servers: result }
  }
  syncChain = syncChain.then(run, run)
  return syncChain
}
export function normalizeComparePath(value) {
  return projectPathKey(value)
}

/** Workspace ids of the server and project workspaces under the Codex root. */
export async function listCodexWorkspaceIds(ctx) {
  const registry = ctx.get?.('workspaceRegistry')
  if (!registry || typeof registry.resolveByPath !== 'function') return []
  const root = workspaceRoot()
  const rootNorm = normalizeComparePath(root)
  const ids = []
  try {
    const list = typeof registry.list === 'function' ? registry.list() : []
    for (const workspace of list) {
      if (!workspace || !workspace.id || ids.includes(workspace.id)) continue
      const pathNorm = normalizeComparePath(workspaceMainDirectory(registry, workspace))
      // Only server workspaces (children of the Codex root) get the Codex
      // logo; the retired parent row must stay out of the sidebar.
      if (pathNorm.startsWith(rootNorm + '/')) ids.push(workspace.id)
    }
  } catch {
    // The logo is decorative; workspace discovery failures stay silent.
  }
  return ids
}

function sameRemoteRootList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (normalizeComparePath(left[index]) !== normalizeComparePath(right[index])) return false
  }
  return true
}

function workspaceMappedRoots(state, resources) {
  const roots = []
  let firstMapped = false
  for (let index = 0; index < resources.length; index += 1) {
    const resource = resources[index]
    if (!resource || resource.kind !== 'dir' || typeof resource.path !== 'string') continue
    const remote = state.remoteByDir.get(normalizeComparePath(resource.path))
    if (!remote) continue
    roots.push(remote)
    if (index === 0) firstMapped = true
  }
  return { roots, firstMapped }
}

async function pushWorkspaceEdit(ctx, rawConfig, workspaceId) {
  const state = writeBackStates.get(workspaceId)
  if (!state) return
  const registry = ctx.get?.('workspaceRegistry')
  const workspace = registry?.get?.(workspaceId)
  if (!workspace) return
  const environment = registry.environments?.get?.(workspace.defaultEnvironmentId)
  const resources = Array.isArray(environment?.resources) ? environment.resources : []
  const mapped = workspaceMappedRoots(state, resources)
  const title = typeof workspace.title === 'string' ? workspace.title.trim() : ''
  const titleChanged = title.length > 0 && title !== state.title
  const rootsChanged = mapped.firstMapped && !sameRemoteRootList(mapped.roots, state.roots)
  if (!titleChanged && !rootsChanged) return

  const servers = readServers(ctx, rawConfig)
  const server = servers.find((entry) => entry && entry.id === state.serverId)
  if (!server) return
  const target = await serverTargetFor(ctx, server)
  const changes = {}
  if (titleChanged) changes.name = title
  if (rootsChanged) changes.roots = mapped.roots
  if (Object.keys(changes).length === 0) return

  await updateCodexProject(target, state.projectId, changes)
  if (titleChanged) state.title = title
  if (rootsChanged) state.roots = mapped.roots.slice()
}

/**
 * Watch DSH Workspace saves and write a title or source-folder edit back to
 * the matching Codex project. The initial pull is performed by
 * syncCodexWorkspaces; this listener only reacts to later DSH-side edits.
 * @param {object} ctx - plugin Host context
 * @param {object} rawConfig - this plugin's Loader row config
 */
export function registerCodexWorkspaceWriteBack(ctx, rawConfig, remote = codexProjects) {
  let deleting
  let closed = false
  let timer
  let pending = new Set()
  let chain = Promise.resolve()

  const schedule = (workspaceId) => {
    if (closed) return
    pending.add(workspaceId)
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      const ids = [...pending]
      pending = new Set()
      chain = chain.then(async () => {
        for (const id of ids) {
          if (closed) return
          try {
            await pushWorkspaceEdit(ctx, rawConfig, id)
          } catch (error) {
            ctx.logger?.warn?.(
              `remote-codex: writing the DSH workspace edit to Codex failed: ${error?.message || error}`,
            )
          }
        }
      }).catch(() => {})
    }, 500)
    timer.unref?.()
  }

  const onDomainChanged = (change) => {
    if (closed) return
    if (!change || change.domain !== 'workspace') return
    try {
      // DSH removes the entity before emitting the durable table deletion.
      // Snapshot its path while it is still accessible, but never act on intent alone.
      if (change.table === '' && change.operation === 'put') {
        const mutation = change.value?.pendingMutation
        deleting = undefined
        if (mutation?.operation !== 'delete' || cleanupIds.has(mutation.workspaceId)) return
        const registry = ctx.get?.('workspaceRegistry')
        const dir = workspaceMainDirectory(registry, registry?.get?.(mutation.workspaceId))
        if (!normalizeComparePath(dir).startsWith(normalizeComparePath(workspaceRoot()) + '/')) return
        const meta = readCodexWorkspaceMeta(dir)
        if (!meta?.remotePath || meta.mapping || meta.removed) return
        const server = findServer(ctx, meta.serverId, rawConfig)
        if (server && normalizeComparePath(dir) === normalizeComparePath(join(serverWorkspaceDir(server), projectDirName(meta.remotePath, server)))) {
          deleting = { id: mutation.workspaceId, dir, meta, server }
        }
        return
      }
      if (change.table === 'workspaces' && change.operation === 'deleted' && deleting && deleting.id === change.key) {
        const snapshot = deleting
        deleting = undefined
        pending.delete(change.key)
        writeBackStates.delete(change.key)
        return removeWorkspaceProject(ctx, rawConfig, snapshot, remote)
      }
      if (writeBackSuppressDepth > 0) return
      if (change.table === 'workspaces' && change.operation === 'put') {
        const state = writeBackStates.get(change.key)
        if (!state) return
        const value = change.value
        const title = value && typeof value.title === 'string' ? value.title.trim() : undefined
        if (title !== undefined && title !== state.title) schedule(change.key)
        return
      }
      if (change.table === 'environments' && change.operation === 'put') {
        const registry = ctx.get?.('workspaceRegistry')
        if (!registry || typeof registry.list !== 'function') return
        for (const workspace of registry.list()) {
          if (!workspace || workspace.defaultEnvironmentId !== change.key) continue
          if (writeBackStates.has(workspace.id)) schedule(workspace.id)
        }
      }
    } catch {
      // A workspace change that cannot be matched must not break DSH saves.
    }
  }

  ctx.on('domain/changed', onDomainChanged)
  ctx.effect(() => () => {
    closed = true
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    pending.clear()
  }, 'remote-codex: DSH workspace write-back')
}
