// @local/dsh-remote-codex/codex-sessions
// Synchronize interactive remote Codex threads into DSH Sessions. New DSH
// Sessions are seeded from a remote thread and mapped to it, so later DSH
// turns continue that same thread. Remote-only turns added later are appended
// to the mapped DSH Session. DSH's own echoed turns are recognized and skipped.

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { assertProjectDirectory } from '../projects/project-path.js'
import { resolveSessionCwd, resolveRemoteTarget } from '../remote/remote-context.js'
import { taskStatus } from '../tasks/task-workspaces.js'
import { homedir } from 'node:os'
import { dirname, join, win32, posix } from 'node:path'
import {
  approvalBridgeStatus,
  decideApprovalRequest,
  ensureApprovalBridge,
  releaseGoalBridge,
  touchApprovalBridge,
  listApprovalRequests,
} from './codex-approvals.js'
import { turnRequest } from './codex-turns.js'
import { sharedThreadStore } from './codex-threads.js'
import {
  controlCodexThreadGoal,
  openThreadConnection,
  operateLiveTurn,
  isInteractiveCodexThread,
  listCodexThreads,
  normalizeThreadCwd,
  normalizeThreadDetail,
  readCodexThreads,
} from '../remote/remote-projects.js'
import {
  findServer,
  normalizeComparePath,
  readCodexWorkspaceMeta,
  serverTargetFor,
  serverWorkspaceDir,
} from '../server/server-config.js'

const REMOTE_CODEX_PROVIDER = 'remote-codex'
const TERMINAL_TURN_STATUSES = new Set(['completed', 'failed', 'interrupted'])
const PROMPT_SOURCE_KINDS = new Set([
  'user',
  'schedule',
  'goal',
  'skill-invocation',
  'agent-message',
  'team-message',
])
const MAX_KNOWN_TURN_IDS = 5000
const TITLE_MAX_BYTES = 160
const GOAL_CHANGE_VERSION = 1
const DEFAULT_GOAL_MAX_ROUNDS = 256
const CONTINUATION_SECTION = 'codex-session-sync'
const CONTINUATION_TEXT = '<system-reminder>\n远程 Codex 应用继续了此会话，但没有产生新的用户消息；以下助手内容来自这次续写。\n</system-reminder>'
let syncChain = Promise.resolve()

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function syncStateFile() {
  return join(dshHome(), 'remote-codex', 'session-sync.json')
}

function readSyncState() {
  try {
    const parsed = JSON.parse(readFileSync(syncStateFile(), 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object'
      && !Array.isArray(parsed.sessions)) {
      return { version: 1, sessions: parsed.sessions }
    }
  } catch {
    // No state yet, or unreadable state. Turn-id reconciliation still works.
  }
  return { version: 1, sessions: {} }
}

function writeSyncState(state) {
  const file = syncStateFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode:0o600, flush:true })
  renameSync(temp,file)
}

function normalizeComparable(value) {
  return String(value || '').replace(/\r\n/g, '\n').trim()
}

function truncateUtf8(input, maxBytes) {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let used = 0
  let output = ''
  for (const character of input) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output
}

