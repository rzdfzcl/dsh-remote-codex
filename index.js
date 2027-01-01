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
  inspectWorkspace,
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
import { latestModelSelection, registerWorkspaceModelGuard } from './src/codex/workspace-model-guard.js'
import { installAgentWorkspaceBridge } from './src/remote/agent-workspace-bridge.js'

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

  // A local model in a remote project runs the local DSH Agent, while its file,
  // search and shell tools execute on the remote project over SSH. Keep the
  // old workspace guard (project type forces Remote Codex) when this bridge
  // cannot load, e.g. on a DSH release without the 0.4 file API.
  let remoteAgentTools = false
  try {
    const bridge = await installAgentWorkspaceBridge(ctx, { logger: ctx.logger })
    remoteAgentTools = bridge.available === true
  } catch (error) {
    ctx.logger?.warn?.(`remote-codex: remote agent tool bridge failed: ${error?.message || error}`)
  }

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

  // The selected model decides which Agent side runs; the workspace kind
  // decides where its files live. A remote project may run a local model only
  // when the remote agent tool bridge routes local file, search and shell
  // tools to the server. Ordinary local workspaces still refuse Remote Codex.
  // The guard also covers model changes made to a live session, which do not
  // emit agent/created.
  const modelGuard = registerWorkspaceModelGuard(ctx, {
    inspectWorkspace,
    configureRemoteAgent,
    selectLocalFallback,
    scheduleDefaultRestore,
    logger: ctx.logger,
    remoteProjectLocalModels: remoteAgentTools,
  })

  // A new remote workspace session starts on Remote Codex. A resumed session
  // that already chose a local model keeps that choice whenever its workspace
  // kind and the remote agent tool bridge allow a local Agent there; every
  // other local workspace stays off Remote Codex. The workspace marker is this
  // plugin's, not dsh-remote's.
  ctx.on('agent/created', async (payload) => {
    try {
      const agent = payload && payload.agent
      const info = inspectWorkspace(agent?.session?.header?.cwd) || { kind: 'local' }
      const latest = latestModelSelection(agent?.session)
      const keepLocal = latest !== undefined
        && latest.provider !== REMOTE_CODEX_PROVIDER
        && (info.kind === 'mapped-local'
          || (info.kind === 'remote-project' && remoteAgentTools && Boolean(info.meta?.remotePath)))
      if (!keepLocal) await configureRemoteAgent(agent)
      modelGuard.rememberAgent(agent)
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: failed to configure remote Codex mode: ${error?.message || error}`)
    }
  })

  // DSH's Automation tasks resolve the target Session before enqueueing the
  // reminder. A task whose Workspace is a remote Codex project enters Remote
  // Codex mode first; an unreachable server fails the delivery instead of
  // running the instruction against the local placeholder.
  registerScheduleAutomation(ctx, configureRemoteAgent)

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
    const agents = ctx.get?.('agents')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    try {
      const target = await resolveDefaultRemoteTarget(ctx)
      if (!target) return
      const catalog = await getCodexModelCatalog(ctx, target)
      if (!catalog) return
      for (const agent of list) {
        try {
          const header = agent?.session?.header
          if (header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0) continue
          const current = agent?.model?.current?.()
          if (!current) continue
          if (isRemoteWorkspaceCwd(header?.cwd)) {
            if (current.provider !== REMOTE_CODEX_PROVIDER) continue
            applyRemoteCatalog(agent, catalog)
            modelGuard.rememberAgent(agent)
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
