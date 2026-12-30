// @local/dsh-remote-codex/dsh-sync
// Adapters between remote Codex's own state and DSH's session controls:
//  - pick a non-Codex model for local workspaces / global default restoration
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

/** Read DSH's live session on every submission, including restored threads. */
export function resolveCodexPermissions(ctx, sessionId, remotePermissions) {
  const fallback = {
    sandbox: SANDBOX_MODES.includes(remotePermissions?.sandbox) ? remotePermissions.sandbox : 'workspace-write',
    approval: remotePermissions?.approval || 'on-request',
  }
  if (!sessionId) return fallback
  const session = ctx.get?.('agents')?.get?.(sessionId)?.session ?? ctx.get?.('sessions')?.get?.(sessionId)
  if (!session) return fallback

  const service = ctx.get?.('permissionPresets')
  const current = service?.current?.(session)
  // current() already accounts for the live knobs. Only custom or older
  // hosts need a separate read of the legacy projection.
  const state = !current || current === 'custom' || !service?.resolve
    ? ctx.get?.('sessionProjections')?.stateOf?.(session, 'permissions') : undefined
  const name = current ?? state?.preset
  // Auto relies on DSH reviewing each local tool call. Remote tools bypass that reviewer.
  if (name === 'auto') return { sandbox: 'workspace-write', approval: 'on-request', reviewer: 'user' }
  const spec = name && name !== 'custom' ? service?.resolve?.(name) : undefined
  if (!spec && !state && !name) return fallback
  const sandbox = state?.sandbox ?? spec?.sandbox ?? ctx.get?.('shell')?.sandboxMode
  const approval = state?.approval ?? spec?.approval ?? ctx.get?.('approval')?.config?.policy
  if (!SANDBOX_MODES.includes(sandbox)) throw new Error('Cannot resolve DSH session sandbox.')
  return { sandbox, approval: approval === 'never' ? 'never' : 'on-request', reviewer: 'user' }
}