function cleanTitle(value) {
  return truncateUtf8(
    String(value || '')
      .replace(/[\u001B\u009B][[\]()#;?]*(?:[0-9A-PRZcf-ny=;]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?)/gu, '')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim(),
    TITLE_MAX_BYTES,
  ).trim()
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function isPromptMessage(message) {
  if (!message || message.role !== 'user') return false
  const kind = message.source && message.source.kind
  return kind === undefined || PROMPT_SOURCE_KINDS.has(kind)
}

function itemText(item) {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text
  if (!Array.isArray(item.content)) return ''
  const parts = []
  for (const block of item.content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[图片]')
    else if (typeof block.type === 'string') parts.push(`[${block.type}]`)
  }
  return parts.join('\n')
}

function turnErrorCode(error) {
  const raw = error && typeof error.codexErrorInfo === 'string' ? error.codexErrorInfo.trim() : ''
  return raw ? raw.replace(/[^A-Za-z0-9_]+/g, '_').toUpperCase() : 'CODEX_SYNC_FAILED'
}

function roundReason(round, lastOfTurn) {
  if (lastOfTurn && round.status === 'failed') {
    return {
      kind: 'error',
      error: {
        code: turnErrorCode(round.error),
        message: round.error && round.error.message
          ? round.error.message
          : 'Remote Codex turn failed.',
      },
    }
  }
  if (lastOfTurn && round.status === 'interrupted') return { kind: 'interrupted' }
  if (!round.assistantText) {
    return {
      kind: 'error',
      error: {
        code: 'CODEX_SYNC_NO_REPLY',
        message: 'The remote Codex turn has no assistant message to import.',
      },
    }
  }
  return { kind: 'completed' }
}

/**
 * Turn one remote turn into the message rounds visible in the Codex app. A
 * turn can contain several assistant messages and, sometimes, several user
 * messages; splitting at user boundaries preserves their order. A round with
 * only assistant text gets a runtime-context placeholder, which DSH does not
 * forward to Codex as a user prompt.
 */
function turnToRounds(turn) {
  if (!isCompletedRemoteTurn(turn)) return []
  const rounds = []
  let current
  const finish = () => {
    if (!current || (!current.userText && !current.assistantText)) return
    rounds.push(current)
    current = undefined
  }
  for (const item of Array.isArray(turn.items) ? turn.items : []) {
    if (!item || (item.type !== 'userMessage' && item.type !== 'agentMessage')) continue
    const text = itemText(item).trim()
    if (!text) continue
    if (item.type === 'userMessage') {
      if (current && current.assistantText) finish()
      if (!current) current = { userText: '', assistantText: '' }
      current.userText = current.userText ? `${current.userText}\n\n${text}` : text
    } else {
      if (!current) current = { userText: '', assistantText: '' }
      current.assistantText = current.assistantText ? `${current.assistantText}\n\n${text}` : text
    }
  }
  finish()
  if (rounds.length === 0) return []

  const turnStart = Number(turn.startedAt) > 0 ? Number(turn.startedAt) * 1000 : 0
  const turnEnd = Number(turn.completedAt) > 0 ? Number(turn.completedAt) * 1000 : turnStart
  return rounds.map((round, index) => {
    const last = index === rounds.length - 1
    const result = {
      remoteTurnId: turn.id,
      userText: round.userText,
      assistantText: round.assistantText,
      synthetic: !round.userText,
      status: turn.status,
      error: turn.error,
      startTime: turnStart,
      endTime: turnEnd,
    }
    result.reason = roundReason(result, last)
    return result
  })
}

/**
 * A separate app-server reader can describe an in-progress turn as
 * "interrupted" because its rollout has no completion yet. Only treat an
 * interrupted turn as finished once it has a completion timestamp; otherwise a
 * sync during an active goal round would mark that turn as known and skip its
 * eventual messages.
 */
function isCompletedRemoteTurn(turn) {
  if (!turn || !TERMINAL_TURN_STATUSES.has(turn.status)) return false
  if (turn.status === 'interrupted' && !(Number(turn.completedAt) > 0)) return false
  return true
}

function collectTurnRounds(turn) {
  return turnToRounds(turn)
}

function promptMatchesDsh(text, dshPromptTexts) {
  const target = normalizeComparable(text)
  if (!target) return false
  const prompts = dshPromptTexts.map(normalizeComparable).filter(Boolean)
  if (prompts.length === 0) return false
  for (let end = 0; end < prompts.length; end++) {
    let joined = prompts[end]
    if (joined === target) return true
    for (let start = end - 1; start >= 0; start--) {
      joined = `${prompts[start]}\n\n${joined}`
      if (joined.length > target.length) break
      if (joined === target) return true
    }
  }
  return false
}

function assistantMatchesDsh(text, dsh) {
  const normalized = normalizeComparable(text)
  if (!normalized) return false
  if (dsh.assistantTexts.has(normalized)) return true
  return dsh.turnAssistantTexts.has(normalized)
}

/**
 * A remote turn is an echo of DSH's own bridge call when its prompt is built
 * from DSH prompt messages and its assistant text is already in DSH. Failed
 * remote calls have no assistant text; a matching prompt plus failure is the
 * same DSH call. Anything else is content created outside DSH and is imported.
 */
function isDshEcho(rounds, turn, dsh) {
  const userText = rounds.map((round) => round.userText).filter(Boolean).join('\n\n')
  if (!userText || !promptMatchesDsh(userText, dsh.promptTexts)) return false
  const assistantText = rounds.map((round) => round.assistantText).filter(Boolean).join('\n\n')
  if (assistantText) return assistantMatchesDsh(assistantText, dsh)
  return turn.status === 'failed' || turn.status === 'interrupted'
}

function summarizeEventMessages(events) {
  const assistantIds = new Set()
  const promptTexts = []
  const assistantTexts = new Set()
  const assistantByTurn = new Map()
  let maxTurn = 0
  let openTurnSeq = null
  let goal

  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue
    const data = event.data || {}
    if (event.type === 'goal/change') {
      if (data.operation === 'clear') goal = undefined
      else if (data.goal) {
        goal = {
          ...data.goal,
          roundsStarted: Number(data.roundsStarted) || 0,
          createdAt: Number(data.createdAt) || 0,
          updatedAt: Number(data.updatedAt) || 0,
        }
      }
      continue
    }
    if (event.type === 'user/message' && data.source && data.source.kind === 'goal' && goal) {
      const source = data.source
      if (goal.phase === 'active' && source.goalId === goal.id
        && source.revision === goal.revision && source.round === goal.roundsStarted + 1) {
        goal = { ...goal, roundsStarted: source.round }
      }
    }
    if (event.type === 'turn/start') {
      maxTurn = Math.max(maxTurn, Number(data.turn) || 0)
      openTurnSeq = event.seq
      continue
    }
    if (event.type === 'turn/end') {
      maxTurn = Math.max(maxTurn, Number(data.turn) || 0)
      openTurnSeq = null
      continue
    }
    if (event.type === 'user/message' && isPromptMessage(data)) {
      const text = normalizeComparable(messageText(data))
      if (text) promptTexts.push(text)
      continue
    }
    if (event.type === 'assistant/message') {
      if (data.message?.id) assistantIds.add(data.message.id)
      const text = normalizeComparable(messageText(data.message))
      if (!text) continue
      assistantTexts.add(text)
      const turn = Number(data.turn) || 0
      if (!assistantByTurn.has(turn)) assistantByTurn.set(turn, [])
      assistantByTurn.get(turn).push(text)
    }
  }

  const turnAssistantTexts = new Set()
  for (const texts of assistantByTurn.values()) {
    if (texts.length > 1) turnAssistantTexts.add(texts.join('\n\n'))
  }
  return {
    assistantIds,
    promptTexts,
    assistantTexts,
    turnAssistantTexts,
    maxTurn,
    openTurn: openTurnSeq !== null,
    goal,
  }
}

async function readDshSession(ctx, sessionId) {
  const agents = ctx.get?.('agents')
  const live = agents?.get?.(sessionId)
  if (live?.session) {
    const events = await live.session.readEvents()
    const summary = summarizeEventMessages(events)
    try {
      const boundary = agents.turnBoundaryOf?.(live.session)
      if (boundary) summary.openTurn = boundary.openTurnStartSeq !== null
    } catch {
      // Keep the open turn inferred from the event log.
    }
    return { ...summary, live: true }
  }

  const persistence = ctx.get?.('sessionPersistence')
  if (persistence && typeof persistence.open === 'function') {
    const handle = await persistence.open(sessionId, 'read')
    try {
      const result = await handle.read()
      return { ...summarizeEventMessages(result.events), live: false }
    } finally {
      await handle.close().catch(() => {})
    }
  }

  const sessionData = ctx.get?.('sessionData')
  if (sessionData && typeof sessionData.open === 'function') {
    const data = await sessionData.open(sessionId, { mode: 'read' })
    const events = typeof data.readEvents === 'function'
      ? await data.readEvents()
      : (typeof data.snapshotEvents === 'function' ? data.snapshotEvents() : [])
    return { ...summarizeEventMessages(events), live: false }
  }
  throw new Error('DSH session storage is unavailable.')
}

function buildTurnSpecs(round, turn, options = {}) {
  const model = options.model || 'codex'
  const startTime = round.startTime || 0
  const endTime = round.endTime || startTime
  const specs = [
    { type: 'turn/start', data: { turn }, time: startTime },
    { type: 'step/start', data: { turn, step: 1 }, time: startTime },
  ]
  if (options.systemHead) {
    specs.push({
      type: 'system/message',
      data: {
        turn,
        step: 1,
        message: {
          id: randomUUID(),
          role: 'system',
          content: [],
          source: { kind: 'system-prompt' },
        },
      },
      surfaceOp: 'append',
      time: startTime,
    })
  }
  if (round.userText) {
    const source = round.synthetic
      ? {
          kind: 'runtime-context',
          form: 'snapshot',
          sections: [{ name: CONTINUATION_SECTION, text: CONTINUATION_TEXT }],
        }
      : { kind: 'user' }
    specs.push({
      type: 'user/message',
      data: {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: round.synthetic ? CONTINUATION_TEXT : round.userText }],
        source,
      },
      surfaceOp: 'append',
      sourceKind: source.kind,
      time: startTime,
    })
  }
  if (round.assistantText) {
    specs.push({
      type: 'assistant/message',
      data: {
        turn,
        step: 1,
        message: {
          id: round.messageId || randomUUID(),
          role: 'assistant',
          content: [{ type: 'text', text: round.assistantText }],
          source: { kind: 'model', provider: REMOTE_CODEX_PROVIDER, model },
        },
        stream: [],
      },
      surfaceOp: 'append',
      time: endTime,
    })
  }
  specs.push({ type: 'step/end', data: { turn, step: 1 }, time: endTime })
  specs.push({ type: 'turn/end', data: { turn, reason: round.reason }, time: endTime })
  return specs
}

function titleFor(thread, rounds) {
  const remoteName = cleanTitle(thread.name)
  if (remoteName) return { text: remoteName, source: 'user' }
  const firstPrompt = rounds.find((round) => !round.synthetic && round.userText)
  if (firstPrompt) {
    return { text: cleanTitle(firstPrompt.userText) || 'Codex 会话', source: 'fallback' }
  }
  const firstAssistant = rounds.find((round) => round.assistantText)
  if (firstAssistant) {
    return { text: cleanTitle(firstAssistant.assistantText) || 'Codex 会话', source: 'fallback' }
  }
  return { text: 'Codex 会话', source: 'fallback' }
}

function makeSeedEvents(rounds, title, createdAt, model) {
  const events = []
  let seq = 0
  let time = createdAt
  let firstPromptSeq = null
  const push = (spec) => {
    const at = Math.max(time, Number(spec.time) || time)
    time = at
    const event = {
      type: spec.type,
      seq,
      time: at,
      data: spec.data,
      ...(spec.surfaceOp ? { surfaceOp: spec.surfaceOp } : {}),
    }
    seq += 1
    events.push(event)
    if (spec.type === 'user/message' && spec.sourceKind === 'user' && firstPromptSeq === null) {
      firstPromptSeq = event.seq
    }
  }

  rounds.forEach((round, index) => {
    for (const spec of buildTurnSpecs(round, index + 1, { systemHead: index === 0, model })) {
      push(spec)
    }
    if (index === 0) {
      push({
        type: 'session/title',
        data: {
          title: title.text,
          messageSeqs: title.source === 'fallback' && firstPromptSeq !== null ? [firstPromptSeq] : [],
          source: title.source === 'user' ? { kind: 'user' } : { kind: 'fallback' },
        },
        time: time,
      })
    }
  })
  return events
}

