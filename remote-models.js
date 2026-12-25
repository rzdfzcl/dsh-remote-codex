// @local/dsh-remote-codex/remote-models
// Discover the real model catalog used by Codex CLI on the remote host, so
// DSH's model selector shows the same models as remote Codex (for example
// GPT-6.2 Sol) instead of a synthetic "Codex" entry. Discovery uses
// `codex debug models` plus the remote Codex config file; the result is cached.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readConfig } from './host-config.js'
import { resolveRemoteTarget, discoverCodexCommand, readRemoteWorkspaceMeta } from './remote-context.js'
import { runSshCollect, cmdQuote, posixQuote } from './remote-ssh.js'

const CACHE_TTL_MS = 30 * 60 * 1000
const FALLBACK_MODEL = 'codex'

let catalog = {
  at: 0,
  endpoint: '',
  signature: '',
  models: [],
  defaultModel: FALLBACK_MODEL,
  fallback: true,
  changed: false,
}
let inflight = null

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function endpointKey(target) {
  return `${target.host}:${target.port || 22}:${target.username || ''}`
}

/** Immediate mirror directories under dsh-remote's remote-workspaces root. */
function findWorkspaceMirrors() {
  const root = join(dshHome(), 'remote-workspaces')
  const found = []
  try {
    for (const hostEntry of readdirSync(root, { withFileTypes: true })) {
      if (!hostEntry.isDirectory() || hostEntry.name.startsWith('.')) continue
      const hostDir = join(root, hostEntry.name)
      if (existsSync(join(hostDir, '.dsh-remote-meta.json'))) found.push(hostDir)
      let children = []
      try { children = readdirSync(hostDir, { withFileTypes: true }) } catch {}
      for (const wsEntry of children) {
        if (!wsEntry.isDirectory() || wsEntry.name.startsWith('.')) continue
        const wsDir = join(hostDir, wsEntry.name)
        if (existsSync(join(wsDir, '.dsh-remote-meta.json'))) found.push(wsDir)
      }
    }
  } catch {
    // No remote workspaces yet.
  }
  return found
}

/**
 * A target for catalog discovery without a session: prefer any known remote
 * workspace mirror, then the plugin's fallback Host settings.
 */
export async function resolveDefaultRemoteTarget(ctx, config) {
  for (const dir of findWorkspaceMirrors()) {
    const meta = readRemoteWorkspaceMeta(dir)
    if (!meta) continue
    const target = await resolveRemoteTarget(ctx, config, { sessionCwd: dir })
    if (target) return target
  }
  return resolveRemoteTarget(ctx, config, {})
}

function shellCommand(target, command, args) {
  const words = [command, ...args].map((word) => target.isWindows ? cmdQuote(word) : posixQuote(word))
  if (target.isWindows) {
    const prefix = target.remotePath ? `cd /d ${cmdQuote(target.remotePath)} && ` : ''
    return prefix + words.join(' ')
  }
  const prefix = target.remotePath ? `cd ${posixQuote(target.remotePath)} && ` : ''
  return prefix + words.join(' ')
}

function readConfigScript(target) {
  if (target.isWindows) {
    const ps = [
      '$home = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }',
      '$file = Join-Path $home "config.toml"',
      'if (Test-Path -LiteralPath $file) { [Console]::Out.Write((Get-Content -Raw -LiteralPath $file)) }',
    ].join('; ')
    const encoded = Buffer.from(ps, 'utf16le').toString('base64')
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  }
  const inner = 'cat "${CODEX_HOME:-$HOME/.codex}/config.toml" 2>/dev/null || true'
  return `sh -lc ${posixQuote(inner)}`
}

function makeModel(id, name, description, priority) {
  return {
    id,
    name: name || id,
    description: description || 'Codex model on the remote host',
    priority: Number.isFinite(Number(priority)) ? Number(priority) : 9999,
    contextWindow: 200000,
    defaultMaxTokens: 16384,
  }
}

function parseModelCatalog(text) {
  let parsed
  try { parsed = JSON.parse(String(text || '')) } catch { return [] }
  const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : []
  const seen = new Set()
  const models = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.slug === 'string' ? item.slug : (typeof item.id === 'string' ? item.id : '')
    if (!id || seen.has(id)) continue
    const visibility = typeof item.visibility === 'string' ? item.visibility : 'list'
    if (visibility !== 'list') continue
    seen.add(id)
    models.push({
      id,
      name: typeof item.display_name === 'string' && item.display_name ? item.display_name : id,
      description: typeof item.description === 'string' ? item.description : 'Codex model on the remote host',
      priority: Number(item.priority),
      contextWindow: Number(item.max_context_window) || Number(item.context_window) || 200000,
      defaultMaxTokens: Number(item.max_output_tokens) || 16384,
    })
  }
  return models
}

