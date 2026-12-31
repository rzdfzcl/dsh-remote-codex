// @local/dsh-remote-codex
// Host plugin: standalone remote Codex mode for workspaces created by this
// plugin's own server settings. No dsh-remote dependency. DSH's model,
// reasoning effort mirror remote Codex. DSH controls session permissions.

import {
  RemoteCodexAdapter,
  REMOTE_CODEX_PROVIDER,
} from './src/codex/codex-bridge.js'
import { getCodexModelCatalog } from './src/remote/remote-models.js'
import {
  isRemoteWorkspaceCwd,
  resolveDefaultRemoteTarget,
  resolveRemoteTarget,
} from './src/remote/remote-context.js'
import {
  pickLocalModel,
  restoreGlobalDefault,
} from './src/server/dsh-sync.js'
import { registerServerApi } from './src/server/server-api.js'
import { installMappedReveal, installRemoteFiles } from './src/server/remote-files.js'
import { stopMappings } from './src/projects/live-mapping.js'
import { installConfiguredHostedDsh } from './src/hosted/dsh/hosted-dsh-configured.js'
import { closeTurnConnections, registerTurnInbox } from './src/codex/codex-turns.js'
import { stopServerRetirement } from './src/remote/remote-projects.js'
import { closeAllApprovalBridges } from './src/codex/codex-approvals.js'
import {
  migrateLegacyServers,
  readServers,
  registerCodexWorkspaceWriteBack,
  syncCodexWorkspaces,
} from './src/server/server-config.js'
import { registerScheduleAutomation } from './src/schedule/automation.js'
import { registerSessionArchive } from './src/codex/codex-sessions.js'

export const inject = ['llm']

/** Choose the remote selection that matches the remote catalog; undefined means no write. */
function remoteSelectionFor(current, catalog) {
  const entry = current && current.provider === REMOTE_CODEX_PROVIDER
    ? catalog.models.find((model) => model.id === current.model)
    : undefined
  if (entry) {
    const effortValid = current.reasoningEffort
      && entry.efforts.some((effort) => effort.id === current.reasoningEffort)
    const desiredEffort = effortValid ? current.reasoningEffort : entry.defaultEffort
    if (!desiredEffort || desiredEffort === current.reasoningEffort) return undefined
    return { provider: REMOTE_CODEX_PROVIDER, model: entry.id, reasoningEffort: desiredEffort }
  }
  const defaultEntry = catalog.models.find((model) => model.id === catalog.defaultModel) || catalog.models[0]
  if (!defaultEntry) return undefined
  return {
    provider: REMOTE_CODEX_PROVIDER,
    model: defaultEntry.id,
    ...(defaultEntry.defaultEffort ? { reasoningEffort: defaultEntry.defaultEffort } : {}),
  }
}

