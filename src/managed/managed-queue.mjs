/** Standalone remote queue. Install alongside managed-worker.mjs under the SSH account. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { homedir, userInfo } from 'node:os'
import { join, isAbsolute, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectProfile, environmentKey } from './managed-environment.mjs'

export const terminal = new Set(['completed', 'interrupted', 'failed', 'cancelled'])
const fields = 'id,project,cwd,thread,turn,phase,cancel,created,updated'
export function openQueue(dir = join(homedir(), '.dsh-remote-codex')) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'queue.sqlite'))
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, nonce TEXT UNIQUE NOT NULL, digest TEXT NOT NULL,
      project TEXT NOT NULL, cwd TEXT NOT NULL, thread TEXT, turn TEXT,
      phase TEXT NOT NULL, cancel INTEGER DEFAULT 0, payload TEXT,
      created INTEGER NOT NULL, updated INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_writer ON jobs(cwd)
      WHERE phase NOT IN ('completed','interrupted','failed','cancelled');
    CREATE INDEX IF NOT EXISTS jobs_project ON jobs(project,cwd);
    CREATE TABLE IF NOT EXISTS worktrees (
      taskId TEXT PRIMARY KEY, project TEXT NOT NULL, cwd TEXT NOT NULL, base TEXT, branch TEXT,
      UNIQUE(project,cwd)
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, at INTEGER NOT NULL,
      kind TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS replay ON events(job,seq);
    CREATE TABLE IF NOT EXISTS submission_markers (
      job TEXT PRIMARY KEY, marker TEXT UNIQUE NOT NULL, issue TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE IF NOT EXISTS job_profiles (
      job TEXT PRIMARY KEY, digest TEXT NOT NULL, sandbox TEXT NOT NULL, cacheKey TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals (
      token TEXT PRIMARY KEY, job TEXT NOT NULL, detail TEXT NOT NULL, answer TEXT
    );
  `)
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const mapping = db.prepare('SELECT taskId,base,branch FROM worktrees WHERE project=? AND cwd=?')
  const submission = db.prepare('SELECT marker,issue FROM submission_markers WHERE job=?')
  function withReceipt(job) {
    if (job?.phase === 'unknown' && !job.turn) {
      job.receiptIssue = submission.get(job.id)?.issue ?? 'legacy'
    }
    return job
  }
  function get(id) {
    const job = db.prepare('SELECT ' + fields + ' FROM jobs WHERE id=?').get(id)
    if (job) Object.assign(job,mapping.get(job.project,job.cwd))
    return withReceipt(job)
  }
  function online() {
    const lock = new DatabaseSync(join(dir,'worker.lock.sqlite'))
    try { lock.exec('BEGIN EXCLUSIVE; ROLLBACK'); return false }
    catch (error) {
      if (error.errcode !== 5) throw error
      return true
    } finally { lock.close() }
  }
  function overview(project,before,scope) {
    if (!Number.isSafeInteger(before) || before<0) throw new Error('Invalid page')
    const rows = db.prepare(`SELECT rowid AS cursor,id,cwd,phase,cancel,created,updated,thread,turn
      FROM jobs WHERE project=? AND rowid<? AND
      (? IS NULL OR cwd=(SELECT cwd FROM worktrees WHERE project=? AND taskId=?))
      ORDER BY rowid DESC LIMIT 26`)
      .all(project,before || Number.MAX_SAFE_INTEGER,scope,project,scope)
    const more = rows.length>25
    if (more) rows.pop()
    const latest = db.prepare('SELECT at,data FROM events WHERE job=? AND kind=? ORDER BY seq DESC LIMIT 1')
    for (const row of rows) {
      withReceipt(row)
      Object.assign(row,mapping.get(project,row.cwd))
      const progress = {}
      const delivery = latest.get(row.id,'delivery')
      if (delivery) progress.delivery = { ...JSON.parse(delivery.data),at:delivery.at }
      const info = latest.get(row.id,'environment/ready')
      if (info) progress.environment = JSON.parse(info.data)
      const error = latest.get(row.id,'environment/error')
      if (error) progress.environmentError = JSON.parse(error.data).reason
      for (const entry of db.prepare("SELECT at,data FROM events WHERE job=? AND kind='environment/result' ORDER BY seq").all(row.id)) {
        const step = JSON.parse(entry.data)
        if (['setup','test'].includes(step.stage)) progress[step.stage] = { ...step,at:entry.at }
      }
      const usage = latest.get(row.id,'usage')
      if (usage) {
        const {inputTokens,outputTokens} = JSON.parse(usage.data)
        progress.usage = { input:inputTokens,output:outputTokens }
      }
      row.progress = progress
      row.pending = pendingApprovals(row.id).length
    }
    return { rows, next:more ? rows.at(-1).cursor : null,workerOnline:online() }
  }
  function event(id, kind, data = {}) {
    db.prepare('INSERT INTO events(job,at,kind,data) VALUES(?,?,?,?)')
      .run(id, Date.now(), kind, JSON.stringify(data))
  }
  function change(id, phase, thread = null, turn = null) {
    db.prepare(`UPDATE jobs SET phase=?, updated=?, thread=COALESCE(?,thread), turn=COALESCE(?,turn),
      payload=CASE WHEN ? IN ('queued','preparing','setup') THEN payload ELSE NULL END WHERE id=?`)
      .run(phase, Date.now(), thread, turn, phase, id)
    if (terminal.has(phase) || phase === 'unknown') db.prepare('DELETE FROM approvals WHERE job=?').run(id)
    event(id, phase, { thread, turn })
  }
  function pendingApprovals(id) {
    return db.prepare('SELECT token,detail FROM approvals WHERE job=? AND answer IS NULL')
      .all(id).map(row=>({ ...JSON.parse(row.detail),token:row.token })).filter(a=>a.expiresAt>Date.now())
  }
  // A browser grant is resolved inside the same transaction as the action.
  // Never accept principal/role fields from an SSH or HTTP request body.
  function command({ op, project, id, taskId, nonce, cwd, base, branch, prompt, thread, model, effort, sandbox, approval, after = 0, before = 0, token, decision,sha,url },authorize) {
    return atomic(() => {
      const grant = authorize?.()
      if (authorize && !grant) throw new Error('Access denied')
      const actor = grant ? 'access:'+grant.actor : 'ssh:'+userInfo().username
      if (grant) {
        if (project && project !== grant.project) throw new Error('Access denied')
        project = grant.project
        if (!['overview','read','cancel','answer'].includes(op) || nonce ||
            (op==='cancel' && grant.role!=='operator') ||
            (op==='answer' && !['operator','approver'].includes(grant.role))) throw new Error('Access denied')
      }
      if (typeof project !== 'string' || !isAbsolute(project)) throw new Error('Invalid project')
      if (op === 'submit') {
        if (typeof cwd !== 'string' || !isAbsolute(cwd) || typeof prompt !== 'string' ||
            !prompt.trim() || prompt.length > 1000000 || typeof nonce !== 'string' ||
            !/^[a-zA-Z0-9-]{16,100}$/.test(nonce) ||
            [thread, model, effort].some(x => x != null && typeof x !== 'string')) throw new Error('Invalid task')
        if (sandbox && !['read-only','workspace-write'].includes(sandbox)) throw new Error('Unsupported sandbox')
        if (approval && !['on-request','never','untrusted','on-failure'].includes(approval)) throw new Error('Unsupported approval policy')
        const payload = JSON.stringify({ prompt, model, effort, sandbox, approval })
        if ((base != null || branch != null) && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
            !/^dsh\/task-[a-f0-9-]{36}$/.test(branch) || basename(cwd)!=='dsh-task-'+branch.slice(9))) {
          throw new Error('Invalid task provenance')
        }
        const identity = [project,cwd,thread,payload]
        if (base) identity.push(base,branch)
        const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
        const old = db.prepare('SELECT id,digest FROM jobs WHERE nonce=?').get(nonce)
        if (old) {
          if (old.digest !== digest) throw new Error('Submission key reused with different input')
          return get(old.id)
        }
        if (thread && db.prepare("SELECT id FROM jobs WHERE thread=? AND phase NOT IN ('completed','interrupted','failed','cancelled')").get(thread)) {
          throw new Error('Thread already has an active task')
        }
        const task = mapping.get(project,cwd)
        if (task && (task.base !== (base || null) || task.branch !== (branch || null))) throw new Error('Task baseline changed')
        if (!task) db.prepare('INSERT INTO worktrees(taskId,project,cwd,base,branch) VALUES(?,?,?,?,?)')
          .run(randomUUID(),project,cwd,base || null,branch || null)
        id = randomUUID()
        const now = Date.now()
        db.prepare(`INSERT INTO jobs(id,nonce,digest,project,cwd,thread,phase,payload,created,updated)
          VALUES(?,?,?,?,?,?,'queued',?,?,?)`).run(id,nonce,digest,project,cwd,thread || null,payload,now,now)
        event(id,'queued',{ actor })
        let profile,cacheKey
        try { profile = projectProfile(dir,project) } catch {
          event(id,'environment/error',{ reason:'invalidProfile' })
          change(id,'failed')
          return get(id)
        }
        if (profile) {
          try { cacheKey = environmentKey({ project,cwd,sandbox },profile) } catch {
            event(id,'environment/error',{ reason:'profileMismatch' })
            change(id,'failed')
            return get(id)
          }
          db.prepare('INSERT INTO job_profiles(job,digest,sandbox,cacheKey) VALUES(?,?,?,?)')
            .run(id,profile.digest,sandbox || 'workspace-write',cacheKey)
        }
        return get(id)
      }
      if (op === 'list') return db.prepare('SELECT ' + fields + ' FROM jobs WHERE project=? ORDER BY rowid DESC LIMIT 100').all(project).map(withReceipt)
      if (op === 'overview') return overview(project,before,grant?.taskId ?? null)
      if (nonce && !id) id = db.prepare('SELECT id FROM jobs WHERE nonce=? AND project=?').get(nonce,project)?.id
      if (!id) throw new Error('Task unavailable')
      const job = get(id)
      if (!job || job.project !== project || (grant?.taskId && grant.taskId!==job.taskId)) throw new Error('Task unavailable')
      if (taskId!==undefined && taskId!==job.taskId) throw new Error('Task binding changed')
      if (op === 'delivery') {
        if (!terminal.has(job.phase) || !job.branch || job.branch!==branch || job.base!==base || job.cwd!==cwd ||
            !nonce || !db.prepare('SELECT 1 FROM jobs WHERE id=? AND nonce=?').get(id,nonce) ||
            typeof sha!=='string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
            typeof url!=='string' || !/^https:\/\/github\.com\/[A-Za-z0-9_-]+\/(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/i.test(url)) {
          throw new Error('Invalid delivery receipt')
        }
        // The SSH client may have lost the response after a successful commit.
        const existing = db.prepare("SELECT 1 FROM events WHERE job=? AND kind='delivery' AND json_extract(data,'$.sha')=? AND json_extract(data,'$.url')=?")
          .get(id,sha,url)
        if (!existing) event(id,'delivery',{sha,url,actor})
        return {id,sha,url}
      }
      if (op === 'read' || op === 'activity') {
        const recent = op==='activity'
        const cursor = recent ? before : after
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid cursor')
        const events = (recent
          ? db.prepare('SELECT seq,at,kind,data FROM events WHERE job=? AND seq<? ORDER BY seq DESC LIMIT 101')
            .all(id,before || Number.MAX_SAFE_INTEGER)
          : db.prepare('SELECT seq,at,kind,data FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 101')
            .all(id,after)).map(e => ({ ...e, data: JSON.parse(e.data) }))
        const more = events.length > 100
        if (more) events.pop()
        if (job.phase === 'queued') {
          job.position = db.prepare("SELECT count(*) AS n FROM jobs WHERE phase='queued' AND rowid <= (SELECT rowid FROM jobs WHERE id=?)").get(id).n
        }
        const approvals = grant?.role==='viewer' || job.cancel ? [] : pendingApprovals(id)
        // Older workers included the one-time token in the activity record.
        for (const event of events) if (event.kind==='decision') delete event.data.token
        return { job, events, more, approvals, workerOnline:online() }
      }
      if (op === 'cancel') {
        if (!job.cancel && !terminal.has(job.phase)) {
          db.prepare('UPDATE jobs SET cancel=1 WHERE id=?').run(id)
          event(id,'cancelRequested',{ actor })
          if (job.phase === 'queued') change(id,'cancelled')
        }
        return get(id)
      }
      if (op === 'answer') {
        const row = db.prepare('SELECT detail FROM approvals WHERE job=? AND token=? AND answer IS NULL').get(id,token)
        const detail = row && JSON.parse(row.detail)
        if (!detail || job.cancel || job.phase!=='waiting' || !(detail.expiresAt>Date.now()) ||
            !detail.choices.includes(decision)) throw new Error('Approval unavailable')
        db.prepare('UPDATE approvals SET answer=? WHERE token=?').run(decision,token)
        event(id,'decision',{ actor, requestId:detail.requestId, decision })
        return get(id)
      }
      throw new Error('Unknown operation')
    })
  }
  function claim(limit) {
    return atomic(() => {
      const busy = db.prepare("SELECT count(*) AS n FROM jobs WHERE phase NOT IN ('queued','completed','interrupted','failed','cancelled')").get().n
      if (busy >= limit) return
      const job = db.prepare("SELECT * FROM jobs WHERE phase='queued' ORDER BY rowid LIMIT 1").get()
      if (!job) return
      change(job.id,'preparing')
      return { ...get(job.id), ...JSON.parse(job.payload) }
    })
  }
  const profile = id => db.prepare('SELECT digest,sandbox,cacheKey FROM job_profiles WHERE job=?').get(id)
  return { db, get, command, claim, atomic, change, event, profile }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const queue = openQueue()
  try {
    let body = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) body += chunk
    console.log(JSON.stringify(queue.command(JSON.parse(body))))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  } finally { queue.db.close() }
}