function appendRoundsToSession(session, rounds, startTurn, model) {
  let turn = startTurn
  for (const round of rounds) {
    for (const spec of buildTurnSpecs(round, turn, { systemHead: turn === 1, model })) {
      if (spec.surfaceOp) session.append(spec.type, spec.data, { surfaceOp: spec.surfaceOp })
      else session.append(spec.type, spec.data)
    }
    turn += 1
  }
  return turn - 1
}

/**
 * The live driver keeps its next turn number in memory. Imported turns are
 * appended to the log directly, so an idle driver must also advance that
 * baseline; otherwise its next user turn reuses a number already in the log
 * and the strict session format rejects the stored history.
 * @param {object} agent - live DSH agent
 * @returns {object|undefined} idle phase that can be advanced safely
 */
function liveIdleAgentPhase(agent) {
  const phase = agent && typeof agent === 'object' ? agent.phase : undefined
  if (!phase || typeof phase !== 'object') return undefined
  if (phase.kind !== 'idle' || !Number.isFinite(phase.lastTurn)) return undefined
  return phase
}

/**
 * Move a live idle driver past the turns just imported into its session log.
 * @param {object} agent - live DSH agent
 * @param {number} lastTurn - last imported turn number
 * @returns {boolean} whether the driver baseline was advanced
 */
function advanceLiveAgentTurn(agent, lastTurn) {
  const phase = liveIdleAgentPhase(agent)
  if (!phase) return false
  if (phase.lastTurn < lastTurn) phase.lastTurn = lastTurn
  return true
}

/** Whether a write open lost a race with an existing writable session owner. */
function sessionWriteOwned(error) {
  return Boolean(error && typeof error === 'object'
    && (error.name === 'SessionAlreadyOwnedError'
      || /already owned by an active write handle/i.test(String(error.message || ''))))
}

/** Turn event specs into the complete rows the persistence seam appends. */
function eventRowsForSpecs(specs, startSeq, startTime) {
  const events = []
  let seq = startSeq
  let time = startTime
  for (const spec of specs) {
    const at = Math.max(time, Number(spec.time) || time)
    time = at
    const event = { type: spec.type, seq, time: at, data: spec.data }
    if (spec.surfaceOp) event.surfaceOp = spec.surfaceOp
    seq += 1
    events.push(event)
  }
  return events
}

function projectMarkers(server) {
  const markers = []
  const dir = serverWorkspaceDir(server)
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return markers
  }
  for (const entry of entries) {
    if (!entry || !entry.isDirectory()) continue
    const localDir = join(dir, entry.name)
    const meta = readCodexWorkspaceMeta(localDir)
    if (!meta || meta.removed || meta.serverId !== server.id || !meta.remotePath) continue
    markers.push({
      remoteCwd: meta.remotePath,
      remoteCwdNorm: normalizeThreadCwd(meta.remotePath),
      localDir,
      projectName: meta.projectName || '',
      codexProjectId: meta.codexProjectId || '',
    })
  }
  return markers
}

async function findWorkspaceForDirectory(ctx, directory) {
  const registry = ctx.get?.('workspaceRegistry')
  if (!registry) return undefined
  let direct
  try {
    direct = await registry.resolveByPath?.(directory)
  } catch {
    direct = undefined
  }
  if (direct) return direct
  const norm = normalizeComparePath(directory)
  let list = []
  try {
    list = typeof registry.list === 'function' ? registry.list() : []
  } catch {
    return undefined
  }
  for (const workspace of list) {
    if (!workspace || !workspace.id) continue
    try {
      const environment = registry.environments?.get?.(workspace.defaultEnvironmentId)
      const resources = Array.isArray(environment?.resources) ? environment.resources : []
      if (resources.some((resource) => resource && resource.kind === 'dir'
        && normalizeComparePath(resource.path) === norm)) {
        return workspace
      }
    } catch {
      // Keep looking at the remaining workspaces.
    }
  }
  return undefined
}

async function sessionSnapshot(ctx, sessionId) {
  try {
    const live = ctx.get?.('agents')?.get?.(sessionId)
    if (live?.session?.header) return { header: live.session.header }
  } catch {
    // Fall back to persistence.
  }
  try {
    const persistence = ctx.get?.('sessionPersistence')
    if (persistence && typeof persistence.stat === 'function') {
      const snapshot = await persistence.stat(sessionId)
      if (snapshot?.header) return snapshot
    }
  } catch {
    // The session may have been deleted.
  }
  return undefined
}

function trimKnownIds(ids) {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))]
  return unique.length > MAX_KNOWN_TURN_IDS ? unique.slice(unique.length - MAX_KNOWN_TURN_IDS) : unique
}

function recordKnownTurns(entry, ids) {
  entry.knownRemoteTurnIds = trimKnownIds(ids)
  if (entry.pendingTurnId && entry.knownRemoteTurnIds.includes(entry.pendingTurnId)) delete entry.pendingTurnId
}

function stateForSession(sessions, sessionId, threadId) {
  const existing = sessions[sessionId]
  if (existing && existing.threadId === threadId) {
    if (!Array.isArray(existing.knownRemoteTurnIds)) existing.knownRemoteTurnIds = []
    return existing
  }
  return { threadId, knownRemoteTurnIds: [] }
}

function chooseCreatedAt(thread, rounds) {
  const fromThread = Number(thread.createdAt) > 0 ? Number(thread.createdAt) * 1000 : 0
  if (fromThread > 0) return fromThread
  const fromTurn = rounds.find((round) => round.startTime > 0)
  return fromTurn ? fromTurn.startTime : Date.now()
}

function lastRemoteError(thread) {
  const turns = Array.isArray(thread && thread.turns) ? thread.turns : []
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const message = turns[index] && turns[index].error && turns[index].error.message
    if (typeof message === 'string' && message.trim()) return message.trim()
  }
  return ''
}

function desiredGoalFromRemote(remoteGoal, thread) {
  const status = typeof remoteGoal.status === 'string' ? remoteGoal.status : ''
  const error = lastRemoteError(thread)
  let phase = 'paused'
  let blockedReason
  switch (status) {
    case 'active':
      phase = 'active'
      break
    case 'paused':
      phase = 'paused'
      break
    case 'complete':
      phase = 'complete'
      break
    case 'blocked':
      phase = 'blocked'
      blockedReason = {
        code: 'codex-blocked',
        message: error || 'Remote Codex reported the goal as blocked.',
      }
      break
    case 'usageLimited':
      phase = 'blocked'
      blockedReason = {
        code: 'codex-usage-limit',
        message: error || 'Remote Codex reported its usage limit was reached.',
      }
      break
    case 'budgetLimited':
      phase = 'blocked'
      blockedReason = {
        code: 'codex-budget-limit',
        message: error || 'Remote Codex goal reached its token budget.',
      }
      break
    default:
      phase = 'paused'
      break
  }
  const createdAt = Number(remoteGoal.createdAt) > 0 ? Number(remoteGoal.createdAt) * 1000 : Date.now()
  const updatedAt = Math.max(createdAt, Number(remoteGoal.updatedAt) > 0
    ? Number(remoteGoal.updatedAt) * 1000
    : createdAt)
  return {
    objective: remoteGoal.objective,
    phase,
    ...(blockedReason ? { blockedReason } : {}),
    maxGoalRounds: DEFAULT_GOAL_MAX_ROUNDS,
    createdAt,
    updatedAt,
  }
}

function goalSnapshot(id, revision, objective, phase, maxGoalRounds, blockedReason) {
  return {
    id,
    revision,
    objective,
    phase,
    maxGoalRounds,
    ...(phase === 'blocked' ? { blockedReason } : {}),
  }
}

function goalChangeData(operation, goal, roundsStarted, createdAt, updatedAt) {
  return {
    kind: 'goal/change',
    version: GOAL_CHANGE_VERSION,
    operation,
    goal,
    roundsStarted,
    createdAt,
    updatedAt,
  }
}

