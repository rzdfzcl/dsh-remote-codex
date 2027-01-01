import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import {
  isRemoteSelection,
  lastRemoteSelection,
  latestModelSelection,
  localWorkspaceModelError,
  registerWorkspaceModelGuard,
  remoteWorkspaceModelError,
} from '../../src/codex/workspace-model-guard.js'

const REMOTE = { provider: 'remote-codex', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }
const LOCAL = { provider: 'minimax-cn', model: 'DeepSeek-Flash' }
const REMOTE_META = { remotePath: 'C:\\WorkSpace\\project', projectName: 'project' }

function fixture({
  kind = 'remote-project',
  cwd = 'C:\\WorkSpace\\project',
  initial = REMOTE,
  prior = REMOTE,
  remoteProjectLocalModels = false,
  meta = REMOTE_META,
} = {}) {
  const listeners = new Map()
  const selections = []
  const configured = []
  const localFallbacks = []
  const warnings = []
  let restores = 0
  let inEvent = false
  let current = initial
  const events = prior ? [{ type: 'model/selection', data: prior }] : []
  const session = {
    id: 'session-1',
    header: { cwd },
    snapshotEvents: () => events,
    requestHeader: () => ({ config: selections.at(-1) || prior }),
  }
  const agent = {
    id: 'session-1',
    session,
    model: {
      current: () => current,
      select(selection) {
        if (inEvent) throw new Error('session append cannot reenter')
        selections.push(selection)
        events.push({ type: 'model/selection', data: selection })
        current = selection
      },
    },
  }
  const agents = new Map([[session.id, agent]])
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: id => agents.get(id), list: () => [...agents.values()] }
      return undefined
    },
    on(name, listener) {
      const list = listeners.get(name) || []
      list.push(listener)
      listeners.set(name, list)
      return () => {}
    },
    logger: { warn: message => warnings.push(String(message)) },
  }
  const info = kind === 'remote-project'
    ? { kind, meta }
    : { kind }
  const guard = registerWorkspaceModelGuard(ctx, {
    inspectWorkspace: () => info,
    configureRemoteAgent: async (target) => {
      configured.push(target)
      target.model.select(REMOTE)
    },
    selectLocalFallback: async (target) => {
      localFallbacks.push(target)
      if (target.model.current()?.provider === REMOTE.provider) {
        target.model.select(LOCAL)
        return true
      }
      return false
    },
    scheduleDefaultRestore: () => { restores++ },
    remoteProjectLocalModels,
  })
  return {
    ctx, guard, agent, session, listeners, selections, configured, localFallbacks,
    warnings,
    stats: () => ({ restores, configured: configured.length, localFallbacks: localFallbacks.length }),
    emitSession(event) {
      if (event.type === 'model/selection') {
        current = event.data
        events.push(event)
      }
      inEvent = true
      try {
        for (const listener of listeners.get('session/event') || []) listener(session, event)
      } finally {
        inEvent = false
      }
    },
    emitInbox(message = { role: 'user', source: { kind: 'user' } }) {
      for (const listener of listeners.get('agent/inbox/inserted') || []) listener({ agent, message })
    },
    preStep(modelSelection) {
      return (listeners.get('agent/pre-step') || [])[0](
        { agent, modelSelection, signal: { aborted: false } },
        async () => ({ kind: 'enter', messages: [] }),
      )
    },
  }
}

test('a remote project keeps a local model when its tool bridge is available', async () => {
  const f = fixture({ remoteProjectLocalModels: true, initial: LOCAL, prior: REMOTE })
  f.emitSession({ type: 'model/selection', data: LOCAL })
  await tick()
  assert.equal(f.selections.length, 0)
  assert.equal(f.stats().configured, 0)
  assert.equal(f.stats().restores, 0)
  assert.deepEqual(await f.preStep(LOCAL), { kind: 'enter', messages: [] })
  f.emitInbox()
  assert.equal(f.selections.length, 0)
})

test('a remote project step keeps a local route when its tool bridge is available', async () => {
  const f = fixture({ remoteProjectLocalModels: true, initial: LOCAL, prior: null })
  assert.deepEqual(await f.preStep(LOCAL), { kind: 'enter', messages: [] })
  assert.equal(f.selections.length, 0)
  assert.equal(f.stats().configured, 0)
})

test('a server workspace without a project remote directory still uses Remote Codex', async () => {
  const f = fixture({
    remoteProjectLocalModels: true,
    initial: LOCAL,
    prior: REMOTE,
    meta: { serverId: 's1' },
  })
  f.emitSession({ type: 'model/selection', data: LOCAL })
  await tick()
  assert.deepEqual(f.selections, [REMOTE])
  await assert.rejects(() => f.preStep(LOCAL), /cannot run a local model/)
})

