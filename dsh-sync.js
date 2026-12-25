// @local/dsh-remote-codex/dsh-sync
// Adapters between remote Codex's own state and DSH's session controls:
//  - pick a non-Codex model for local workspaces / global default restoration
//  - mirror remote Codex sandbox + approval policy into DSH's permission presets
//  - read DSH's current permission preset so Codex receives the same knobs

const REMOTE_CODEX_PROVIDER = 'remote-codex'
const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

/** Pick the first usable non-Codex model from the live DSH model catalog. */
export async function pickLocalModel(ctx) {
  const llm = ctx.get?.('llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return undefined
  let providers = []
  try { providers = llm.listProviders() } catch { return undefined }
  for (const provider of providers) {
    if (!provider || typeof provider.id !== 'string' || provider.id === REMOTE_CODEX_PROVIDER) continue
    try {
      const models = await llm.listModels(provider.id)
      if (Array.isArray(models) && models.length > 0) {
        const first = models[0]
        if (first && typeof first.id === 'string' && first.id.length > 0) {
          return { provider: provider.id, model: first.id }
        }
      }
    } catch {
      // Skip providers that are not usable right now.
    }
  }
  return undefined
}

/** Restore the deployment default away from Remote Codex after DSH saved it. */
export async function restoreGlobalDefault(ctx) {
  const defaults = ctx.get?.('agentDefaultModel')
  if (!defaults || typeof defaults.currentSelection !== 'function' || typeof defaults.saveSelection !== 'function') return false
  let current
  try { current = defaults.currentSelection() } catch { return false }
  if (!current || current.provider !== REMOTE_CODEX_PROVIDER) return false
  const fallback = await pickLocalModel(ctx)
  if (!fallback) return false
  try {
    await defaults.saveSelection(fallback)
    return true
  } catch {
    return false
  }
}

function permissionService(ctx) {
  return ctx.get?.('permissionPresets')
}

function availablePresetNames(service) {
  try {
    if (service && Array.isArray(service.names)) return service.names
  } catch {}
  try {
    if (service && typeof service.catalog === 'function') {
      return service.catalog().options.map((option) => option.value)
    }
  } catch {}
  return []
}

function presetSpec(service, name) {
  if (!service || typeof service.resolve !== 'function') return undefined
  try { return service.resolve(name) } catch { return undefined }
}

/**
 * Mirror remote Codex's sandbox and approval policy into the DSH session. A
 * configured preset is selected when one matches exactly; otherwise the exact
 * knobs are written so DSH reports the custom combination rather than lying.
 */
export function syncDshPermissions(ctx, session, remotePermissions) {
  if (!session || !remotePermissions) return false
  const sandbox = SANDBOX_MODES.includes(remotePermissions.sandbox) ? remotePermissions.sandbox : 'workspace-write'
  const approval = remotePermissions.approval === 'never' ? 'never' : 'ask'
  const service = permissionService(ctx)
  const names = availablePresetNames(service)
  let matching = ''
  for (const name of names) {
    const spec = presetSpec(service, name)
    if (spec && spec.sandbox === sandbox && spec.approval === approval) {
      matching = name
      break
    }
  }
  try {
    if (matching && service && typeof service.set === 'function') {
      const current = typeof service.current === 'function' ? service.current(session) : undefined
      if (current === matching) return false
      service.set(session, matching)
      return true
    }
    if (typeof session.append === 'function') {
      session.append('sandbox/mode', { mode: sandbox })
      session.append('approval/policy', { policy: approval })
      return true
    }
  } catch {
    // Permission mirroring is best-effort and must not fail a model call.
  }
  return false
}

/**
 * Resolve the permission knobs Codex should run with. DSH's live preset is
 * authoritative once the user changes it; otherwise use remote Codex's own
 * configured values.
 */
export function resolveCodexPermissions(ctx, sessionId, remotePermissions) {
  const fallback = {
    sandbox: SANDBOX_MODES.includes(remotePermissions?.sandbox) ? remotePermissions.sandbox : 'workspace-write',
    approval: remotePermissions?.approval || 'on-request',
  }
  const sessions = ctx.get?.('sessions')
  const session = sessionId && sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  const service = permissionService(ctx)
  if (!session || !service || typeof service.current !== 'function') return fallback
  let name
  try { name = service.current(session) } catch { return fallback }
  if (!name || name === 'custom' || name === 'auto') return fallback
  const spec = presetSpec(service, name)
  if (!spec || !SANDBOX_MODES.includes(spec.sandbox)) return fallback
  return {
    sandbox: spec.sandbox,
    approval: spec.approval === 'never' ? 'never' : 'on-request',
  }
}