function initialGoalPlan(remoteGoal, thread) {
  const desired = desiredGoalFromRemote(remoteGoal, thread)
  const goalId = `goal-${randomUUID()}`
  const specs = []
  const activeGoal = goalSnapshot(goalId, 1, desired.objective, 'active', desired.maxGoalRounds)
  specs.push({
    type: 'goal/change',
    data: goalChangeData(
      'create',
      activeGoal,
      0,
      desired.createdAt,
      desired.phase === 'active' ? desired.updatedAt : desired.createdAt,
    ),
    time: desired.phase === 'active' ? desired.updatedAt : desired.createdAt,
  })
  if (desired.phase !== 'active') {
    const operation = desired.phase === 'paused'
      ? 'pause'
      : (desired.phase === 'blocked' ? 'block' : 'complete')
    const finalGoal = goalSnapshot(
      goalId,
      2,
      desired.objective,
      desired.phase,
      desired.maxGoalRounds,
      desired.blockedReason,
    )
    specs.push({
      type: 'goal/change',
      data: goalChangeData(operation, finalGoal, 0, desired.createdAt, desired.updatedAt),
      time: desired.updatedAt,
    })
  }
  return {
    goalId,
    goalObjective: desired.objective,
    goalPhase: desired.phase,
    specs,
  }
}

function goalOwnedByEntry(currentGoal, entry) {
  return Boolean(currentGoal && entry && entry.goalId
    && currentGoal.id === entry.goalId
    && currentGoal.objective === entry.goalObjective
    && currentGoal.phase === entry.goalPhase)
}

function goalPhaseOperations(from, to) {
  if (from === to) return []
  if (to === 'active') return (from === 'paused' || from === 'blocked') ? ['resume'] : undefined
  if (to === 'paused') {
    if (from === 'active') return ['pause']
    if (from === 'blocked') return ['resume', 'pause']
    return undefined
  }
  if (to === 'blocked') {
    if (from === 'active') return ['block']
    if (from === 'paused') return ['resume', 'block']
    return undefined
  }
  if (to === 'complete') {
    if (from === 'active' || from === 'paused' || from === 'blocked') return ['complete']
    return undefined
  }
  return undefined
}

/**
 * Plan the goal events that make a mapped DSH Session follow the remote goal
 * without clobbering a goal the user created or edited in DSH. The goal id is
 * recorded in the sync state, and ownership is checked against the DSH goal's
 * id, objective and phase before any remote-side change is applied.
 */
function planGoalForExisting(remoteGoal, thread, currentGoal, entryInput) {
  const next = { ...(entryInput || {}) }
  if (next.goalDetached) return { specs: [], entry: next, changed: false }

  if (!remoteGoal) {
    if (!currentGoal) {
      if (next.goalId) next.goalDetached = true
      return { specs: [], entry: next, changed: false }
    }
    if (!goalOwnedByEntry(currentGoal, next)) {
      next.goalDetached = true
      return { specs: [], entry: next, changed: false }
    }
    const clearedAt = Math.max(Number(currentGoal.updatedAt) || 0, Date.now())
    delete next.goalId
    delete next.goalObjective
    delete next.goalPhase
    return {
      specs: [{
        type: 'goal/change',
        data: {
          kind: 'goal/change',
          version: GOAL_CHANGE_VERSION,
          operation: 'clear',
          cleared: { id: currentGoal.id, revision: currentGoal.revision + 1 },
          clearedAt,
        },
        time: clearedAt,
      }],
      entry: next,
      changed: true,
    }
  }

  if (!currentGoal) {
    if (next.goalId) {
      next.goalDetached = true
      return { specs: [], entry: next, changed: false }
    }
    const initial = initialGoalPlan(remoteGoal, thread)
    next.goalId = initial.goalId
    next.goalObjective = initial.goalObjective
    next.goalPhase = initial.goalPhase
    return { specs: initial.specs, entry: next, changed: initial.specs.length > 0 }
  }

  if (!goalOwnedByEntry(currentGoal, next)) {
    next.goalDetached = true
    return { specs: [], entry: next, changed: false }
  }

  const desired = desiredGoalFromRemote(remoteGoal, thread)
  const operations = goalPhaseOperations(currentGoal.phase, desired.phase)
  if (!operations || (operations.includes('resume')
    && currentGoal.roundsStarted >= currentGoal.maxGoalRounds)) {
    next.goalDetached = true
    return { specs: [], entry: next, changed: false }
  }

  const specs = []
  let revision = currentGoal.revision
  let goal = goalSnapshot(
    currentGoal.id,
    revision,
    currentGoal.objective,
    currentGoal.phase,
    currentGoal.maxGoalRounds,
    currentGoal.blockedReason,
  )
  const changedAt = Math.max(Number(currentGoal.updatedAt) || 0, desired.updatedAt)
  if (currentGoal.objective !== desired.objective) {
    revision += 1
    goal = goalSnapshot(
      goal.id,
      revision,
      desired.objective,
      goal.phase,
      goal.maxGoalRounds,
      goal.blockedReason,
    )
    specs.push({
      type: 'goal/change',
      data: goalChangeData(
        'edit',
        goal,
        currentGoal.roundsStarted,
        currentGoal.createdAt,
        changedAt,
      ),
      time: changedAt,
    })
  }

  let phase = goal.phase
  for (const operation of operations) {
    revision += 1
    if (operation === 'resume') phase = 'active'
    else if (operation === 'pause') phase = 'paused'
    else if (operation === 'block') phase = 'blocked'
    else if (operation === 'complete') phase = 'complete'
    goal = goalSnapshot(
      goal.id,
      revision,
      goal.objective,
      phase,
      goal.maxGoalRounds,
      phase === 'blocked' ? desired.blockedReason : undefined,
    )
    specs.push({
      type: 'goal/change',
      data: goalChangeData(
        operation,
        goal,
        currentGoal.roundsStarted,
        currentGoal.createdAt,
        changedAt,
      ),
      time: changedAt,
    })
  }
  next.goalId = goal.id
  next.goalObjective = goal.objective
  next.goalPhase = goal.phase
  return { specs, entry: next, changed: specs.length > 0 }
}

function applyGoalEntry(previous, next) {
  if (next.goalDetached) previous.goalDetached = true
  else delete previous.goalDetached
  if (next.goalId) {
    previous.goalId = next.goalId
    previous.goalObjective = next.goalObjective
    previous.goalPhase = next.goalPhase
  } else {
    delete previous.goalId
    delete previous.goalObjective
    delete previous.goalPhase
  }
}

function remoteGoalForState(remoteGoal) {
  if (!remoteGoal) return undefined
  return {
    objective: remoteGoal.objective,
    status: remoteGoal.status,
    tokenBudget: remoteGoal.tokenBudget,
    tokensUsed: remoteGoal.tokensUsed,
    timeUsedSeconds: remoteGoal.timeUsedSeconds,
    createdAt: remoteGoal.createdAt,
    updatedAt: remoteGoal.updatedAt,
  }
}

function applyRemoteGoal(previous, remoteGoal, goalKnown) {
  if (!goalKnown) return false
  const next = remoteGoalForState(remoteGoal)
  if (!next) {
    if (previous.remoteGoal === undefined) return false
    delete previous.remoteGoal
    return true
  }
  const changed = JSON.stringify(previous.remoteGoal || null) !== JSON.stringify(next)
  previous.remoteGoal = next
  return changed
}

/**
 * Earlier versions created a real DSH Goal for every imported Codex goal. That
 * made DSH a second executor and caused writer conflicts with the Codex app.
 * Remove only a goal this plugin created; a goal the user created or edited in
 * DSH is left alone.
 */
