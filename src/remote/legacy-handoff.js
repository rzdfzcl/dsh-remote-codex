// A retired app-server and its replacement share CODEX_HOME. Reconcile
// existing records without acquiring a writer or scheduling a continuation.
import { isDeepStrictEqual as same } from 'node:util'
import { statSync, existsSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { verifyServerVersion } from './persistent-server.js'

function requireProof(ok, reason) {
  if (!ok) throw new Error(reason)
}

async function idle(connection, pid) {
  const page = await connection.request('thread/loaded/list', {limit:1})
  const diag = await connection.request('server/diagnostics', {})
  requireProof(Array.isArray(page?.data) && !page.data.length && page.nextCursor === null &&
    diag?.process?.id === pid && Array.isArray(diag.gauges) &&
    diag.gauges.filter(g => g.name === 'app.requests.in_flight' && g.value === 1).length === 1 &&
    diag.gauges.every(g => g.value === 0 || (g.name === 'app.requests.in_flight' && g.value === 1)),
  'Source has clients doing work, pending requests or loaded threads')
}

async function snapshot(connection, row) {
  const threadId = row.id
  const {thread} = await connection.request('thread/read', {threadId,includeTurns:false})
  requireProof(thread?.id === threadId && thread.status?.type === 'notLoaded' &&
    thread.path && resolve(thread.path) === resolve(row.path), 'Thread is loaded or points to a different history')
  const {goal} = await connection.request('thread/goal/get', {threadId})
  requireProof(row.goal ? goal?.threadId === threadId && goal.status === row.goal.status &&
    goal.updatedAt === Math.floor(row.goal.updated / 1000) && typeof goal.objective === 'string' &&
    ['active','paused','blocked','usageLimited','budgetLimited','complete'].includes(goal.status) :
    goal === null, 'Goal does not match the durable record')
  const cursors = new Set(), ids = new Set(), turns = []
  let cursor, revision
  do {
    requireProof(!cursors.has(cursor), 'Repeated turn cursor')
    cursors.add(cursor)
    const page = await connection.request('thread/turns/list', {
      threadId, cursor, limit:100, sortDirection:'asc', itemsView:'notLoaded',
    })
    requireProof(Array.isArray(page?.data) && (page.nextCursor === null ||
      (typeof page.nextCursor === 'string' && page.nextCursor.length && page.data.length)), 'Incomplete history')
    if (cursor) requireProof(revision === page.itemsRevision, 'History changed during paging')
    revision = page.itemsRevision
    for (const turn of page.data) {
      requireProof(typeof turn.id === 'string' && turn.id && !ids.has(turn.id) &&
        ['completed','failed','interrupted'].includes(turn.status), 'Ambiguous or running turn')
      ids.add(turn.id)
      turns.push([turn.id,turn.status,turn.completedAt,turn.clientTurnId])
    }
    cursor = page.nextCursor
  } while (cursor)
  requireProof(turns.length || !goal, 'Goal has no established turn boundary')
  return { turns, revision, goal, updated:thread.updatedAt, cwd:thread.cwd }
}

function fileState(row, home) {
  const writer = existsSync(join(home,'thread-writer-locks',row.id+'.lock'))
  requireProof(!writer || !row.goal, 'Goal has an outstanding writer')
  const stat = statSync(row.path,{bigint:true})
  requireProof(stat.isFile() && stat.size > 0n, 'No durable thread file')
  return {writer, version:[stat.dev, stat.ino, stat.size, stat.mtimeNs].join('/')}
}

export async function reconcileHistory({source, target, from, to, home, inventory, state = fileState, changed = () => false}) {
  requireProof(from.pid !== to.pid && from.port !== to.port && from.stamp && to.stamp &&
    to.current && !to.legacy && source.codexHome === home && target.codexHome === home,
  'Unverified replacement or different Codex home')
  verifyServerVersion(target, to.version)
  await idle(source,from.pid)
  const targetPid = async () => (await target.request('server/diagnostics', {}))?.process?.id
  requireProof(await targetPid() === to.pid, 'Replacement changed')
  const plan = inventory()
  const files = plan.threads.map(row => state(row,home))
  const threads = []
  for (const row of plan.threads) {
    const before = await snapshot(source,row)
    const after = await snapshot(target,row)
    requireProof(same(before,after) && !changed(), 'Source or destination changed during reconciliation')
    threads.push({ id:row.id, goal:row.goal, writer:files[threads.length].writer,
      turns:before.turns.map(([id,status]) => [id,status]) })
  }
  await idle(source,from.pid)
  requireProof(await targetPid() === to.pid && same(plan,inventory()) &&
    same(files,plan.threads.map(row => state(row,home))) && !changed(), 'Migration snapshot is stale')
  const identity = s => ({port:s.port,pid:s.pid,stamp:s.stamp})
  return {schema:1, source:identity(from), target:identity(to), version:to.version, threads, transient:plan.transient}
}

// A receipt is an audit record, never a reusable authorization to terminate.
export function saveHandoff(path, proof) {
  const data = JSON.stringify(proof) + '\n'
  if (existsSync(path)) {
    const current = readFileSync(path,'utf8')
    if (current === data) return
    const prior = JSON.parse(current)
    requireProof(same(prior.source,proof.source) && prior.threads.every(old => {
      const next = proof.threads.find(t => t.id === old.id)
      return next && same(old.turns,next.turns.slice(0,old.turns.length))
    }), 'Prior task history disappeared or was rewritten')
  }
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp,data,{flag:'wx',mode:0o600,flush:true})
  try { renameSync(tmp,path) } finally { if (existsSync(tmp)) unlinkSync(tmp) }
}
