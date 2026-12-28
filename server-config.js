// @local/dsh-remote-codex/server-config
// Standalone Codex server configuration (no dsh-remote dependency).
//
// Non-secret server fields live in this plugin's Loader row config under
// `servers`; each server's SSH password lives in DSH's credential store.
// Each ready server gets a local placeholder workspace whose sessions run
// Codex on that server; the placeholder contains only a metadata file naming
// the server to use.

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function workspaceRoot() {
  return join(dshHome(), 'codex-workspaces')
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

function makeDirName(server) {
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
    remotePath: String(source.remotePath ?? '').trim(),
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
    if (!server.remotePath) throw new Error(`服务器「${server.name || server.id}」缺少远程目录。`)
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
  const servers = []
  const seen = new Set()
  for (const input of inputs) {
    const existingServer = input && typeof input.id === 'string' ? existingById.get(input.id) : undefined
    const server = normalizeServer(input, existingServer)
    if (!server || seen.has(server.id)) continue
    seen.add(server.id)
    servers.push(server)
  }
  validateServers(servers)

  // Passwords: a non-empty password replaces; clearPassword removes; blank keeps.
  for (const input of inputs) {
    if (!input || typeof input.id !== 'string' || !input.id) continue
    if (input.clearPassword === true) await deleteServerPassword(ctx, input.id)
    else if (typeof input.password === 'string' && input.password.length > 0) {
      await setServerPassword(ctx, input.id, input.password)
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

export async function describeServers(ctx, servers) {
  const credentials = ctx.get?.('credentials')
  return Promise.all(servers.map(async (server) => {
    let hasPassword = false
    if (credentials && typeof credentials.describeRecord === 'function') {
      const info = await credentials.describeRecord(passwordKey(server.id)).catch(() => undefined)
      hasPassword = Boolean(info?.configured)
    }
    return { ...server, hasPassword }
  }))
}

function legacyRemoteCwd() {
  try {
    const parsed = JSON.parse(readFileSync(join(dshHome(), 'remote-codex', 'session-options.json'), 'utf8'))
    const value = parsed?.defaults?.remoteCwd
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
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
    remotePath: raw.remoteCwd || legacyRemoteCwd(),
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
  try {
    const file = join(cwd, WORKSPACE_META)
    if (!existsSync(file)) return undefined
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    if (!meta || typeof meta !== 'object' || typeof meta.serverId !== 'string' || !meta.serverId) return undefined
    return { serverId: meta.serverId }
  } catch {
    return undefined
  }
}

function writeWorkspaceMeta(dir, server) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, WORKSPACE_META), JSON.stringify({ version: 1, serverId: server.id }, null, 2), 'utf8')
}

let syncChain = Promise.resolve()

/**
 * Register/refresh one top-level Codex workspace per server. The old shared
 * "Codex" parent workspace is retired so the sidebar lists the server
 * workspaces directly instead of adding an extra first level.
 */
export function syncCodexWorkspaces(ctx, servers) {
  const run = async () => {
    const registry = ctx.get?.('workspaceRegistry')
    if (!registry || typeof registry.create !== 'function' || typeof registry.resolveByPath !== 'function') {
      return undefined
    }
    const ready = (servers || []).filter((server) => server && server.host && server.remotePath)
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
    const children = []
    for (const server of ready) {
      const dir = join(root, server.dirName || makeDirName(server))
      writeWorkspaceMeta(dir, server)
      let workspace = await registry.resolveByPath(dir)
      if (!workspace) {
        workspace = await registry.create(dir, server.name || server.host)
      } else if (workspace.title !== (server.name || server.host) && typeof workspace.setTitle === 'function') {
        await workspace.setTitle(server.name || server.host)
      }
      children.push(workspace)
    }
    return { children }
  }
  syncChain = syncChain.then(run, run)
  return syncChain
}
function normalizeComparePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** Workspace ids of the server workspaces under the Codex root. */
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
      const pathNorm = normalizeComparePath(workspace.path)
      // Only server workspaces (children of the Codex root) get the Codex
      // logo; the retired parent row must stay out of the sidebar.
      if (pathNorm.startsWith(rootNorm + '/')) ids.push(workspace.id)
    }
  } catch {
    // The logo is decorative; workspace discovery failures stay silent.
  }
  return ids
}
