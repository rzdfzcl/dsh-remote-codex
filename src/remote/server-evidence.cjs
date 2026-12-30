'use strict'

// Sent over SSH on stdin as well as used by the local adoption tool. Database
// paths are derived from the account, never from a network-provided filename.
const { DatabaseSync } = require('node:sqlite')
const { homedir } = require('node:os')
const { join, resolve } = require('node:path')
const { readdirSync } = require('node:fs')

const defaultHome = () => resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))

function readStore(home, name, read) {
  const files = readdirSync(home).filter(file => new RegExp('^' + name + '_[0-9]+[.]sqlite$').test(file))
  if (files.length !== 1) throw new Error('Missing or ambiguous ' + name + ' store')
  const db = new DatabaseSync(join(home, files[0]), { readOnly: true })
  try { return read(db) } finally { db.close() }
}

function startupEvidence(home, pid, stamp) {
  const start = Number(BigInt(stamp) / 10000000n - 62135596800n)
  return readStore(home, 'logs', db => {
    const records = db.prepare(`
      SELECT DISTINCT process_uuid FROM logs
      WHERE ts BETWEEN ? AND ? AND process_uuid GLOB ?
        AND target LIKE 'codex%'
        AND feedback_log_body LIKE 'app_server.request{%'
        AND instr(feedback_log_body, 'app_server.client_name="dsh-remote-codex"') > 0
        AND (instr(feedback_log_body, 'rpc.method="thread/resume"') > 0
          OR instr(feedback_log_body, 'rpc.method="thread/start"') > 0)
    `).all(start, start + 30, 'pid:' + pid + ':*')
    if (records.length !== 1 || !/^pid:\d+:[0-9a-f-]{36}$/.test(records[0].process_uuid)) {
      throw new Error('No unique DSH startup evidence')
    }
    const uuid = records[0].process_uuid
    const clients = db.prepare(`SELECT DISTINCT substr(feedback_log_body,
      instr(feedback_log_body, 'app_server.client_name="') + length('app_server.client_name="'), 64) AS client
      FROM logs WHERE process_uuid=? AND feedback_log_body LIKE 'app_server.request{%'
        AND instr(feedback_log_body, 'app_server.client_name="') > 0`).all(uuid)
    if (clients.some(({client}) => !/^(dsh-remote-codex(-approvals)?|dsh-remote-hosted-worker|dsh-retirement-observer)"/.test(client))) {
      throw new Error('Shared process has non-DSH clients')
    }
    return uuid
  })
}

// A Goal can remain active long after its thread was unloaded. Never assume a
// missing log association means that a live Goal belongs to another process.
function goalSummary(home, pid, legacy = false) {
  const goals = readStore(home, 'goals', db =>
    db.prepare("SELECT thread_id, status FROM thread_goals WHERE status IS NOT 'complete'").all())
  // A pre-receipt process can outlive its log retention window. Keep the
  // conservative account-wide veto for these explicitly adopted generations.
  if (legacy || !goals.length) return { protected: goals.length, active: goals.filter(g => g.status === 'active').length }
  return readStore(home, 'logs', db => {
    const owners = db.prepare('SELECT DISTINCT process_uuid FROM logs WHERE thread_id=?')
    const relevant = goals.filter(goal => {
      const rows = owners.all(goal.thread_id)
      return !rows.length || rows.some(row => !row.process_uuid || row.process_uuid.startsWith('pid:' + pid + ':'))
    })
    return { protected: relevant.length, active: relevant.filter(g => g.status === 'active').length }
  })
}

// Keep task bodies, prompts and Goal objectives inside Codex. Only use
// durable identifiers and versions to reconcile a shared store.
function migrationInventory(home, uuid) {
  const history = readStore(home, 'logs', db => db.prepare(`
    SELECT thread_id AS id,
      max(target='codex_core::session::startup_prewarm') AS prewarm,
      max(instr(feedback_log_body,'Agent loop exited')>0) AS exited,
      max(instr(feedback_log_body,'turn/start')>0) AS started
    FROM logs WHERE process_uuid=? AND thread_id IS NOT NULL
    GROUP BY thread_id ORDER BY thread_id`).all(uuid))
  if (!history.length) throw new Error('No source history')
  const goals = readStore(home,'goals', db => db.prepare(`
    SELECT thread_id AS threadId, goal_id AS id, status, updated_at_ms AS updated
    FROM thread_goals ORDER BY thread_id`).all())
  const threads = [], transient = []
  readStore(home,'state',db => {
    const lookup = db.prepare('SELECT rollout_path AS path FROM threads WHERE id=?')
    for (const row of history) {
      const file = lookup.get(row.id)
      const goal = goals.find(g => g.threadId === row.id)
      if (!file?.path) {
        if (!file && !goal && row.prewarm && row.exited && row.started === 0) {
          transient.push(row.id)
          continue
        }
        throw new Error('Unresolved source thread')
      }
      threads.push({ id:row.id, path:file.path, goal:goal || null })
    }
  })
  if (!threads.length || goals.some(g => g.status !== 'complete' && !threads.some(t => t.id === g.threadId))) {
    throw new Error('Unattributed Goal or missing durable history')
  }
  return {threads,transient}
}

function goalsMatch(home, confirmed) {
  const goals = readStore(home,'goals', db => db.prepare(`
    SELECT thread_id AS threadId, goal_id AS id, status, updated_at_ms AS updated
    FROM thread_goals WHERE status IS NOT 'complete' ORDER BY thread_id`).all())
  return goals.length === confirmed.length && goals.every((g,i) =>
    g.threadId === confirmed[i].threadId && g.id === confirmed[i].id &&
    g.status === confirmed[i].status && g.updated === confirmed[i].updated)
}

module.exports = { defaultHome, startupEvidence, goalSummary, migrationInventory, goalsMatch }
