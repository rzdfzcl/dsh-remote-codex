// Durable queue for a single remote host. Only a trusted host-side worker calls
// this API; it never executes commands or stores prompts, credentials or env.
import { randomUUID, randomBytes, createHmac, createCipheriv, createDecipheriv } from 'node:crypto'
import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const terminal = new Set(['completed', 'failed', 'cancelled'])
export const preparationLeaseMs = 60000
const active = ['preparing', 'submitting', 'running', 'waitingApproval', 'unconfirmed', 'cancelling']
const activeSql = active.map(() => '?').join(',')
const allowed = ['serverId', 'projectId', 'workspace', 'branch', 'baseSha', 'environmentVersion', 'threadId']
const str = (value, label, optional = false) => {
  if (optional && value == null) return null
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid ' + label)
  }
  return value
}
const positive = (n, label, max = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error('Invalid ' + label)
  return n
}

function metadata(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid task metadata')
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new Error('Unexpected task metadata field')
  const task = Object.fromEntries(allowed.map(k => [k, str(input[k], k, !['serverId', 'projectId', 'workspace'].includes(k))]))
  if (task.baseSha && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(task.baseSha)) throw new Error('Invalid baseSha')
  return task
}

const parse = row => row ? {
  id: row.id, requestId: row.request_id, ...JSON.parse(row.metadata),
  status: row.status, turnId: row.turn_id, threadId: row.thread_id,
  connection: row.connection, cancelRequested: Boolean(row.cancel_requested),
  sequence: row.sequence, round: row.round,
  ...(row.preparation_review ? { preparationReview: row.preparation_review } : {}),
} : null