export async function apply(ctx, config) {
  const adapter = new RemoteCodexAdapter(ctx)
  ctx.effect(() => {
    const handle = ctx.llm.registerAdapter([REMOTE_CODEX_PROVIDER], adapter)
    return () => handle()
  }, 'dsh-remote-codex: LLM adapter')

  registerServerApi(ctx, config)
  registerTurnInbox(ctx)
  ctx.inject(['sessionController'], inner => {
    inner.effect(() => installMappedReveal(inner.sessionController), 'remote-codex: reveal mapped files')
  })
  ctx.inject(['workspaceRegistry'], inner => {
    registerSessionArchive(inner)
  })
  ctx.inject(['workspaceFiles'], inner => {
    inner.effect(() => installRemoteFiles(ctx, inner.workspaceFiles), 'remote-codex: workspace file preview')
  })
  installConfiguredHostedDsh(ctx)
  registerCodexWorkspaceWriteBack(ctx, config)
  ctx.effect(() => () => { stopMappings(); stopServerRetirement(); closeTurnConnections(); closeAllApprovalBridges() }, 'dsh-remote-codex: approval bridges')

  let restoreTimer
  const scheduleDefaultRestore = () => {
    if (restoreTimer) clearTimeout(restoreTimer)
    restoreTimer = setTimeout(() => {
      restoreTimer = undefined
      void restoreGlobalDefault(ctx)
    }, 800)
    restoreTimer.unref?.()
  }
  ctx.effect(() => () => {
    if (restoreTimer) clearTimeout(restoreTimer)
  }, 'dsh-remote-codex: default-model restore timer')

  const selectLocalFallback = async (agent) => {
    const current = agent?.model?.current?.()
    if (!current || current.provider !== REMOTE_CODEX_PROVIDER) return false
    const fallback = await pickLocalModel(ctx)
    if (!fallback) return false
    agent.model.select({ provider: fallback.provider, model: fallback.model })
    return true
  }

  const applyRemoteCatalog = (agent, catalog) => {
    if (!catalog || catalog.models.length === 0) return
    const selection = remoteSelectionFor(agent?.model?.current?.(), catalog)
    if (selection) agent.model.select(selection)
  }

  // Enter Remote Codex mode for a remote workspace session. Strict mode is
  // used before an automation delivery: the reminder must not fall back to a
  // local model or the placeholder directory when the remote is unavailable.
  const configureRemoteAgent = async (agent, { strict = false } = {}) => {
    const header = agent?.session?.header
    if (!header) {
      if (strict) throw new Error('the scheduled session has no header')
      return
    }
    if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) return
    if (!isRemoteWorkspaceCwd(header.cwd)) {
      if (await selectLocalFallback(agent)) scheduleDefaultRestore()
      return
    }
    const target = await resolveRemoteTarget(ctx, { sessionCwd: header.cwd })
    if (!target) {
      const message = 'no configured Codex server matches the remote workspace'
      if (strict) throw new Error(message)
      ctx.logger?.warn?.(`remote-codex: ${message}`)
      return
    }
    let catalog
    try {
      catalog = await getCodexModelCatalog(ctx, target)
    } catch (error) {
      if (strict) throw new Error(`remote model discovery failed: ${error?.message || error}`)
      ctx.logger?.warn?.(`remote-codex: remote model discovery failed: ${error?.message || error}`)
      return
    }
    if (!catalog || catalog.models.length === 0) {
      const message = 'the remote Codex model catalog is empty'
      if (strict) throw new Error(message)
      ctx.logger?.warn?.(`remote-codex: ${message}`)
      return
    }
    applyRemoteCatalog(agent, catalog)
    if (strict) {
      const current = agent?.model?.current?.()
      if (!current || current.provider !== REMOTE_CODEX_PROVIDER) {
        throw new Error('the session could not enter Remote Codex mode')
      }
    }
  }

  // Our own Codex workspaces enter Codex mode; every other (local) workspace
  // stays off it. The workspace marker is this plugin's, not dsh-remote's.
  ctx.on('agent/created', async (payload) => {
    try {
      const agent = payload && payload.agent
      await configureRemoteAgent(agent)
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: failed to configure remote Codex mode: ${error?.message || error}`)
    }
  })

  // DSH's Automation tasks resolve the target Session before enqueueing the
  // reminder. A task whose Workspace is a remote Codex project enters Remote
  // Codex mode first; an unreachable server fails the delivery instead of
  // running the instruction against the local placeholder.
  registerScheduleAutomation(ctx, configureRemoteAgent)

  // DSH saves a model picked in the selector as the deployment default. Keep
  // Remote Codex from leaking into local workspaces, and never let a local
  // session stay in Codex mode.
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'model/selection') return
    const data = event.data || {}
    if (data.provider !== REMOTE_CODEX_PROVIDER) return
    scheduleDefaultRestore()
    if (isRemoteWorkspaceCwd(session?.header?.cwd)) return
    const agent = ctx.get?.('agents')?.get?.(session?.id)
    if (!agent) return
    setTimeout(() => {
      void selectLocalFallback(agent)
        .then((changed) => { if (changed) scheduleDefaultRestore() })
        .catch(() => {})
    }, 0)
  })

  ctx.inject(['agentDefaultModel'], (inner) => {
    inner.effect(() => {
      const timer = setTimeout(() => { void restoreGlobalDefault(ctx) }, 1000)
      timer.unref?.()
      return () => clearTimeout(timer)
    }, 'dsh-remote-codex: restore local default model')
  })

  const initialize = async () => {
    try {
      const servers = await migrateLegacyServers(ctx, config)
      await syncCodexWorkspaces(ctx, servers)
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: server initialization failed: ${error?.message || error}`)
    }
    if (readServers(ctx, config).length === 0) {
      // No configured server means no Codex workspace yet. If a stale Remote
      // Codex selection exists anywhere, restore a local model.
      try { await restoreGlobalDefault(ctx) } catch {}
      return
    }
    try {
      const target = await resolveDefaultRemoteTarget(ctx)
      if (!target) return
      const catalog = await getCodexModelCatalog(ctx, target)
      if (!catalog) return
      const agents = ctx.get?.('agents')
      const list = typeof agents?.list === 'function' ? agents.list() : []
      for (const agent of list) {
        try {
          const header = agent?.session?.header
          if (header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0) continue
          const current = agent?.model?.current?.()
          if (!current) continue
          if (isRemoteWorkspaceCwd(header?.cwd)) {
            if (current.provider !== REMOTE_CODEX_PROVIDER) continue
            applyRemoteCatalog(agent, catalog)
          } else if (current.provider === REMOTE_CODEX_PROVIDER) {
            if (await selectLocalFallback(agent)) scheduleDefaultRestore()
          }
        } catch {
          // One unattached agent must not stop the others.
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: remote model discovery failed: ${error?.message || error}`)
    }
  }

  // Server settings migration and Codex workspace creation need these services.
  ctx.inject(['workspaceRegistry', 'configEditor'], () => {
    void initialize()
  })
}