function planLocalGoalCleanup(currentGoal, previous) {
  const next = { ...previous }
  delete next.goalDetached
  const specs = []
  if (!next.goalId) return { specs, entry: next }
  const matches = currentGoal
    && currentGoal.id === next.goalId
    && (typeof next.goalObjective !== 'string' || currentGoal.objective === next.goalObjective)
  if (matches) {
    const clearedAt = Math.max(Number(currentGoal.updatedAt) || 0, Date.now())
    specs.push({
      type: 'goal/change',
      data: {
        kind: 'goal/change',
        version: GOAL_CHANGE_VERSION,
        operation: 'clear',
        cleared: { id: currentGoal.id, revision: currentGoal.revision + 1 },
        clearedAt,
      },
      time: clearedAt,
    })
  }
  delete next.goalId
  delete next.goalObjective
  delete next.goalPhase
  return { specs, entry: next }
}

async function importNewThread(ctx, server, thread, marker, workspace, threads, target) {
  const rounds = []
  const knownTurnIds = []
  for (const turn of Array.isArray(thread.turns) ? thread.turns : []) {
    if (!isCompletedRemoteTurn(turn)) continue
    const turnRounds = collectTurnRounds(turn)
    rounds.push(...turnRounds)
    knownTurnIds.push(turn.id)
  }
  // Seed only the title while the first turn runs. Its messages and ID
  // remain unconsumed until a later sync sees a completed turn.
  let pendingPrompt
  if (!rounds.length) {
    const last = thread.turns?.at(-1)
    if (last && isCompletedRemoteTurn(last)) return undefined
    let connection
    try {
      connection = await openThreadConnection(target, thread.id, { existingOnly: true })
      const status = await operateLiveTurn(connection.request, thread.id, { action: 'status' })
      if (!status.turnId) return undefined
      pendingPrompt = last?.items?.find(item => item.type === 'userMessage')
    } catch {
      return undefined
    } finally {
      await connection?.close()
    }
  }

  const title = titleFor(thread, pendingPrompt ? [{ userText: itemText(pendingPrompt) }] : rounds)
  const createdAt = chooseCreatedAt(thread, rounds)
  const model = thread.model || 'codex'
  const events = makeSeedEvents(rounds, title, createdAt, model)
  if (!events.length) events.push({
    type: 'session/title', seq: 0, time: createdAt,
    data: { title: title.text, source: { kind: title.source }, messageSeqs: [] },
  })
  const sessionId = `session-${randomUUID()}`
  const sessionData = ctx.get?.('sessionData')
  const agents = ctx.get?.('agents')
  if (!sessionData || typeof sessionData.create !== 'function' || !agents || typeof agents.createFromData !== 'function') {
    throw new Error('DSH session creation services are unavailable.')
  }

  const data = await sessionData.create(
    sessionId,
    { cwd: marker.localDir, createdAt },
    { seed: events },
  )
  const handle = await agents.createFromData(data)
  await handle.dispose()
  threads.set(sessionId, thread.id)

  let attachError = ''
  try {
    await workspace.attachSession(sessionId)
  } catch (error) {
    attachError = String(error?.message || error)
  }

  return {
    sessionId,
    knownTurnIds,
    attachError,
    threadId: thread.id,
    serverId: server.id,
    remoteCwd: thread.cwd,
    remoteUpdatedAt: Number(thread.updatedAt) || 0,
  }
}

