// @local/dsh-remote-codex/workspace-model-guard
// Keep a session's model route consistent with its workspace:
// - The selected model decides which Agent side runs: a local model uses the
//   local DSH Agent, Remote Codex uses the remote Codex Agent.
// - An ordinary local workspace must not run Remote Codex, because Remote
//   Codex edits remote files or a live-mapped local folder only.
// - A live mapping exposes a local folder to Remote Codex, so either model is
//   safe there.
// - A remote project placeholder may run a local model only when the plugin
//   routes local file, search and shell tools to the remote workspace
//   (`remoteProjectLocalModels`). Without that bridge, selecting a local model
//   there is reverted to Remote Codex, as before.
// A model can be changed while a session is live, without another
// agent/created event. The guard therefore remembers the last Remote Codex
// choice, reverts an unsafe selection once the Session append completes, and
// refuses a model step if a wrong route is still captured.

const REMOTE_CODEX_PROVIDER = 'remote-codex'

export function isRemoteSelection(selection) {
  return Boolean(selection
    && selection.provider === REMOTE_CODEX_PROVIDER
    && typeof selection.model === 'string'
    && selection.model.length > 0)
}

function copyRemoteSelection(selection) {
  if (!isRemoteSelection(selection)) return undefined
  const copy = { provider: REMOTE_CODEX_PROVIDER, model: selection.model }
  if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) {
    copy.reasoningEffort = selection.reasoningEffort
  }
  return copy
}

/** Latest Remote Codex selection recorded in a Session, even after later local selections. */
export function lastRemoteSelection(session) {
  try {
    const config = session?.requestHeader?.()?.config
    if (isRemoteSelection(config)) return copyRemoteSelection(config)
  } catch {}
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    if (Array.isArray(events)) {
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]
        if (event?.type === 'model/selection' && isRemoteSelection(event.data)) {
          return copyRemoteSelection(event.data)
        }
      }
    }
  } catch {}
  return undefined
}

/** Latest model selection of any provider recorded in a Session, newest first. */
export function latestModelSelection(session) {
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    if (Array.isArray(events)) {
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]
        if (event?.type === 'model/selection' && event.data
          && typeof event.data.provider === 'string' && typeof event.data.model === 'string') {
          return { provider: event.data.provider, model: event.data.model }
        }
      }
    }
  } catch {}
  try {
    const config = session?.requestHeader?.()?.config
    if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
  } catch {}
  return undefined
}

export function remoteWorkspaceModelError(meta) {
  const project = typeof meta?.projectName === 'string' && meta.projectName.trim()
    ? ` "${meta.projectName.trim()}"`
    : ''
  const target = typeof meta?.remotePath === 'string' && meta.remotePath.trim()
    ? ` at ${meta.remotePath.trim()}`
    : ''
  return `Remote project workspace${project}${target} cannot run a local model: local file and shell tools would change this computer's placeholder or a local clone instead of the remote project. Switch to Remote Codex here, or open the local copy as a local workspace.`
}

export function localWorkspaceModelError() {
  return 'This local workspace cannot run Remote Codex: Remote Codex edits only a remote project workspace. Select a local model here, or open the remote project workspace.'
}

