// @local/dsh-remote-codex/remote-models
// Discover the real model catalog used by Codex CLI on the remote host, so
// DSH's model selector shows the same models, reasoning depths and permission
// situation as remote Codex instead of synthetic entries. Discovery uses
// `codex debug models` plus the remote Codex config file; the result is cached.

import { discoverCodexCommand, resolveDefaultRemoteTarget } from './remote-context.js'
import { runSshCollect, cmdQuote, posixQuote } from './remote-ssh.js'

const CACHE_TTL_MS = 30 * 60 * 1000
const RETRY_MS = 30 * 1000

function endpointKey(target) {
  return `${target.host}:${target.port || 22}:${target.username || ''}`
}
const FALLBACK_MODEL = 'codex'
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

let catalog = {
  at: 0,
  endpoint: '',
  signature: '',
  models: [],
  defaultModel: '',
  fallback: true,
  permissions: { sandbox: 'workspace-write', approval: 'on-request' },
  changed: false,
}
let inflight = null

function shellCommand(target, command, args) {
  const words = [command, ...args].map((word) => target.isWindows ? cmdQuote(word) : posixQuote(word))
  if (target.isWindows) {
    const prefix = target.remotePath ? `cd /d ${cmdQuote(target.remotePath)} && ` : ''
    return prefix + words.join(' ')
  }
  const prefix = target.remotePath ? `cd ${posixQuote(target.remotePath)} && ` : ''
  return prefix + words.join(' ')
}

function readCodexFileScript(target, filename) {
  if (target.isWindows) {
    const ps = [
      '$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }',
      `$file = Join-Path $codexHome "${filename}"`,
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      'if (Test-Path -LiteralPath $file) { [Console]::Out.Write([IO.File]::ReadAllText($file)) }',
    ].join('; ')
    const encoded = Buffer.from(ps, 'utf16le').toString('base64')
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  }
  const inner = 'cat "${CODEX_HOME:-$HOME/.codex}/' + filename + '" 2>/dev/null || true'
  return `sh -lc ${posixQuote(inner)}`
}

function effortName(id) {
  const key = String(id || '').toLowerCase()
  const names = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra high',
    max: 'Max',
    ultra: 'Ultra',
    persistent: 'Persistent',
  }
  return names[key] || (key ? key[0].toUpperCase() + key.slice(1) : String(id || ''))
}

function makeModel(id, name, description, priority) {
  return {
    id,
    name: name || id,
    description: description || 'Codex model on the remote host',
    priority: Number.isFinite(Number(priority)) ? Number(priority) : 9999,
    contextWindow: 200000,
    defaultMaxTokens: 16384,
    efforts: [],
    defaultEffort: '',
  }
}

function parseModelCatalog(text) {
  let parsed
  try { parsed = JSON.parse(String(text || '').trim()) } catch { return [] }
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
    const efforts = []
    if (Array.isArray(item.supported_reasoning_levels)) {
      for (const level of item.supported_reasoning_levels) {
        if (!level || typeof level !== 'object' || typeof level.effort !== 'string' || !level.effort) continue
        if (efforts.some((entry) => entry.id === level.effort)) continue
        efforts.push({
          id: level.effort,
          name: effortName(level.effort),
          ...(typeof level.description === 'string' && level.description ? { description: level.description } : {}),
        })
      }
    }
    const preferred = typeof item.default_reasoning_level === 'string' ? item.default_reasoning_level : ''
    const defaultEffort = efforts.some((entry) => entry.id === preferred)
      ? preferred
      : (efforts[0]?.id || '')
    const rawModalities = Array.isArray(item.input_modalities)
      ? item.input_modalities
      : (Array.isArray(item.inputModalities) ? item.inputModalities : [])
    const inputModalities = [...new Set(rawModalities.filter((value) => value === 'text' || value === 'image'))]
    if (rawModalities.length === 0 && item.supports_image_detail_original === true) inputModalities.push('image')
    // DSH treats an omitted declaration as unknown, but ['text'] blocks attachments.
    if (inputModalities.length && !inputModalities.includes('text')) inputModalities.unshift('text')
    models.push({
      id,
      name: typeof item.display_name === 'string' && item.display_name ? item.display_name : id,
      description: typeof item.description === 'string' ? item.description : 'Codex model on the remote host',
      priority: Number(item.priority),
      contextWindow: Number(item.max_context_window) || Number(item.context_window) || 200000,
      defaultMaxTokens: Number(item.max_output_tokens) || 16384,
      ...(inputModalities.length ? { inputModalities } : {}),
      efforts,
      defaultEffort,
    })
  }
  return models
}