/** Read a top-level `model`/`profile` and the selected profile's model. */
function parseConfiguredModel(text) {
  const lines = String(text || '').split(/\r?\n/)
  let section = ''
  let profile = ''
  let topModel = ''
  const profileModels = new Map()
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const header = line.match(/^\[([^\]]+)\]$/)
    if (header) {
      section = header[1].trim()
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (!kv) continue
    const key = kv[1]
    let value = kv[2].trim()
    if (value.startsWith('#')) continue
    if ((value.startsWith('"') && value.includes('"', 1)) || (value.startsWith("'") && value.includes("'", 1))) {
      const quote = value[0]
      const end = value.indexOf(quote, 1)
      value = end > 0 ? value.slice(1, end) : value
    } else {
      const comment = value.search(/\s+#/)
      if (comment >= 0) value = value.slice(0, comment).trim()
    }
    if (section === '') {
      if (key === 'model') topModel = value
      else if (key === 'profile') profile = value
    } else if (profile && section === `profiles.${profile}` && key === 'model') {
      profileModels.set(profile, value)
    }
  }
  return profileModels.get(profile) || topModel || ''
}

function catalogSignature(models, defaultModel, fallback) {
  return models.map((model) => `${model.id}:${model.name}`).join('|') + `#${defaultModel}#${fallback ? '1' : '0'}`
}

/**
 * Discover and cache the remote Codex model catalog for one target.
 * @returns {Promise<object>} catalog with a transient `changed` flag.
 */
export async function discoverCodexModelCatalog(ctx, config, target) {
  const command = await discoverCodexCommand(ctx, target, config)
  target.command = command
  const endpoint = endpointKey(target)
  const [modelsResult, configResult] = await Promise.all([
    runSshCollect(target, shellCommand(target, command, ['debug', 'models']), {
      timeoutMs: 20000,
      maxOutputChars: 5_000_000,
    }),
    runSshCollect(target, readConfigScript(target), {
      timeoutMs: 10000,
      maxOutputChars: 200000,
    }),
  ])

  let models = parseModelCatalog(modelsResult.stdout)
  const configured = parseConfiguredModel(configResult.stdout)
  let fallback = false

  if (models.length === 0) {
    if (configured) {
      models = [makeModel(configured, configured, 'Configured on the remote host', -1)]
    } else if (catalog.endpoint === endpoint && catalog.models.length > 0) {
      // Keep the previous catalog on a transient discovery failure.
      models = catalog.models
    } else {
      models = [makeModel(FALLBACK_MODEL, 'Codex', 'Remote Codex CLI', 0)]
      fallback = true
    }
  } else if (configured && !models.some((model) => model.id === configured)) {
    models.unshift(makeModel(configured, configured, 'Configured on the remote host', -1))
  }

  let defaultModel = ''
  if (configured && models.some((model) => model.id === configured)) defaultModel = configured
  if (!defaultModel) {
    const byPriority = [...models].sort((a, b) => (a.priority ?? 9999) - (b.priority ?? 9999))
    defaultModel = byPriority[0]?.id || FALLBACK_MODEL
  }

  const signature = catalogSignature(models, defaultModel, fallback)
  const changed = signature !== catalog.signature
  catalog = {
    at: Date.now(),
    endpoint,
    signature,
    models,
    defaultModel,
    fallback,
    changed,
  }
  if (changed) {
    try { ctx?.emit?.('llm/adapters-updated') } catch {}
  }
  return catalog
}

/**
 * Return the active remote Codex catalog, discovering it when needed. The
 * discovery is shared across concurrent callers so the model picker and agent
 * creation trigger only one SSH round trip.
 */
export async function getCodexModelCatalog(ctx, config, target) {
  const resolvedTarget = target || await resolveDefaultRemoteTarget(ctx, config)
  if (!resolvedTarget) return undefined
  const endpoint = endpointKey(resolvedTarget)
  if (catalog.endpoint === endpoint && catalog.models.length > 0) {
    catalog.changed = false
    if (Date.now() - catalog.at < CACHE_TTL_MS) return catalog
    // The catalog is stale: answer from cache now and refresh in the background,
    // so opening the model picker or starting a turn never waits on SSH.
    if (!inflight || inflight.endpoint !== endpoint) {
      const promise = discoverCodexModelCatalog(ctx, config, resolvedTarget)
        .catch(() => catalog)
        .finally(() => {
          if (inflight && inflight.promise === promise) inflight = null
        })
      inflight = { endpoint, promise }
    }
    return catalog
  }
  if (inflight && inflight.endpoint === endpoint) return inflight.promise

  const promise = discoverCodexModelCatalog(ctx, config, resolvedTarget)
    .finally(() => {
      if (inflight && inflight.promise === promise) inflight = null
    })
  inflight = { endpoint, promise }
  return promise
}

export function getActiveModelCatalog() {
  return catalog
}

export function findCatalogModel(modelId) {
  if (typeof modelId !== 'string') return undefined
  return catalog.models.find((model) => model.id === modelId)
}

export function isCatalogFallback() {
  return catalog.fallback
}

export { FALLBACK_MODEL }