export function registerWorkspaceModelGuard(ctx, {
  inspectWorkspace,
  configureRemoteAgent,
  selectLocalFallback,
  scheduleDefaultRestore,
  logger = ctx?.logger,
  remoteProjectLocalModels = false,
} = {}) {
  if (!ctx || typeof ctx.on !== 'function') throw new TypeError('DSH Host context with events is required')
  if (typeof inspectWorkspace !== 'function') throw new TypeError('workspace inspector is required')
  const lastRemote = new Map()
  const configuring = new Map()
  const localizing = new Map()
  // A server workspace has no project remote directory; only a project
  // placeholder can route local file tools to the remote project.
  const allowsLocalInRemoteProject = (info) => remoteProjectLocalModels && Boolean(info?.meta?.remotePath)

  const agentFor = (session) => {
    try { return ctx.get?.('agents')?.get?.(session?.id) } catch { return undefined }
  }
  const currentOf = (agent) => {
    try { return agent?.model?.current?.() } catch { return undefined }
  }
  const sessionOf = (agent) => agent?.session ?? (agent?.id ? { id: agent.id } : undefined)

  function remember(session, selection) {
    const copy = copyRemoteSelection(selection)
    if (copy && session?.id) lastRemote.set(session.id, copy)
    return copy
  }

  function rememberAgent(agent) {
    return remember(sessionOf(agent), currentOf(agent))
  }

  function knownRemote(session) {
    return lastRemote.get(session?.id) || lastRemoteSelection(session)
  }

  function selectRemote(agent, session, selection) {
    const copy = copyRemoteSelection(selection)
    if (!copy || typeof agent?.model?.select !== 'function') return false
    try {
      agent.model.select(copy)
      remember(session, copy)
      scheduleDefaultRestore?.()
      return true
    } catch (error) {
      logger?.warn?.(`remote-codex: failed to restore Remote Codex: ${error?.message || error}`)
      return false
    }
  }

  function revertToRemote(agent, session) {
    if (typeof agent?.model?.select !== 'function') return false
    return selectRemote(agent, session, knownRemote(session))
  }

  function configureRemote(agent) {
    const session = sessionOf(agent)
    if (!session?.id) return undefined
    if (configuring.has(session.id)) return configuring.get(session.id)
    const task = Promise.resolve()
      .then(() => configureRemoteAgent?.(agent))
      .then(() => { rememberAgent(agent) })
      .catch(error => {
        logger?.warn?.(`remote-codex: could not restore Remote Codex for a remote project: ${error?.message || error}`)
      })
      .finally(() => {
        if (configuring.get(session.id) === task) configuring.delete(session.id)
      })
    configuring.set(session.id, task)
    return task
  }

  function configureLocal(agent) {
    const session = sessionOf(agent)
    if (!session?.id) return undefined
    if (localizing.has(session.id)) return localizing.get(session.id)
    const task = Promise.resolve()
      .then(() => selectLocalFallback?.(agent))
      .then(changed => { if (changed) scheduleDefaultRestore?.() })
      .catch(error => {
        logger?.warn?.(`remote-codex: could not restore a local model: ${error?.message || error}`)
      })
      .finally(() => {
        if (localizing.get(session.id) === task) localizing.delete(session.id)
      })
    localizing.set(session.id, task)
    return task
  }

  function enforceRemote(agent, session) {
    if (isRemoteSelection(currentOf(agent))) {
      rememberAgent(agent)
      return true
    }
    if (revertToRemote(agent, session)) return true
    void configureRemote(agent)
    return false
  }

  function enforceLocal(agent) {
    if (currentOf(agent)?.provider !== REMOTE_CODEX_PROVIDER) return
    void configureLocal(agent)
  }

  // A session/event listener runs while the Session's append is still being
  // published, so it must not select a model synchronously. Finish the event
  // first, then apply the route for the next step.
  const afterEvent = (work) => {
    queueMicrotask(() => {
      try { work() } catch (error) {
        logger?.warn?.(`remote-codex: workspace model guard failed: ${error?.message || error}`)
      }
    })
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    const spliced = event.type === 'agent/inbox/spliced'
      && Array.isArray(event.data?.inserted)
      && event.data.inserted.length > 0
    if (event.type !== 'model/selection' && !spliced) return
    const info = inspectWorkspace(session?.header?.cwd) || { kind: 'local' }
    if (event.type === 'model/selection') {
      const selection = event.data || {}
      if (isRemoteSelection(selection)) {
        remember(session, selection)
        scheduleDefaultRestore?.()
        if (info.kind === 'local') {
          const agent = agentFor(session)
          if (agent) afterEvent(() => enforceLocal(agent))
        }
        return
      }
      if (info.kind === 'remote-project' && !allowsLocalInRemoteProject(info)) {
        const agent = agentFor(session)
        if (agent) afterEvent(() => enforceRemote(agent, session))
      }
      return
    }
    if (spliced) {
      const agent = agentFor(session)
      if (!agent) return
      if (info.kind === 'remote-project') {
        if (!allowsLocalInRemoteProject(info)) afterEvent(() => enforceRemote(agent, session))
      }
      else if (info.kind === 'local') afterEvent(() => enforceLocal(agent))
    }
  })

  // Inbox insertion runs after the durable splice has been published and
  // before the driver wakes, so it can switch the route synchronously.
  ctx.on('agent/inbox/inserted', (payload) => {
    const agent = payload?.agent
    const session = agent?.session
    if (!agent || !session) return
    const info = inspectWorkspace(session?.header?.cwd) || { kind: 'local' }
    try {
      if (info.kind === 'remote-project') {
        if (!allowsLocalInRemoteProject(info)) enforceRemote(agent, session)
      }
      else if (info.kind === 'local') enforceLocal(agent)
    } catch (error) {
      logger?.warn?.(`remote-codex: workspace model guard failed: ${error?.message || error}`)
    }
  })

  // A wrong selection that still reaches a model step must never run its local
  // tools. Revert the route for the next attempt and surface a clear error.
  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload?.agent
    const session = agent?.session
    if (!session || payload?.signal?.aborted) return next()
    const info = inspectWorkspace(session?.header?.cwd) || { kind: 'local' }
    if (info.kind === 'remote-project' && !isRemoteSelection(payload?.modelSelection)) {
      if (!allowsLocalInRemoteProject(info)) {
        if (!revertToRemote(agent, session)) void configureRemote(agent)
        throw new Error(remoteWorkspaceModelError(info.meta))
      }
      return next()
    }
    if (info.kind === 'local' && isRemoteSelection(payload?.modelSelection)) {
      enforceLocal(agent)
      throw new Error(localWorkspaceModelError())
    }
    return next()
  })

  ctx.on('agent/disposed', (payload) => {
    const session = payload?.agent?.session
    const id = session?.id ?? payload?.agent?.id
    if (!id) return
    lastRemote.delete(id)
    configuring.delete(id)
    localizing.delete(id)
  })

  return {
    rememberAgent,
    rememberSelection: remember,
    // exposed for tests and diagnostics
    lastRemoteSelection: session => knownRemote(session),
  }
}