export function openHostedTaskStore(path, { eventKey } = {}) {
  if (eventKey != null && (!(eventKey instanceof Uint8Array) || eventKey.length !== 32)) throw new Error('Invalid hosted event key')
  const secret = eventKey ? Buffer.from(eventKey) : null
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    if (process.platform !== 'win32') chmodSync(path, 0o600)
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS hosted_tasks (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
        server_id TEXT NOT NULL, metadata TEXT NOT NULL,
        status TEXT NOT NULL, thread_id TEXT, turn_id TEXT,
        connection TEXT NOT NULL DEFAULT 'unknown',
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        sequence INTEGER NOT NULL DEFAULT 0, round INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS hosted_tasks_queue ON hosted_tasks(server_id, status);
      CREATE INDEX IF NOT EXISTS hosted_tasks_turn ON hosted_tasks(server_id, thread_id, turn_id);
      CREATE INDEX IF NOT EXISTS hosted_tasks_project ON hosted_tasks(server_id, json_extract(metadata, '$.projectId'));
      CREATE TABLE IF NOT EXISTS hosted_task_rounds (
        request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES hosted_tasks(id),
        round INTEGER NOT NULL, metadata TEXT NOT NULL, start_sequence INTEGER NOT NULL,
        status TEXT NOT NULL, thread_id TEXT, turn_id TEXT,
        UNIQUE(task_id, round)
      );
      CREATE TABLE IF NOT EXISTS hosted_task_events (
        task_id TEXT NOT NULL REFERENCES hosted_tasks(id),
        sequence INTEGER NOT NULL, type TEXT NOT NULL, detail TEXT NOT NULL,
        PRIMARY KEY(task_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS hosted_task_delivery_previews(
        token TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES hosted_tasks(id),digest TEXT NOT NULL,expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hosted_task_delivery_locks(
        task_id TEXT PRIMARY KEY REFERENCES hosted_tasks(id), fingerprint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hosted_task_item_snapshots (
        task_id TEXT NOT NULL REFERENCES hosted_tasks(id), turn_id TEXT NOT NULL,
        item_id TEXT NOT NULL, digest TEXT NOT NULL, sequence INTEGER NOT NULL,
        PRIMARY KEY(task_id,turn_id,item_id)
      );
      CREATE TABLE IF NOT EXISTS hosted_task_event_payloads (
        task_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        nonce BLOB NOT NULL, tag BLOB NOT NULL, ciphertext BLOB NOT NULL,
        PRIMARY KEY(task_id,sequence),
        FOREIGN KEY(task_id,sequence) REFERENCES hosted_task_events(task_id,sequence)
      );
      CREATE TABLE IF NOT EXISTS hosted_task_approvals (
        task_id TEXT NOT NULL REFERENCES hosted_tasks(id), turn_id TEXT NOT NULL,
        request_id TEXT NOT NULL, decision TEXT, operator TEXT, resolved INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(task_id, turn_id, request_id)
      );
    `)
    // Upgrade databases created by the first hosted-task patch without
    // discarding task identity or event history.
    db.exec('BEGIN IMMEDIATE')
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(hosted_tasks)').all().map(c => c.name))
      for (const definition of ['lease_owner TEXT', 'lease_generation INTEGER NOT NULL DEFAULT 0',
        'lease_until INTEGER', 'preparation_phase TEXT', 'preparation_review TEXT']) {
        if (!columns.has(definition.split(' ')[0])) db.exec('ALTER TABLE hosted_tasks ADD COLUMN ' + definition)
      }
      if (!columns.has('round')) {
        db.exec('ALTER TABLE hosted_tasks ADD COLUMN round INTEGER NOT NULL DEFAULT 1')
      }
      if (!db.prepare('PRAGMA table_info(hosted_task_approvals)').all().some(column => column.name === 'decided_at')) {
        db.exec('ALTER TABLE hosted_task_approvals ADD COLUMN decided_at INTEGER')
      }
      db.exec('INSERT OR IGNORE INTO hosted_task_rounds SELECT request_id,id,round,metadata,0,status,thread_id,turn_id FROM hosted_tasks')
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } catch (error) {
    secret?.fill(0)
    db.close()
    throw error
  }
  const select = db.prepare('SELECT * FROM hosted_tasks WHERE id = ?')
  const get = id => parse(select.get(str(id, 'task id')))
  const requireTask = id => {
    const task = get(id)
    if (!task) throw new Error('Unknown task')
    return task
  }
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const event = (id, type, detail = {}) => {
    db.prepare('UPDATE hosted_tasks SET sequence = sequence + 1 WHERE id = ?').run(id)
    const task = requireTask(id)
    db.prepare('INSERT INTO hosted_task_events VALUES (?, ?, ?, ?)').run(id, task.sequence, type, JSON.stringify(detail))
    return task
  }
  const transition = (task, next, type, options = {}) => {
    if (next !== 'preparing' && next !== 'cancelling' && ['preparing', 'cancelling'].includes(task.status)) {
      db.prepare('UPDATE hosted_tasks SET lease_owner=NULL, lease_until=NULL, preparation_phase=NULL, preparation_review=NULL WHERE id=?').run(task.id)
    }
    // IDs are set by the worker after an authoritative response, never guessed.
    db.prepare('UPDATE hosted_tasks SET status=?, thread_id=?, turn_id=?, connection=?, cancel_requested=? WHERE id=?')
      .run(next, options.threadId ?? task.threadId, options.turnId ?? task.turnId,
        options.connection ?? task.connection, Number(options.cancelRequested ?? task.cancelRequested), task.id)
    const updated = requireTask(task.id)
    db.prepare('UPDATE hosted_task_rounds SET status=?, thread_id=?, turn_id=? WHERE request_id=?')
      .run(updated.status, updated.threadId, updated.turnId, updated.requestId)
    return event(task.id, type, { status: next, round: updated.round })
  }
  const requireLease = (id, lease) => {
    const row = select.get(id)
    if (!row?.lease_owner || row.lease_owner !== lease?.owner || row.lease_generation !== lease.generation ||
        row.lease_until <= Date.now()) {
      throw Object.assign(new Error('Lost preparation lease'), { code: 'LEASE_LOST' })
    }
    return row
  }
  const requireState = (task, states) => {
    if (!states.includes(task.status)) throw new Error('Unexpected task state: ' + task.status)
  }
  const verifyTurn = (task, threadId, turnId) => {
    if (!task.threadId || task.threadId !== str(threadId, 'thread id') ||
        !task.turnId || task.turnId !== str(turnId, 'turn id')) throw new Error('Remote turn mismatch')
  }
  const ensureThreadAvailable = (task, threadId) => {
    const conflict = db.prepare('SELECT 1 FROM hosted_tasks WHERE server_id=? AND id<>? AND thread_id=? AND status IN (' + activeSql + ') LIMIT 1')
      .get(task.serverId, task.id, threadId, ...active)
    const delivering=db.prepare('SELECT 1 FROM hosted_task_delivery_locks locks JOIN hosted_tasks task ON locks.task_id=task.id WHERE task.server_id=? AND task.id<>? AND task.thread_id=? LIMIT 1').get(task.serverId,task.id,threadId)
    if (conflict||delivering) throw new Error('Remote thread is already assigned to another active task')
  }
  const startSequence = task => db.prepare('SELECT start_sequence FROM hosted_task_rounds WHERE request_id=?').get(task.requestId).start_sequence
  const roundForSequence = sequence => Number(db.prepare('SELECT round FROM hosted_task_rounds WHERE start_sequence<=? ORDER BY start_sequence DESC LIMIT 1').get(sequence)?.round || 0)
  const hasRoundEvent = (task, type) => Boolean(db.prepare(
    'SELECT 1 FROM hosted_task_events WHERE task_id=? AND type=? AND sequence>? LIMIT 1'
  ).get(task.id, type, startSequence(task)))
  const hasIntent = id => hasRoundEvent(requireTask(id), 'submissionIntent')
  const reviewPreparation = row => {
    const reason = row.preparation_phase || 'legacy'
    db.prepare('UPDATE hosted_tasks SET preparation_review=?, lease_owner=NULL, lease_until=NULL WHERE id=?').run(reason, row.id)
    return event(row.id, 'preparationReviewRequired', { reason })
  }
  const deliveryDigest = (task, expected, fingerprint, actor, selected, destination, message) => {
    if (expected?.requestId !== task.requestId || expected.round !== task.round) {
      throw new Error('Delivery preview expired or changed')
    }
    const { id, requestId, round } = task
    return createHmac('sha256', secret).update(JSON.stringify({
      id, requestId, round, fingerprint, actor, selected, destination, message,
    })).digest('hex')
  }
  // Use the latest delivery event as a compare-and-swap version. Other
  // events (e.g. late item snapshots) must not invalidate the attempt.
  function deliveryState(task) {
    // A task can have several rounds. The latest delivery event may belong to
    // an earlier round and must not describe the current one.
    const rows=db.prepare(`SELECT sequence FROM hosted_task_events WHERE task_id=? AND sequence>?
      AND type IN ('deliveryStarted','deliveryProgress','deliveryEnded') ORDER BY sequence DESC`)
      .all(task.id,startSequence(task))
    const row=rows.find(entry=>roundForSequence(entry.sequence)===task.round)
    if(!row)return null
    if(!row)return null
    const data=decodeEventPayload(task.id,row.sequence)
    return data && {...data,sequence:row.sequence}
  }
  function deliveryLock(id,fingerprint,sequence) {
    const row=db.prepare('SELECT fingerprint FROM hosted_task_delivery_locks WHERE task_id=?').get(id)
    if(!row||row.fingerprint!==fingerprint)throw new Error('Delivery lock mismatch')
    const task=requireTask(id)
    if(sequence!==undefined && deliveryState(task)?.sequence!==sequence)throw new Error('Delivery attempt changed')
    return task
  }
  const eventAad = (id, sequence) => Buffer.from(JSON.stringify(['dsh-hosted-item-v1',id,sequence]))
  function encodeEventPayload(id, sequence, payload) {
    if (!secret) throw new Error('Hosted event encryption key unavailable')
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm',secret,nonce)
    cipher.setAAD(eventAad(id,sequence))
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload),'utf8'),cipher.final()])
    db.prepare('INSERT INTO hosted_task_event_payloads VALUES (?,?,?,?,?)')
      .run(id,sequence,nonce,cipher.getAuthTag(),ciphertext)
  }
  function decodeEventPayload(id, sequence) {
    const row=db.prepare('SELECT nonce,tag,ciphertext FROM hosted_task_event_payloads WHERE task_id=? AND sequence=?').get(id,sequence)
    if (!row) return null
    if (!secret) throw new Error('Hosted event encryption key unavailable')
    try {
      const cipher=createDecipheriv('aes-256-gcm',secret,row.nonce)
      cipher.setAAD(eventAad(id,sequence));cipher.setAuthTag(row.tag)
      return JSON.parse(Buffer.concat([cipher.update(row.ciphertext),cipher.final()]).toString('utf8'))
    } catch { throw new Error('Hosted event payload cannot be authenticated') }
  }
  const approval = (task, requestId) => db.prepare(
    'SELECT * FROM hosted_task_approvals WHERE task_id=? AND turn_id=? AND request_id=?'
  ).get(task.id, task.turnId, str(requestId, 'approval id'))

  return {
    close: () => { try { db.close() } finally { secret?.fill(0) } },
    getTask: get,
    hasSubmissionIntent: hasIntent,
    getTaskByRequest(requestId) {
      return parse(db.prepare('SELECT task.* FROM hosted_tasks task JOIN hosted_task_rounds round ON task.id=round.task_id WHERE round.request_id=?').get(str(requestId, 'request id')))
    },
    listTasks(serverId, projectId) {
      if (projectId !== undefined) {
        return db.prepare("SELECT * FROM hosted_tasks WHERE server_id=? AND json_extract(metadata, '$.projectId')=? ORDER BY rowid")
          .all(str(serverId, 'server id'), str(projectId, 'project id')).map(parse)
      }
      return db.prepare('SELECT * FROM hosted_tasks WHERE server_id=? ORDER BY rowid')
        .all(str(serverId, 'server id')).map(parse)
    },
    listActiveTasks(serverId, threadId) {
      const query = 'SELECT * FROM hosted_tasks WHERE server_id=? AND status IN (' + activeSql + ')'
      const params = [str(serverId, 'server id'), ...active]
      if (threadId === undefined) return db.prepare(query + ' ORDER BY rowid').all(...params).map(parse)
      if (typeof threadId !== 'string' || !threadId) return []
      return db.prepare(query + ' AND thread_id=? ORDER BY rowid').all(...params, threadId).map(parse)
    },
    findTurnTask(serverId, threadId, turnId) {
      // Late item notifications can belong to a terminal task. Reject
      // ambiguous identities instead of picking the first matching row.
      if (typeof threadId !== 'string' || typeof turnId !== 'string') return null
      const matches = db.prepare('SELECT * FROM hosted_tasks WHERE server_id=? AND thread_id=? AND turn_id=? LIMIT 2')
        .all(str(serverId, 'server id'), threadId, turnId)
      return matches.length === 1 ? parse(matches[0]) : null
    },
    enqueue(requestId, input) {
      requestId = str(requestId, 'request id')
      const normalized = metadata(input)
      return transaction(() => {
        const prior = db.prepare('SELECT * FROM hosted_task_rounds WHERE request_id=?').get(requestId)
        const encoded = JSON.stringify(normalized)
        if (prior) {
          if (prior.metadata !== encoded) throw new Error('Conflicting task request id')
          return requireTask(prior.task_id)
        }
        const id = randomUUID()
        db.prepare('INSERT INTO hosted_tasks (id, request_id, server_id, metadata, status, thread_id) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, requestId, normalized.serverId, encoded, 'queued', normalized.threadId)
        db.prepare('INSERT INTO hosted_task_rounds VALUES (?,?,?,?,?,?,?,?)')
          .run(requestId,id,1,encoded,0,'queued',normalized.threadId,null)
        return event(id, 'queued', { status: 'queued', round: 1 })
      })
    },
    listRounds(id) {
      requireTask(id)
      return db.prepare('SELECT request_id,round,status,thread_id,turn_id FROM hosted_task_rounds WHERE task_id=? ORDER BY round')
        .all(id).map(row => ({ requestId: row.request_id, round: row.round, status: row.status,
          threadId: row.thread_id, turnId: row.turn_id }))
    },
    appendRound(id, requestId) {
      requestId = str(requestId, 'request id')
      return transaction(() => {
        const task = requireTask(id)
        const prior = db.prepare('SELECT task_id FROM hosted_task_rounds WHERE request_id=?').get(requestId)
        if (prior) {
          if (prior.task_id !== id) throw new Error('Conflicting task request id')
          return task
        }
        if (!terminal.has(task.status) || !task.threadId || db.prepare('SELECT 1 FROM hosted_task_delivery_locks WHERE task_id=?').get(id)) throw new Error('Existing task is not ready for a follow-up')
        const next = task.round + 1
        const row = select.get(id)
        db.prepare('DELETE FROM hosted_task_delivery_previews WHERE task_id=?').run(id)
        db.prepare('INSERT INTO hosted_task_rounds VALUES (?,?,?,?,?,?,?,?)')
          .run(requestId,id,next,row.metadata,task.sequence,'queued',task.threadId,null)
        db.prepare("UPDATE hosted_tasks SET request_id=?,round=?,status='queued',turn_id=NULL,connection='unknown',cancel_requested=0 WHERE id=?")
          .run(requestId,next,id)
        return event(id, 'roundQueued', { status:'queued', round:next })
      })
    },
    createDeliveryPreview(id, fingerprint, actor, selected, destination, message, expected) {
      if(!secret||!/^[a-f0-9]{64}$/.test(fingerprint||''))throw new Error('Invalid delivery fingerprint')
      return transaction(()=>{
        const task=requireTask(id)
        if(!terminal.has(task.status))throw new Error('Task is not terminal')
        const token=randomUUID()
        const digest=deliveryDigest(task,expected,fingerprint,actor,selected,destination,message)
        if(db.prepare('SELECT 1 FROM hosted_task_delivery_locks WHERE task_id=?').get(id))throw new Error('Task delivery already locked')
        db.prepare('DELETE FROM hosted_task_delivery_previews WHERE expires_at<?').run(Date.now())
        db.prepare('INSERT INTO hosted_task_delivery_previews VALUES (?,?,?,?)').run(token,id,digest,Date.now()+10*60*1000)
        return token
      })
    },
    consumeDeliveryPreview(id, token, fingerprint, actor, selected, destination, message, expected) {
      if(!secret||!/^[a-f0-9]{64}$/.test(fingerprint||''))throw new Error('Invalid delivery fingerprint')
      return transaction(()=>{
        const task=requireTask(id)
        if(!terminal.has(task.status))throw new Error('Task is not terminal')
        const row=db.prepare('SELECT task_id,digest,expires_at FROM hosted_task_delivery_previews WHERE token=?').get(str(token,'preview token'))
        const digest=deliveryDigest(task,expected,fingerprint,actor,selected,destination,message)
        if(!row||row.task_id!==id||row.digest!==digest||row.expires_at<Date.now())throw new Error('Delivery preview expired or changed')
        if(task.threadId)ensureThreadAvailable(task,task.threadId)
        if(db.prepare('SELECT 1 FROM hosted_task_delivery_locks WHERE task_id=?').get(id))throw new Error('Task delivery already locked')
        db.prepare('DELETE FROM hosted_task_delivery_previews WHERE token=?').run(token)
        db.prepare('INSERT INTO hosted_task_delivery_locks VALUES (?,?)').run(id,fingerprint)
        const started=event(id,'deliveryStarted',{round:task.round})
        encodeEventPayload(id,started.sequence,{phase:'started',actor,destination,fingerprint})
        return started
      })
    },
    deliveryState(id) {
      return transaction(()=>{
        const task=requireTask(id)
        const state=deliveryState(task)
        if(!state && db.prepare('SELECT 1 FROM hosted_task_delivery_locks WHERE task_id=?').get(id))return {phase:'legacy'}
        return state
      })
    },
    recordDelivery(id,fingerprint,sequence,phase,head) {
      return transaction(()=>{
        const task=deliveryLock(id,fingerprint,sequence)
        const prior=deliveryState(task)
        const next={started:['committing','committed'],committing:['committed'],committed:['pushing','pushed'],pushing:['pushed'],pushed:['creatingPR']}
        if(!next[prior.phase]?.includes(phase)||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)||
           (prior.head && prior.phase!=='committing' && prior.head!==head))throw new Error('Invalid delivery progress')
        const updated=event(id,'deliveryProgress',{round:task.round,phase})
        encodeEventPayload(id,updated.sequence,{actor:prior.actor,destination:prior.destination,fingerprint,phase,head})
        return updated.sequence
      })
    },
    beginDelivery(id,fingerprint) {
      if(!/^[a-f0-9]{64}$/.test(fingerprint||''))throw new Error('Invalid delivery fingerprint')
      return transaction(()=>{
        const task=requireTask(id)
        if(!terminal.has(task.status))throw new Error('Task is not terminal')
        if(task.threadId)ensureThreadAvailable(task,task.threadId)
        if(db.prepare('SELECT 1 FROM hosted_task_delivery_locks WHERE task_id=?').get(id))throw new Error('Task delivery already locked')
        db.prepare('INSERT INTO hosted_task_delivery_locks VALUES (?,?)').run(id,fingerprint)
        return event(id,'deliveryStarted',{round:task.round})
      })
    },
    hasDeliveryLock(id) {
      return Boolean(db.prepare('SELECT 1 FROM hosted_task_delivery_locks WHERE task_id=?').get(requireTask(id).id))
    },
    endDelivery(id,fingerprint,sequence,receipt) {
      return transaction(()=>{
        const task=deliveryLock(id,fingerprint,sequence)
        const prior=sequence===undefined?null:deliveryState(task)
        if(receipt && (!['pushed','creatingPR'].includes(prior?.phase)||receipt.head!==prior.head||
            receipt.branch!==task.branch||typeof receipt.url!=='string'||!receipt.url.startsWith('https://')))throw new Error('Delivery receipt mismatch')
        db.prepare('DELETE FROM hosted_task_delivery_locks WHERE task_id=?').run(id)
        const ended=event(id,'deliveryEnded',{round:task.round})
        if(receipt)encodeEventPayload(id,ended.sequence,{phase:'delivered',actor:prior.actor,receipt})
        return ended
      })
    },
    claimNext(serverId, limit) {
      serverId = str(serverId, 'server id')
      positive(limit, 'concurrency limit', 128)
      return transaction(() => {
        const { n } = db.prepare('SELECT count(*) AS n FROM hosted_tasks WHERE server_id=? AND status IN (' + activeSql + ')')
          .get(serverId, ...active)
        if (n >= limit) return null
        const row = db.prepare("SELECT queued.* FROM hosted_tasks queued JOIN hosted_task_rounds current ON current.request_id=queued.request_id WHERE queued.server_id=? AND queued.status='queued' AND NOT EXISTS (" +
          "SELECT 1 FROM hosted_tasks busy WHERE busy.server_id=queued.server_id AND busy.thread_id=queued.thread_id AND busy.status IN (" + activeSql + ")) AND NOT EXISTS ("+
          "SELECT 1 FROM hosted_task_delivery_locks locks JOIN hosted_tasks delivering ON delivering.id=locks.task_id WHERE delivering.server_id=queued.server_id AND delivering.thread_id=queued.thread_id) ORDER BY current.rowid LIMIT 1")
          .get(serverId, ...active)
        if (!row) return null
        const lease = { owner: randomUUID(), generation: row.lease_generation + 1 }
        db.prepare("UPDATE hosted_tasks SET lease_owner=?, lease_generation=?, lease_until=?, preparation_phase='claimed' WHERE id=?")
          .run(lease.owner, lease.generation, Date.now() + preparationLeaseMs, row.id)
        const task = transition(parse(row), 'preparing', 'claimed')
        // The round pins both workspace and environmentVersion. A follow-up
        // starts a fresh event range even when it reuses the same worktree.
        if (task.environmentVersion && hasRoundEvent(task, 'environmentPrepared')) {
          task.environmentPrepared = true
        }
        return { ...task, lease }
      })
    },
    renewPreparation(id, lease, phase) {
      return transaction(() => {
        const row = requireLease(id, lease)
        if (phase !== undefined) {
          if (row.cancel_requested) throw new Error('Preparation cancelled')
          if (phase === 'environmentPrepared') {
            const task = parse(row)
            if (row.preparation_phase !== 'environment' || !task.environmentVersion) {
              throw new Error('Unexpected environment checkpoint')
            }
            // Only the read-only connection step remains before the next
            // checkpoint. Commit this fact atomically with the completion.
            event(id, 'environmentPrepared', { round: task.round })
            phase = 'claimed'
          } else if (!['environment', 'thread', 'adapter'].includes(phase)) {
            throw new Error('Invalid preparation phase')
          }
        }
        db.prepare('UPDATE hosted_tasks SET lease_until=?, preparation_phase=? WHERE id=?')
          .run(Date.now() + preparationLeaseMs, phase ?? row.preparation_phase, id)
      })
    },
    recoverPreparation(id) {
      return transaction(() => {
        const task = requireTask(id)
        const row = select.get(id)
        if (!['preparing', 'cancelling'].includes(task.status) || task.turnId || hasIntent(id) ||
            task.preparationReview || row.lease_until > Date.now()) return task
        // Only the read-only prefix of preparation is safe to repeat.
        if (row.lease_owner && row.lease_until && row.preparation_phase === 'claimed') {
          return task.cancelRequested
            ? transition(task, 'cancelled', 'cancelledBeforeSubmission')
            : transition(task, 'queued', 'preparationLeaseExpired')
        }
        return reviewPreparation(row)
      })
    },
    // Persist before sending turn/start. A crash here MUST NOT replay a prompt.
    submissionIntent(id, threadId, lease) {
      return transaction(() => {
        const task = requireTask(id)
        requireState(task, ['preparing'])
        requireLease(id, lease)
        threadId = str(threadId, 'thread id')
        if (task.threadId && task.threadId !== threadId) throw new Error('Remote thread mismatch')
        ensureThreadAvailable(task, threadId)
        return transition(task, 'submitting', 'submissionIntent', { threadId })
      })
    },
    // Called only from the exact turn/start acknowledgement (or a verified
    // authoritative reconciliation of that request). No automatic replay.
    acknowledge(id, threadId, turnId, expectedRequestId) {
      return transaction(() => {
        const task = requireTask(id)
        if(expectedRequestId!==undefined&&task.requestId!==expectedRequestId)throw new Error('Remote request round mismatch')
        threadId = str(threadId, 'thread id')
        turnId = str(turnId, 'turn id')
        if (task.threadId !== threadId || (task.turnId && task.turnId !== turnId)) throw new Error('Remote turn mismatch')
        if (task.turnId === turnId && ['running', 'waitingApproval', 'cancelling'].includes(task.status)) return task
        requireState(task, ['submitting', 'unconfirmed', 'cancelling'])
        if (!hasIntent(id)) throw new Error('Missing submission intent')
        const pending = db.prepare('SELECT 1 FROM hosted_task_approvals WHERE task_id=? AND turn_id=? AND resolved=0 LIMIT 1')
          .get(id, turnId)
        return transition(task, task.cancelRequested ? 'cancelling' : pending ? 'waitingApproval' : 'running', 'acknowledged',
          { turnId, connection: 'connected' })
      })
    },
    connectionLost(id,expectedRequestId) {
      return transaction(() => {
        const task = requireTask(id)
        if(expectedRequestId!==undefined&&task.requestId!==expectedRequestId)return task
        requireState(task, ['submitting', 'running', 'waitingApproval', 'unconfirmed', 'cancelling'])
        if (task.connection === 'disconnected' && task.status === 'unconfirmed') return task
        return transition(task, 'unconfirmed', 'connectionLost', { connection: 'disconnected' })
      })
    },
    // Reconnect for an already acknowledged turn, after checking thread/read.
    // An unknown turn id is NOT sufficient evidence for adoption here.
    reconcileActive(id, threadId, turnId) {
      return transaction(() => {
        const task = requireTask(id)
        verifyTurn(task, threadId, turnId)
        requireState(task, ['running', 'waitingApproval', 'unconfirmed', 'cancelling'])
        const pending = db.prepare('SELECT 1 FROM hosted_task_approvals WHERE task_id=? AND turn_id=? AND resolved=0 LIMIT 1')
          .get(id, turnId)
        const next = task.cancelRequested ? 'cancelling' : pending ? 'waitingApproval' : 'running'
        if (task.status === next && task.connection === 'connected') return task
        return transition(task, next, 'reconciled', { connection: 'connected' })
      })
    },
    requestCancel(id) {
      return transaction(() => {
        const task = requireTask(id)
        if (terminal.has(task.status) || task.cancelRequested) return task
        if (task.status === 'queued') return transition(task, 'cancelled', 'cancelledBeforeClaim', { cancelRequested: true })
        requireState(task, active)
        return transition(task, 'cancelling', 'cancelRequested', { cancelRequested: true })
      })
    },
    // Persist the interrupt intent before delivery. Concurrent callers never
    // both send it. A lost reply requires reconciliation, not automatic replay.
    beginInterrupt(id) {
      return transaction(() => {
        const task = requireTask(id)
        if (!task.cancelRequested || !task.turnId || terminal.has(task.status)) return false
        const prior = db.prepare("SELECT 1 FROM hosted_task_events WHERE task_id=? AND type='interruptIntent' AND sequence>? LIMIT 1").get(id, startSequence(task))
        if (prior) return false
        event(id, 'interruptIntent', { status: task.status })
        return true
      })
    },
    listApprovals(id) {
      const task = requireTask(id)
      return db.prepare('SELECT request_id, decision, operator, resolved, decided_at FROM hosted_task_approvals WHERE task_id=? AND turn_id=? ORDER BY rowid')
        .all(id, task.turnId).map(row => ({ requestId: row.request_id, decision: row.decision,
          operator: row.operator, resolved: Boolean(row.resolved), decidedAt: row.decided_at }))
    },
    // Only a known pre-submission connection failure may safely requeue.
    // No turn/start intent (and no ambiguous thread mutation) may exist.
    requeueBeforeSubmission(id, lease) {
      return transaction(() => {
        const task = requireTask(id)
        requireState(task, ['preparing'])
        const row = requireLease(id, lease)
        if (hasIntent(id) || task.turnId || task.cancelRequested) throw new Error('Cannot safely requeue task')
        if (row.preparation_phase !== 'claimed') return reviewPreparation(row)
        return transition(task, 'queued', 'preSubmissionConnectionUnavailable', { connection: 'disconnected' })
      })
    },
    // A worker may confirm no submission was attempted ONLY before intent.
    finishPreparation(id, status, lease) {
      return transaction(() => {
        const task = requireTask(id)
        requireState(task, ['preparing', 'cancelling'])
        requireLease(id, lease)
        if (hasIntent(id) || task.turnId || !['failed', 'cancelled'].includes(status)) throw new Error('Cannot confirm pre-submission terminal state')
        if (status === 'cancelled' && !task.cancelRequested) throw new Error('Cancellation was not requested')
        return transition(task, status, 'preparationEnded')
      })
    },
    // Only an authoritative terminal update for the recorded turn frees a slot.
    finishTurn(id, threadId, turnId, status) {
      if (!terminal.has(status)) throw new Error('Invalid terminal state')
      return transaction(() => {
        const task = requireTask(id)
        verifyTurn(task, threadId, turnId)
        if (terminal.has(task.status)) {
          if (task.status !== status) throw new Error('Conflicting terminal state')
          return task
        }
        requireState(task, ['running', 'waitingApproval', 'unconfirmed', 'cancelling'])
        return transition(task, status, 'turnEnded', { connection: 'connected' })
      })
    },
    approvalRequested(id, threadId, turnId, requestId) {
      return transaction(() => {
        const task = requireTask(id)
        verifyTurn(task, threadId, turnId)
        requireState(task, ['running', 'waitingApproval', 'unconfirmed', 'cancelling'])
        if (approval(task, requestId)) return task
        db.prepare('INSERT INTO hosted_task_approvals(task_id, turn_id, request_id) VALUES (?,?,?)')
          .run(id, turnId, requestId)
        return transition(task, task.cancelRequested ? 'cancelling' : task.connection === 'disconnected' ? 'unconfirmed' : 'waitingApproval', 'approvalRequested')
      })
    },
    // Record the human decision before delivery. The same decision is returned
    // idempotently; callers must not blindly resend after connection loss.
    recordApprovalDecision(id, requestId, decision, operator) {
      if (!['allowOnce', 'deny'].includes(decision)) throw new Error('Unsupported approval decision')
      operator = str(operator, 'operator')
      return transaction(() => {
        const task = requireTask(id)
        requireState(task, ['waitingApproval', 'unconfirmed', 'cancelling'])
        const row = approval(task, requestId)
        if (!row || row.resolved) throw new Error('Approval unavailable')
        if (row.decision) {
          if (row.decision !== decision || row.operator !== operator) throw new Error('Conflicting approval decision')
          return { recorded: false }
        }
        db.prepare('UPDATE hosted_task_approvals SET decision=?, operator=?, decided_at=? WHERE task_id=? AND turn_id=? AND request_id=?')
          .run(decision, operator, Date.now(), id, task.turnId, requestId)
        event(id, 'approvalDecisionRecorded', { requestId, decision })
        return { recorded: true }
      })
    },
    // Only the app-server acknowledgement/resolved notification closes it.
    resolveApproval(id, threadId, turnId, requestId) {
      return transaction(() => {
        const task = requireTask(id)
        verifyTurn(task, threadId, turnId)
        const row = approval(task, requestId)
        if (!row) throw new Error('Unknown approval')
        if (row.resolved) return task
        requireState(task, ['waitingApproval', 'unconfirmed', 'cancelling'])
        db.prepare('UPDATE hosted_task_approvals SET resolved=1 WHERE task_id=? AND turn_id=? AND request_id=?')
          .run(id, turnId, requestId)
        const pending = db.prepare('SELECT 1 FROM hosted_task_approvals WHERE task_id=? AND turn_id=? AND resolved=0 LIMIT 1')
          .get(id, turnId)
        const next = task.cancelRequested ? 'cancelling' : task.connection === 'disconnected' ? 'unconfirmed' : pending ? 'waitingApproval' : 'running'
        return transition(task, next, 'approvalResolved')
      })
    },
    // The transport only supplies sanitized canonical item snapshots here,
    // never raw tool arguments/stdout, environment variables or credentials.
    // Re-reading the same item after reconnect is idempotent; a changed
    // canonical snapshot receives a new durable sequence.
    recordItemSnapshot(id,threadId,turnId,item) {
      return transaction(()=>{
        const task=requireTask(id)
        verifyTurn(task,threadId,turnId)
        if (!secret) throw new Error('Hosted event encryption key unavailable')
        if (!item || typeof item!=='object' || Array.isArray(item) ||
            Object.keys(item).some(k=>!['itemId','type','status','text'].includes(k))) throw new Error('Invalid hosted item snapshot')
        const itemId=str(item.itemId,'item id'),type=str(item.type,'item type')
        const status=str(item.status,'item status',true)
        if (item.text != null && (typeof item.text!=='string' || type!=='agentMessage' || item.text.length>100000)) throw new Error('Invalid hosted item text')
        const payload={itemId,type,status,text:item.text??null}
        // HMAC-like digest keyed by an encryption secret prevents a plaintext
        // content hash of short sensitive text from being stored.
        const digest=createHmac('sha256',secret).update(JSON.stringify(payload)).digest('hex')
        const old=db.prepare('SELECT digest,sequence FROM hosted_task_item_snapshots WHERE task_id=? AND turn_id=? AND item_id=?').get(id,turnId,itemId)
        if(old?.digest===digest) return {recorded:false}
        if (old) {
          const prior=decodeEventPayload(id,old.sequence)
          if (['completed','failed','interrupted'].includes(prior?.status) && status==='started') return {recorded:false}
        }
        const updated=event(id,'remoteItemSnapshot',{round:task.round,turnId,itemId,itemType:type,status})
        encodeEventPayload(id,updated.sequence,payload)
        db.prepare('INSERT INTO hosted_task_item_snapshots VALUES(?,?,?,?,?) ON CONFLICT(task_id,turn_id,item_id) DO UPDATE SET digest=excluded.digest,sequence=excluded.sequence')
          .run(id,turnId,itemId,digest,updated.sequence)
        return {recorded:true,sequence:updated.sequence}
      })
    },
    // Cursor is advanced by the client AFTER durable consumption; no destructive
    // read and no secret-bearing tool logs in this metadata stream.
    eventsAfter(id, cursor = 0, limit = 100) {
      requireTask(id)
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid cursor')
      positive(limit, 'event page limit', 1000)
      return db.prepare('SELECT sequence, type, detail FROM hosted_task_events WHERE task_id=? AND sequence>? ORDER BY sequence LIMIT ?')
        .all(id, cursor, limit).map(row => ({ sequence: row.sequence, type: row.type, ...JSON.parse(row.detail), ...(row.type==='remoteItemSnapshot' ? { item:decodeEventPayload(id,row.sequence) } : {}) }))
    },
  }
}