test('a local model selection in a remote project is reverted without the tool bridge', async () => {
  const f = fixture()
  f.emitSession({ type: 'model/selection', data: LOCAL })
  assert.equal(f.selections.length, 0, 'must not append while the Session event is being published')
  await tick()
  assert.deepEqual(f.selections, [REMOTE])
  assert.equal(f.stats().configured, 0)
  assert.equal(f.stats().restores, 1)
})

test('a remote project without a remembered Remote Codex choice resolves the catalog without the tool bridge', async () => {
  const f = fixture({ initial: LOCAL, prior: null })
  f.emitSession({ type: 'model/selection', data: LOCAL })
  await tick()
  assert.equal(f.stats().configured, 1)
  assert.deepEqual(f.selections, [REMOTE])
})

test('a prompt entering a remote project switches without the tool bridge only', () => {
  const fallback = fixture({ initial: LOCAL })
  fallback.emitInbox()
  assert.deepEqual(fallback.selections, [REMOTE])
  assert.equal(fallback.stats().configured, 0)

  const bridged = fixture({ remoteProjectLocalModels: true, initial: LOCAL })
  bridged.emitInbox()
  assert.equal(bridged.selections.length, 0)
})

test('a remote project step with a local route is refused without the tool bridge', async () => {
  const f = fixture({ initial: LOCAL })
  await assert.rejects(() => f.preStep(LOCAL), /Remote project workspace "project" at C:\\WorkSpace\\project cannot run a local model/)
  assert.deepEqual(f.selections, [REMOTE])
})

test('a remote project step with Remote Codex continues normally', async () => {
  const f = fixture({ remoteProjectLocalModels: true })
  const decision = await f.preStep(REMOTE)
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(f.selections.length, 0)
})

test('local workspaces reject Remote Codex and keep local models', async () => {
  const remoteSelection = fixture({ kind: 'local', initial: REMOTE })
  remoteSelection.emitSession({ type: 'model/selection', data: REMOTE })
  await tick()
  assert.equal(remoteSelection.stats().localFallbacks, 1)
  assert.deepEqual(remoteSelection.selections, [LOCAL])

  const remoteStep = fixture({ kind: 'local', initial: REMOTE })
  await assert.rejects(() => remoteStep.preStep(REMOTE), /This local workspace cannot run Remote Codex/)
  await tick()
  assert.equal(remoteStep.stats().localFallbacks, 1)

  const localSelection = fixture({ kind: 'local', initial: LOCAL, prior: null })
  localSelection.emitSession({ type: 'model/selection', data: LOCAL })
  await tick()
  assert.equal(localSelection.selections.length, 0)
  assert.equal(localSelection.stats().configured, 0)
  assert.deepEqual(await localSelection.preStep(LOCAL), { kind: 'enter', messages: [] })
})

test('mapped local folders accept either model in selections and steps', async () => {
  const f = fixture({ kind: 'mapped-local', initial: LOCAL })
  f.emitSession({ type: 'model/selection', data: LOCAL })
  await tick()
  assert.equal(f.selections.length, 0)
  assert.equal(f.stats().localFallbacks, 0)
  assert.deepEqual(await f.preStep(LOCAL), { kind: 'enter', messages: [] })

  f.emitSession({ type: 'model/selection', data: REMOTE })
  await tick()
  assert.equal(f.stats().localFallbacks, 0)
  assert.deepEqual(await f.preStep(REMOTE), { kind: 'enter', messages: [] })
})

test('lastRemoteSelection recovers a Remote Codex choice from the Session log and request header', () => {
  const session = {
    snapshotEvents: () => [
      { type: 'model/selection', data: REMOTE },
      { type: 'model/selection', data: LOCAL },
    ],
  }
  assert.deepEqual(lastRemoteSelection(session), REMOTE)
  assert.deepEqual(lastRemoteSelection({ requestHeader: () => ({ config: REMOTE }) }), REMOTE)
  assert.equal(lastRemoteSelection({ requestHeader: () => ({ config: LOCAL }) }), undefined)
})

test('latestModelSelection returns the newest selection of any provider', () => {
  assert.deepEqual(latestModelSelection({
    snapshotEvents: () => [
      { type: 'model/selection', data: REMOTE },
      { type: 'model/selection', data: LOCAL },
    ],
  }), LOCAL)
  assert.deepEqual(latestModelSelection({ requestHeader: () => ({ config: LOCAL }) }), LOCAL)
  assert.equal(latestModelSelection({ snapshotEvents: () => [], requestHeader: () => ({ config: {} }) }), undefined)
  assert.equal(latestModelSelection(undefined), undefined)
})

test('model guard helpers expose the workspace and route in their diagnostics', () => {
  assert.equal(isRemoteSelection(REMOTE), true)
  assert.equal(isRemoteSelection(LOCAL), false)
  assert.match(remoteWorkspaceModelError(REMOTE_META), /C:\\WorkSpace\\project/)
  assert.match(localWorkspaceModelError(), /Remote Codex/)
})