async function appendToStoredSession(ctx, sessionId, rounds, model, goalSpecs) {
  const persistence = ctx.get?.('sessionPersistence')
  if (!persistence || typeof persistence.open !== 'function') return undefined
  let handle
  try {
    handle = await persistence.open(sessionId, 'write')
  } catch (error) {
    if (sessionWriteOwned(error)) return { appended: false, deferred: true }
    throw error
  }
  try {
    const result = await handle.read()
    const events = Array.isArray(result?.events) ? result.events : []
    const summary = summarizeEventMessages(events)
    if (summary.openTurn) return { appended: false, deferred: true }
    const specs = []
    let turn = summary.maxTurn + 1
    for (const round of rounds) {
      specs.push(...buildTurnSpecs(round, turn, { model }))
      turn += 1
    }
    for (const spec of goalSpecs) specs.push(spec)
    if (specs.length === 0) return { appended: true }
    const last = events[events.length - 1]
    const startSeq = Number.isInteger(last?.seq) ? last.seq + 1 : 0
    const startTime = Number.isFinite(last?.time) ? last.time : Date.now()
    await handle.append(eventRowsForSpecs(specs, startSeq, startTime))
    await handle.flush()
    return { appended: true }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Append imported remote turns without disturbing a live agent's turn
 * numbering. A live session goes through its Session (the persistence writer
 * belongs to the live agent), and an idle driver baseline is advanced by the
 * imported turn count. A cold session is written through the native
 * persistence handle instead, so no temporary live Agent is published for a
 * user prompt to race against.
 */
export async function appendToExistingSession(ctx, sessionId, summary, rounds, model, goalSpecs = []) {
  const agents = ctx.get?.('agents')
  const live = agents?.get?.(sessionId)
  if (live?.session) {
    let boundary
    try { boundary = agents.turnBoundaryOf?.(live.session) } catch {}
    if (boundary && boundary.openTurnStartSeq !== null) return { appended: false, deferred: true }
    if (rounds.length > 0) {
      const phase = liveIdleAgentPhase(live)
      if (!phase) return { appended: false, deferred: true }
      const lastTurn = appendRoundsToSession(
        live.session,
        rounds,
        Math.max(phase.lastTurn, Number(summary.maxTurn) || 0, Number(boundary?.lastTurn) || 0) + 1,
        model,
      )
      advanceLiveAgentTurn(live, lastTurn)
    }
    for (const spec of goalSpecs) live.session.append(spec.type, spec.data)
    if (rounds.some(round => round.messageId)) await ctx.get?.('sessions')?.flush?.(live.session)
    else try { await ctx.get?.('sessions')?.flush?.(live.session) } catch {}
    return { appended: true }
  }

  const stored = await appendToStoredSession(ctx, sessionId, rounds, model, goalSpecs)
  if (stored) return stored

  // Compatibility fallback for hosts without the persistence write API.
  if (!agents || typeof agents.resume !== 'function') {
    throw new Error('DSH agent service is unavailable.')
  }
  const handle = await agents.resume({ resumeSessionId: sessionId })
  try {
    let boundary
    try { boundary = agents.turnBoundaryOf?.(handle.agent.session) } catch {}
    if (boundary && boundary.openTurnStartSeq !== null) return { appended: false, deferred: true }
    if (rounds.length > 0) {
      const phase = liveIdleAgentPhase(handle.agent)
      if (!phase) return { appended: false, deferred: true }
      const lastTurn = appendRoundsToSession(
        handle.agent.session,
        rounds,
        Math.max(phase.lastTurn, Number(summary.maxTurn) || 0, Number(boundary?.lastTurn) || 0) + 1,
        model,
      )
      advanceLiveAgentTurn(handle.agent, lastTurn)
    }
    for (const spec of goalSpecs) handle.agent.session.append(spec.type, spec.data)
    if (rounds.some(round => round.messageId)) await ctx.get?.('sessions')?.flush?.(handle.agent.session)
    else try { await ctx.get?.('sessions')?.flush?.(handle.agent.session) } catch {}
    return { appended: true }
  } finally {
    await handle.dispose().catch(() => {})
  }
}

function remoteTurnId(turn) {
  return turn && typeof turn.id === 'string' ? turn.id : ''
}

function managedMessageId(threadId, turnId, index) {
  // Stable UUID for recovery after a crash between the session flush and cursor write.
  const hex = createHash('sha256').update(JSON.stringify([threadId,turnId,index])).digest('hex')
  return [hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-')
}

async function syncMappedSession(ctx, server, mapped, detail, state, threads, remoteGoal, goalKnown) {
  const sessionId = mapped.sessionId
  const threadId = mapped.threadId
  const previous = stateForSession(state.sessions, sessionId, threadId)
  const known = new Set(previous.knownRemoteTurnIds)
  const receipts = taskStatus(sessionId)?.receipts || []
  const managed = new Set(receipts.filter(row => row.thread === threadId).map(row => row.turn))
  let summary
  try {
    summary = await readDshSession(ctx, sessionId)
  } catch (error) {
    return { kind: 'failed', error: `session ${sessionId}: ${String(error?.message || error)}` }
  }

  const importRounds = []
  const importTurnIds = []
  const newlyKnown = []
  for (const turn of Array.isArray(detail.turns) ? detail.turns : []) {
    const turnId = remoteTurnId(turn)
    if (!turnId || known.has(turnId)) continue
    if (!isCompletedRemoteTurn(turn)) continue
    const rounds = collectTurnRounds(turn)
    if (managed.has(turnId)) {
      if (turn.status === 'completed' && !rounds.some(round => round.assistantText)) continue
      let existing = false
      for (const [index,round] of rounds.entries()) {
        const messageId = managedMessageId(threadId,turnId,index)
        if (!round.assistantText) continue
        if (summary.assistantIds.has(messageId)) {
          existing = true
          continue
        }
        // The composer already recorded the user's prompt and submission receipt.
        importRounds.push({ ...round, userText:'', synthetic:true, messageId })
      }
      if (existing && summary.live) {
        const session = ctx.get?.('agents')?.get?.(sessionId)?.session
        if (!session) return { kind:'deferred' }
        await ctx.get?.('sessions')?.flush?.(session)
      }
      importTurnIds.push(turnId)
      continue
    }
    if (rounds.length === 0) {
      newlyKnown.push(turnId)
      continue
    }
    if ((turnId !== previous.pendingTurnId || turn.status !== 'completed') && isDshEcho(rounds, turn, summary)) {
      newlyKnown.push(turnId)
      continue
    }
    importRounds.push(...rounds)
    importTurnIds.push(turnId)
  }

  if (!importRounds.length) newlyKnown.push(...importTurnIds)
  const cleanup = planLocalGoalCleanup(summary.goal, previous)
  const remoteGoalChanged = applyRemoteGoal(previous, remoteGoal, goalKnown)
  if (importRounds.length === 0 && cleanup.specs.length === 0) {
    recordKnownTurns(previous, [...known, ...newlyKnown])
    previous.remoteUpdatedAt = Number(detail.updatedAt) || previous.remoteUpdatedAt || 0
    previous.serverId = server.id
    previous.remoteCwd = detail.cwd || previous.remoteCwd || ''
    previous.syncedAt = Date.now()
    delete previous.goalId
    delete previous.goalObjective
    delete previous.goalPhase
    delete previous.goalDetached
    state.sessions[sessionId] = previous
    return { kind: remoteGoalChanged ? 'updated' : 'unchanged' }
  }

  if (summary.live && summary.openTurn) {
    recordKnownTurns(previous, [...known, ...newlyKnown])
    previous.remoteUpdatedAt = Number(detail.updatedAt) || previous.remoteUpdatedAt || 0
    previous.serverId = server.id
    previous.remoteCwd = detail.cwd || previous.remoteCwd || ''
    previous.syncedAt = Date.now()
    state.sessions[sessionId] = previous
    return { kind: 'deferred' }
  }

  try {
    const result = await appendToExistingSession(
      ctx,
      sessionId,
      summary,
      importRounds,
      detail.model || 'codex',
      cleanup.specs,
    )
    if (!result.appended) {
      recordKnownTurns(previous, [...known, ...newlyKnown])
      previous.serverId = server.id
      previous.remoteCwd = detail.cwd || previous.remoteCwd || ''
      previous.syncedAt = Date.now()
      state.sessions[sessionId] = previous
      return { kind: 'deferred' }
    }
    recordKnownTurns(previous, [...known, ...newlyKnown, ...importTurnIds])
    previous.remoteUpdatedAt = Number(detail.updatedAt) || previous.remoteUpdatedAt || 0
    previous.serverId = server.id
    previous.remoteCwd = detail.cwd || previous.remoteCwd || ''
    previous.syncedAt = Date.now()
    delete previous.goalId
    delete previous.goalObjective
    delete previous.goalPhase
    delete previous.goalDetached
    state.sessions[sessionId] = previous
    return { kind: 'updated' }
  } catch (error) {
    return { kind: 'failed', error: `session ${sessionId}: ${String(error?.message || error)}` }
  }
}

async function runSessionSync(ctx, server) {
  const target = await serverTargetFor(ctx, server)
  const threads = sharedThreadStore()
  const state = readSyncState()
  const result = {
    serverId: server.id,
    remoteThreads: 0,
    readThreads: 0,
    mappedSessions: 0,
    imported: 0,
    updated: 0,
    unchanged: 0,
    deferred: 0,
    failed: 0,
    errors: [],
  }
  const fail = (message) => {
    result.failed += 1
    if (result.errors.length < 20) result.errors.push(message)
  }
  const commitState = () => {
    try {
      writeSyncState(state)
    } catch (error) {
      fail(`session state write failed: ${String(error?.message || error)}`)
    }
  }

  const remoteList = await listCodexThreads(target)
  result.remoteThreads = remoteList.length
  const markers = projectMarkers(server)
  const markersByCwd = new Map(markers.map((marker) => [marker.remoteCwdNorm, marker]))

  const mapped = []
  for (const [sessionId, threadId] of threads.all()) {
    const snapshot = await sessionSnapshot(ctx, sessionId)
    if (!snapshot?.header) continue
    const meta = readCodexWorkspaceMeta(snapshot.header.cwd)
    if (!meta || meta.serverId !== server.id) continue
    try {
      const cwd = sessionProjectDirectory(sessionId, meta, state.sessions[sessionId], threadId)
      mapped.push({ sessionId, threadId, cwd })
    } catch (error) {
      fail(`thread ${threadId}: ${error.message}`)
    }
  }
  result.mappedSessions = mapped.length

  const mappedIds = new Set(mapped.map((item) => item.threadId))
  const candidates = []
  for (const thread of remoteList) {
    if (mappedIds.has(thread.id) || threads.findByThread(thread.id)) continue
    if (!isInteractiveCodexThread(thread)) continue
    const marker = markersByCwd.get(normalizeThreadCwd(thread.cwd))
    if (!marker) continue
    candidates.push({ thread, marker })
  }

  const toRead = new Map()
  for (const item of mapped) {
    // thread/list's updatedAt is not reliable for content changes (it can
    // remain at the thread's start time after new turns), so read every mapped
    // thread and reconcile its turn ids instead of skipping by timestamp.
    toRead.set(item.threadId, true)
  }
  for (const candidate of candidates) toRead.set(candidate.thread.id, true)

  const readResult = await readCodexThreads(target, [...toRead.keys()])
  result.readThreads = readResult.threads.length
  for (const error of readResult.errors) fail(`thread ${error.threadId}: ${error.error}`)
  const detailById = new Map(readResult.threads.map((thread) => [thread.id, thread]))
  const goalById = readResult.goals || {}
  const candidateById = new Map(candidates.map((candidate) => [candidate.thread.id, candidate]))

  for (const item of mapped) {
    const detail = detailById.get(item.threadId)
    if (!detail) continue
    if (item.cwd && normalizeThreadCwd(detail.cwd) !== normalizeThreadCwd(item.cwd)) {
      fail(`thread ${item.threadId}: remote directory changed`)
      continue
    }
    const goalKnown = Object.prototype.hasOwnProperty.call(goalById, item.threadId)
    const outcome = await syncMappedSession(
      ctx,
      server,
      item,
      detail,
      state,
      threads,
      goalKnown ? goalById[item.threadId] : undefined,
      goalKnown,
    )
    if (outcome.kind === 'failed') fail(outcome.error)
    else result[outcome.kind] += 1
    commitState()
  }

  for (const [threadId, detail] of detailById) {
    const candidate = candidateById.get(threadId)
    if (!candidate) continue
    if (normalizeThreadCwd(detail.cwd) !== candidate.marker.remoteCwdNorm) {
      fail(`thread ${threadId}: remote directory changed during import`)
      continue
    }
    const workspace = await findWorkspaceForDirectory(ctx, candidate.marker.localDir)
    if (!workspace) {
      fail(`thread ${threadId}: DSH workspace for ${candidate.marker.remoteCwd} was not found`)
      continue
    }
    try {
      const imported = await importNewThread(
        ctx,
        server,
        detail,
        candidate.marker,
        workspace,
        threads,
        target,
      )
      if (!imported) {
        result.unchanged += 1
        continue
      }
      state.sessions[imported.sessionId] = {
        threadId: imported.threadId,
        serverId: imported.serverId,
        remoteCwd: imported.remoteCwd,
        knownRemoteTurnIds: trimKnownIds(imported.knownTurnIds),
        remoteUpdatedAt: imported.remoteUpdatedAt,
        syncedAt: Date.now(),
        ...(Object.prototype.hasOwnProperty.call(goalById, threadId) && goalById[threadId]
          ? { remoteGoal: remoteGoalForState(goalById[threadId]) }
          : {}),
      }
      commitState()
      result.imported += 1
      if (imported.attachError) fail(`session ${imported.sessionId}: not attached to workspace: ${imported.attachError}`)
    } catch (error) {
      fail(`thread ${threadId}: ${String(error?.message || error)}`)
    }
  }

  if (result.errors.length > 0) {
    ctx.logger?.warn?.(`remote-codex: session sync on ${server.name || server.id}: ${result.errors.join('; ')}`)
  }
  return result
}

/**
 * Import new remote Codex project conversations and append remote-only turns
 * to already mapped DSH Sessions. Calls are serialized so two refreshes cannot
 * append the same turn twice.
 * @param {object} ctx - plugin Host context
 * @param {object} server - one configured server
 * @returns {Promise<object>} per-server counts and errors
 */
export function syncCodexSessions(ctx, server) {
  const run = () => runSessionSync(ctx, server)
  syncChain = syncChain.then(run, run)
  return syncChain
}

// Fetch outside the shared write queue. A slow SSH host must not block
// checkpointing other sessions. Recheck the mapping once we own the queue.
export async function syncManagedReplies(ctx, sessionId, target, task, readThreads = readCodexThreads) {
  const threads = sharedThreadStore()
  const threadId = threads.get(sessionId)
  const receipts = task.receipts || []
  if (!threadId || !receipts.length) return 'idle'
  const pending = state => {
    const entry = stateForSession(state.sessions,sessionId,threadId)
    const known = new Set(entry.knownRemoteTurnIds)
    return receipts.filter(r => r.thread === threadId && !known.has(r.turn))
  }
  if (!pending(readSyncState()).length) return 'synced'
  const result = await readThreads(target,[threadId])
  const detail = result.threads.find(row => row.id === threadId)
  const path = target.isWindows ? win32 : posix
  if (!detail?.cwd || path.relative(task.cwd,detail.cwd)) return 'unavailable'
  const run = async () => {
    if (threads.get(sessionId) !== threadId || taskStatus(sessionId,target)?.nonce !== task.nonce) return 'deferred'
    const state = readSyncState()
    const outstanding = pending(state)
    if (!outstanding.length) return 'synced'
    const turns = []
    for (const receipt of outstanding) {
      const turn = detail.turns.find(row => row.id === receipt.turn)
      if (!turn || turn.status !== receipt.phase || !isCompletedRemoteTurn(turn)) break
      if (turn.status === 'completed' && !collectTurnRounds(turn).some(round => round.assistantText)) break
      turns.push(turn)
    }
    if (!turns.length) return 'unavailable'
    const outcome = await syncMappedSession(ctx,{ id:target.serverId },{ sessionId,threadId },
      { ...detail,turns },state,threads,undefined,false)
    if (outcome.kind === 'failed') return 'unavailable'
    if (outcome.kind === 'deferred') return 'deferred'
    writeSyncState(state)
    return pending(state).length ? 'unavailable' : 'synced'
  }
  syncChain = syncChain.then(run,run)
  return syncChain
}

/**
 * Last remotely observed Goal for one imported DSH Session. The client renders
 * it with DSH's native GoalBar; its actions are sent back to the remote
 * app-server. DSH still never creates or drives a local Goal.
 * @param {string} sessionId - DSH Session id
 * @returns {object | undefined}
 */
export function readRemoteGoalForSession(sessionId, entry = mappedRemoteThread(sessionId)) {
  if (!entry?.remoteGoal) return undefined
  return { ...entry.remoteGoal, threadId: entry.threadId, serverId: entry.serverId, syncedAt: entry.syncedAt || 0 }
}

// Serialize cursor writes with imports and Goal edits to avoid stale file snapshots.
export function rememberRemoteTurn(sessionId, target, threadId, turnId, pending = false) {
  const run = () => {
    const state = readSyncState()
    const entry = stateForSession(state.sessions, sessionId, threadId)
    entry.serverId = target.serverId
    entry.remoteCwd = target.remotePath
    if (pending) entry.pendingTurnId = turnId
    else if (turnId) recordKnownTurns(entry, [...entry.knownRemoteTurnIds, turnId])
    state.sessions[sessionId] = entry
    writeSyncState(state)
  }
  syncChain = syncChain.then(run, run)
  return syncChain
}

// A localPath on a remote marker is only a sync destination. An isolated
// task may use its own worktree after taskStatus verifies the original root.
export function sessionProjectDirectory(sessionId, target, entry, threadId) {
  if (!target?.serverId || (entry?.serverId && entry.serverId !== target.serverId) ||
      (entry?.threadId && threadId && entry.threadId !== threadId)) {
    throw new Error('Remote session binding changed. Reopen the original project.')
  }
  const cwd = taskStatus(sessionId, target)?.cwd || target.remotePath
  assertProjectDirectory(cwd, entry?.remoteCwd)
  return cwd
}

export function verifySessionProject(ctx, sessionId, entry = mappedRemoteThread(sessionId)) {
  const marker = readCodexWorkspaceMeta(resolveSessionCwd(ctx, sessionId))
  if (!entry || !marker) throw new Error('Remote session binding unavailable.')
  const server = findServer(ctx, marker.serverId)
  if (!server) throw new Error('Remote server unavailable.')
  return sessionProjectDirectory(sessionId, { ...marker, remotePath: marker.remotePath || server.remotePath },
    entry, sharedThreadStore().get(sessionId))
}

export function mappedRemoteThread(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined
  const entry = readSyncState().sessions[sessionId]
  return entry?.serverId && entry.threadId ? entry : undefined
}

// DSH publishes the entire archive set on workspace writes. Start from the
// registry snapshot so plugin reloads never replay historical archives.
export function registerSessionArchive(ctx, connect = openThreadConnection) {
  let archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
  return ctx.on('domain/changed', change => {
    if (change.domain !== 'workspace' || change.table !== '' || change.operation !== 'put') return
    const ids = change.value?.archivedSessionIds
    if (!Array.isArray(ids)) return
    const previous = archived
    archived = new Set(ids)
    const added = [...archived].filter(id => !previous.has(id))
    return Promise.all(added.map(archive))
  })

  async function archive(sessionId) {
    try {
      const threads = sharedThreadStore()
      const entry = mappedRemoteThread(sessionId)
      // Managed tasks can have a thread before their first reply is synced.
      const threadId = entry?.threadId || threads.get(sessionId)
      if (!threadId) return
      const archiveTarget = async () => {
        const sessionCwd = resolveSessionCwd(ctx, sessionId)
          || (await sessionSnapshot(ctx, sessionId))?.header?.cwd
        if (!sessionCwd) throw new Error('Session workspace unavailable.')
        return resolveRemoteTarget(ctx, { sessionCwd })
      }
      const target = await archiveTarget()
      const cwd = sessionProjectDirectory(sessionId, target, entry, threads.get(sessionId))
      if (!cwd) throw new Error('Remote project unavailable.')
      const connection = await connect(target, threadId)
      try {
        const { thread } = await connection.request('thread/read', { threadId, includeTurns: false })
        if (thread?.id !== threadId || !thread.cwd) throw new Error('Remote thread unavailable.')
        assertProjectDirectory(cwd, thread.cwd)
        const latest = await archiveTarget()
        const current = mappedRemoteThread(sessionId)
        if (latest?.serverId !== target.serverId || (entry && !current) ||
            (threads.get(sessionId) || current?.threadId) !== threadId) {
          throw new Error('Remote session binding changed.')
        }
        const currentCwd = sessionProjectDirectory(sessionId, latest, current, threadId)
        if (!currentCwd) throw new Error('Remote project unavailable.')
        assertProjectDirectory(cwd, currentCwd)
        if (!archived.has(sessionId)) return
        await connection.request('thread/archive', { threadId })
        releaseGoalBridge(sessionId, threadId)
      } finally {
        await connection.close()
      }
    } catch (error) {
      ctx.logger?.warn?.(`remote-codex: failed to archive remote thread for session ${sessionId}: ${error?.message || error}`)
    }
  }
}

/**
 * Apply an explicit user Goal action to the remote Codex thread mapped to one
 * imported DSH Session. The remote app-server owns execution; this function
 * only mutates the remote Goal and updates the cached snapshot shown in DSH.
 * @param {object} ctx - plugin Host context
 * @param {object} rawConfig - plugin config
 * @param {string} sessionId - DSH Session id
 * @param {'edit'|'pause'|'resume'|'clear'|'refresh'} action - Goal mutation or read
 * @param {string} [objective] - new objective for `edit`
 * @returns {Promise<object|null>} updated remote Goal, or null after clear
 */
export function controlRemoteGoal(ctx, rawConfig, sessionId, action, objective) {
  const run = () => runRemoteGoalControl(ctx, rawConfig, sessionId, action, objective)
  syncChain = syncChain.then(run, run)
  return syncChain
}

async function runRemoteGoalControl(ctx, rawConfig, sessionId, action, objective) {
  const key = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!key) {
    const error = new Error('A DSH session id is required.')
    error.code = 'GOAL_INVALID_SESSION'
    throw error
  }
  const state = readSyncState()
  const entry = state.sessions[key]
  if (!entry || typeof entry.threadId !== 'string' || !entry.threadId) {
    const error = new Error('This DSH session is not mapped to a remote Codex thread.')
    error.code = 'REMOTE_GOAL_NOT_FOUND'
    throw error
  }
  if (typeof entry.serverId !== 'string' || !entry.serverId) {
    const error = new Error('This DSH session has no remote Codex server id.')
    error.code = 'REMOTE_GOAL_SERVER_NOT_FOUND'
    throw error
  }
  const server = findServer(ctx, entry.serverId, rawConfig)
  if (!server) {
    const error = new Error('The remote Codex server for this session no longer exists.')
    error.code = 'REMOTE_GOAL_SERVER_NOT_FOUND'
    throw error
  }
  const cwd = verifySessionProject(ctx, key, entry)
  const target = await resolveRemoteTarget(ctx, {sessionId:key,requireMount:true})
  if (!target || target.serverId !== server.id) throw new Error('Remote server unavailable.')
  target.remotePath = cwd
  const goal = await controlCodexThreadGoal(target, entry.threadId, action, objective,
    activate => resumeWithApprovals(ctx, key, entry, server, target, activate))

  const latest = readSyncState()
  const latestEntry = latest.sessions[key]
  if (latestEntry?.serverId === entry.serverId && latestEntry.threadId === entry.threadId) {
    if (goal) latestEntry.remoteGoal = remoteGoalForState(goal)
    else delete latestEntry.remoteGoal
    writeSyncState(latest)
    if (goal?.status !== 'active') releaseGoalBridge(key, entry.threadId)
  } else if (action === 'resume') releaseGoalBridge(key, entry.threadId)
  return goal
}

// Only a successful explicit DSH resume authorizes a Goal subscription.
// Never fall back to starting another app-server if its owner disappears.
function resumeWithApprovals(ctx, key, entry, server, target, activate) {
  return ensureApprovalBridge(key, target, entry.threadId, true, openThreadConnection, thread => {
    const run = async () => {
      if (thread?.id !== entry.threadId || turnRequest(key)) return
      const state = readSyncState()
      const current = state.sessions[key]
      if (current?.threadId !== thread.id || current.serverId !== server.id) return
      const known = new Set(current.knownRemoteTurnIds)
      if (!thread.turns?.some(turn => isCompletedRemoteTurn(turn) && turn.id && !known.has(turn.id))) return
      const result = await syncMappedSession(ctx, server, { sessionId: key, threadId: thread.id },
        normalizeThreadDetail(thread), state, sharedThreadStore(), undefined, false)
      if (result.kind === 'failed') throw new Error(result.error)
      writeSyncState(state)
    }
    syncChain = syncChain.then(run, run)
    return syncChain
  }, activate)
}

/** Pending Codex approvals plus the state of the approval connection. */
export function listRemoteApprovals(sessionId) {
  const bridge = approvalBridgeStatus(sessionId)
  if (bridge.threadId) {
    const entry = mappedRemoteThread(sessionId)
    if (entry?.threadId === bridge.threadId && (bridge.connecting || entry.remoteGoal?.status === 'active')) {
      touchApprovalBridge(sessionId, bridge.threadId, true)
    } else releaseGoalBridge(sessionId, bridge.threadId)
  }
  return {
    approvals: listApprovalRequests(sessionId),
    bridge: approvalBridgeStatus(sessionId),
  }
}

/** Forward one approval decision from DSH back to the remote app-server. */
export function decideRemoteApproval(sessionId, approvalId, decision, answers) {
  return decideApprovalRequest(sessionId, approvalId, decision, answers)
}

function managedGoalMatchesState(goal, entry) {
  return Boolean(goal && entry && entry.goalId && !entry.goalDetached
    && goal.id === entry.goalId && goal.objective === entry.goalObjective)
}

/**
 * A Codex desktop/App process can hold the remote thread's writer lock while
 * DSH's `codex exec resume` tries to continue it. That failure is reported with
 * CODEX_THREAD_BUSY by the bridge. Mark the imported Goal blocked instead of
 * leaving it active-but-disarmed, so the UI shows an actionable reason and the
 * user can resume it after the other Codex process releases the thread.
 * @param {object} ctx - plugin Host context
 */
export function registerCodexGoalThreadBusyGuard(ctx) {
  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'turn/end') return
      const reason = event.data && event.data.reason
      const failure = reason && reason.kind === 'error' ? reason.error : undefined
      if (!failure || failure.code !== 'CODEX_THREAD_BUSY') return
      const sessionId = session && typeof session.id === 'string' ? session.id : ''
      if (!sessionId || !sharedThreadStore().get(sessionId)) return
      const timer = setTimeout(() => {
        try {
          const agents = ctx.get?.('agents')
          const goals = ctx.get?.('goals')
          const agent = agents?.get?.(sessionId)
          if (!agent || !goals || typeof goals.get !== 'function' || typeof goals.block !== 'function') return
          const goal = goals.get(agent)
          if (!goal || goal.phase !== 'active') return
          const entry = readSyncState().sessions[sessionId]
          if (!managedGoalMatchesState(goal, entry)) return
          goals.block(agent, { id: goal.id, revision: goal.revision }, {
            code: 'codex-thread-busy',
            message: '其他客户端正在运行此会话。可在那里继续操作，或等它释放线程后恢复目标。',
          })
        } catch (error) {
          ctx.logger?.warn?.(`remote-codex: failed to block the goal after a Codex thread conflict: ${String(error?.message || error)}`)
        }
      }, 0)
      timer.unref?.()
    } catch {
      // The guard must never break session event delivery.
    }
  })
}
