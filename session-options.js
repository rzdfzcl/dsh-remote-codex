// @local/dsh-remote-codex/session-options
// Per-conversation remote Codex run options.
//
// The composer control (conversation.input.left) selects the approval mode and
// can edit the remote Codex command and working directory for a conversation.
// The selected options are stored here (Host side) keyed by SessionId and read
// by the remote_codex tool at execution time. Saving also updates the defaults
// used by conversations that have not chosen their own options yet.
//
// Nothing here is plugin configuration: these values are conversation choices.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const APPROVAL_MODES = [
  '',
  '--approve-for-me',
  '--dangerously-bypass-approvals-and-sandbox',
]

const FALLBACK_OPTIONS = { command: 'codex', remoteCwd: '', approvalMode: '' }

function text(value, fallback) {
  return typeof value === 'string' ? value.trim() : fallback
}

export function normalizeRunOptions(input, fallback = FALLBACK_OPTIONS) {
  const src = input && typeof input === 'object' ? input : {}
  const base = fallback && typeof fallback === 'object' ? fallback : FALLBACK_OPTIONS
  const command = text(src.command, text(base.command, 'codex')) || 'codex'
  const remoteCwd = text(src.remoteCwd, text(base.remoteCwd, ''))
  const approvalMode = typeof src.approvalMode === 'string' && APPROVAL_MODES.includes(src.approvalMode)
    ? src.approvalMode
    : (typeof base.approvalMode === 'string' && APPROVAL_MODES.includes(base.approvalMode) ? base.approvalMode : '')
  return { command, remoteCwd, approvalMode }
}

/**
 * Create the Host-side run-options store.
 * @param {object} legacyDefaults values migrated from an older plugin config.
 * @returns {{ get(sessionId: string): object, set(sessionId: string, options: object): object, getDefaults(): object }}
 */
export function createRunOptionsStore(legacyDefaults) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const file = join(home, 'remote-codex', 'session-options.json')
  let state = {
    defaults: normalizeRunOptions(legacyDefaults, FALLBACK_OPTIONS),
    sessions: {},
  }

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      const defaults = parsed.defaults && typeof parsed.defaults === 'object'
        ? normalizeRunOptions(parsed.defaults, state.defaults)
        : state.defaults
      const sessions = {}
      if (parsed.sessions && typeof parsed.sessions === 'object') {
        for (const [id, value] of Object.entries(parsed.sessions)) {
          if (typeof id === 'string' && value && typeof value === 'object') {
            sessions[id] = normalizeRunOptions(value, defaults)
          }
        }
      }
      state = { defaults, sessions }
    }
  } catch {
    // No store yet, or it is unreadable: fall back to the legacy defaults.
  }

  const persist = () => {
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify(state, null, 2), 'utf8')
    } catch {
      // A write failure must not break the tool call; the in-memory choice stays.
    }
  }

  const get = (sessionId) => {
    if (sessionId && state.sessions[sessionId]) {
      return normalizeRunOptions({ ...state.defaults, ...state.sessions[sessionId] }, state.defaults)
    }
    return normalizeRunOptions(state.defaults, FALLBACK_OPTIONS)
  }

  return {
    get,
    getDefaults: () => normalizeRunOptions(state.defaults, FALLBACK_OPTIONS),
    set(sessionId, options) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('sessionId is required')
      }
      const next = normalizeRunOptions({ ...get(sessionId), ...(options || {}) }, get(sessionId))
      state.sessions[sessionId] = next
      state.defaults = next
      persist()
      return next
    },
  }
}