/** Parse top-level/profile Codex config for model, reasoning and permissions. */
function parseCodexConfig(text) {
  const top = {}
  const profiles = new Map()
  let section = ''
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const header = line.match(/^\[([^\]]+)\]$/)
    if (header) {
      section = header[1].trim()
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/)
    if (!kv) continue
    let value = kv[2].trim()
    if (value.startsWith('#')) continue
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0]
      const end = value.indexOf(quote, 1)
      value = end > 0 ? value.slice(1, end) : value
    } else {
      const comment = value.search(/\s+#/)
      if (comment >= 0) value = value.slice(0, comment).trim()
    }
    if (section === '') {
      top[kv[1]] = value
    } else if (section.startsWith('profiles.')) {
      const name = section.slice('profiles.'.length).replace(/^["']|["']$/g, '')
      if (!profiles.has(name)) profiles.set(name, {})
      profiles.get(name)[kv[1]] = value
    }
  }
  const profileName = typeof top.profile === 'string' ? top.profile : ''
  const profile = profileName ? (profiles.get(profileName) || {}) : {}
  const pick = (key, fallback) => {
    const value = profile[key] ?? top[key]
    return typeof value === 'string' && value.length > 0 ? value : fallback
  }
  const sandboxRaw = pick('sandbox_mode', 'workspace-write')
  return {
    profile: profileName,
    model: pick('model', ''),
    modelReasoningEffort: pick('model_reasoning_effort', ''),
    sandboxMode: SANDBOX_MODES.has(sandboxRaw) ? sandboxRaw : 'workspace-write',
    approvalPolicy: pick('approval_policy', 'on-request'),
  }
}

function catalogSignature(models, defaultModel, fallback, permissions) {
  const modelSig = models.map((model) => `${model.id}:${model.name}:${model.defaultEffort}:${model.efforts.map((effort) => effort.id).join(',')}:${(model.inputModalities || []).join(',')}`).join('|')
  return `${modelSig}#${defaultModel}#${fallback ? '1' : '0'}#${permissions.sandbox}#${permissions.approval}`
}

/** Discover and cache the remote Codex catalog for one target. */
export async function discoverCodexModelCatalog(ctx, target, collect = runSshCollect) {
  const command = await discoverCodexCommand(ctx, target)
  target.command = command
  const endpoint = endpointKey(target)
  const [modelsResult, configResult] = await Promise.all([
    collect(target, shellCommand(target, command, ['debug', 'models']), {
      timeoutMs: 20000,
      maxOutputChars: 5_000_000,
    }).catch(error => {
      if (error.code !== 'TIMEOUT') throw error
      return { exitCode: -1, stdout: '' }
    }),
    collect(target, readCodexFileScript(target, 'config.toml'), {
      timeoutMs: 10000,
      maxOutputChars: 200000,
    }),
  ])

  const config = parseCodexConfig(configResult.stdout)
  let models = modelsResult.exitCode === 0 ? parseModelCatalog(modelsResult.stdout) : []
  const degraded = models.length === 0

  if (degraded) {
    // A config entry alone has no reasoning metadata. Prefer Codex's own
    // on-disk catalog on cold start, or retain the last successful query.
    if (catalog.endpoint === endpoint && catalog.sourceModels?.length) {
      models = catalog.sourceModels
    } else if (configResult.exitCode === 0) {
      const cached = await collect(target, readCodexFileScript(target, 'models_cache.json'), {
        timeoutMs: 10000, maxOutputChars: 5_000_000,
      }).catch(() => undefined)
      if (cached?.exitCode === 0) models = parseModelCatalog(cached.stdout)
    }
  }
  const sourceModels = models
  models = sourceModels.map(model => ({ ...model }))
  if (config.model && !models.some((model) => model.id === config.model)) {
    models.unshift(makeModel(config.model, config.model, 'Configured on the remote host', -1))
  }
  const fallback = models.length === 0

  let defaultModel = ''
  if (config.model && models.some((model) => model.id === config.model)) defaultModel = config.model
  if (!defaultModel) {
    const byPriority = [...models].sort((a, b) => (a.priority ?? 9999) - (b.priority ?? 9999))
    defaultModel = byPriority[0]?.id || ''
  }
  if (config.modelReasoningEffort) {
    const entry = models.find((model) => model.id === defaultModel)
    if (entry && entry.efforts.some((effort) => effort.id === config.modelReasoningEffort)) {
      entry.defaultEffort = config.modelReasoningEffort
    }
  }

  const permissions = { sandbox: config.sandboxMode, approval: config.approvalPolicy }
  const signature = catalogSignature(models, defaultModel, fallback, permissions)
  const changed = signature !== catalog.signature
  catalog = {
    at: Date.now(),
    degraded,
    sourceModels,
    endpoint,
    signature,
    models,
    defaultModel,
    fallback,
    permissions,
    changed,
  }
  if (changed) {
    try { ctx?.emit?.('llm/adapters-updated') } catch {}
  }
  return catalog
}

/** Return the active remote Codex catalog, discovering it when needed. */
export async function getCodexModelCatalog(ctx, target) {
  if (!target && !catalog.models.length && inflight) return inflight.promise
  const resolvedTarget = target || await resolveDefaultRemoteTarget(ctx)
  if (!resolvedTarget) return undefined
  const endpoint = endpointKey(resolvedTarget)
  if (catalog.endpoint === endpoint && catalog.models.length > 0) {
    catalog.changed = false
    if (Date.now() - catalog.at < (catalog.degraded ? RETRY_MS : CACHE_TTL_MS)) return catalog
    if (!inflight || inflight.endpoint !== endpoint) {
      const promise = discoverCodexModelCatalog(ctx, resolvedTarget)
        .catch(() => catalog)
        .finally(() => {
          if (inflight && inflight.promise === promise) inflight = null
        })
      inflight = { endpoint, promise }
    }
    return catalog
  }
  if (inflight && inflight.endpoint === endpoint) return inflight.promise

  const promise = discoverCodexModelCatalog(ctx, resolvedTarget)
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

