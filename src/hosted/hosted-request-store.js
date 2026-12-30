// Encrypted, scoped input storage for the hosted service. The 32-byte key must
// be supplied by the trusted remote host credential service, never generated
// into project config or logged. The queue stores only the request identifier.
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const identifier = (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid ' + label)
  }
  return value
}
function scopeOf(data) {
  return { serverId: identifier(data?.serverId, 'server id'), projectId: identifier(data?.projectId, 'project id') }
}
function payloadOf(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).some(k => !['input', 'model', 'effort'].includes(k)) ||
      !Array.isArray(data.input) || !data.input.length || data.input.length > 100) throw new Error('Invalid hosted request payload')
  const input = data.input.map(item => {
    if (item?.type === 'text' && typeof item.text === 'string' && Object.keys(item).every(k => ['type', 'text'].includes(k))) {
      return { type: 'text', text: item.text }
    }
    if (item?.type === 'localImage' && typeof item.path === 'string' && Object.keys(item).every(k => ['type', 'path'].includes(k))) {
      return { type: 'localImage', path: identifier(item.path, 'attachment path') }
    }
    throw new Error('Unsupported hosted request input')
  })
  const value = { input, model: data.model == null ? null : identifier(data.model, 'model'),
    effort: data.effort == null ? null : identifier(data.effort, 'effort') }
  const bytes = Buffer.from(JSON.stringify(value))
  if (bytes.length > 2 * 1024 * 1024) throw new Error('Hosted request exceeds input size limit')
  return bytes
}
const aad = (id, scope) => Buffer.from(JSON.stringify(['dsh-hosted-request-v1', id, scope.serverId, scope.projectId]))

export function openHostedRequestStore(path, key) {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('A 32-byte host encryption key is required')
  const secret = Buffer.from(key)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    if (process.platform !== 'win32') chmodSync(path, 0o600)
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS hosted_requests(
        request_id TEXT PRIMARY KEY, server_id TEXT NOT NULL, project_id TEXT NOT NULL,
        nonce BLOB NOT NULL, tag BLOB NOT NULL, ciphertext BLOB NOT NULL
      );
    `)
  } catch (error) {
    secret.fill(0)
    db.close()
    throw error
  }
  const lookup = db.prepare('SELECT * FROM hosted_requests WHERE request_id=?')
  const verify = (row, scope) => {
    if (!row || row.server_id !== scope.serverId || row.project_id !== scope.projectId) throw new Error('Hosted request unavailable')
  }
  const decrypt = (row, id, scope) => {
    verify(row, scope)
    try {
      const cipher = createDecipheriv('aes-256-gcm', secret, row.nonce)
      cipher.setAAD(aad(id, scope))
      cipher.setAuthTag(row.tag)
      return Buffer.concat([cipher.update(row.ciphertext), cipher.final()])
    } catch {
      throw new Error('Hosted request cannot be authenticated')
    }
  }
  return {
    close() { try { db.close() } finally { secret.fill(0) } },
    put(requestId, scope, payload) {
      requestId = identifier(requestId, 'request id')
      scope = scopeOf(scope)
      const bytes = payloadOf(payload)
      db.exec('BEGIN IMMEDIATE')
      try {
        const existing = lookup.get(requestId)
        if (existing) {
          const before = decrypt(existing, requestId, scope)
          const same = before.length === bytes.length && timingSafeEqual(before, bytes)
          before.fill(0)
          if (!same) throw new Error('Conflicting hosted request id')
          db.exec('COMMIT')
          return { stored: false }
        }
        const nonce = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', secret, nonce)
        cipher.setAAD(aad(requestId, scope))
        const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()])
        db.prepare('INSERT INTO hosted_requests VALUES(?,?,?,?,?,?)')
          .run(requestId, scope.serverId, scope.projectId, nonce, cipher.getAuthTag(), encrypted)
        db.exec('COMMIT')
        return { stored: true }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      } finally {
        bytes.fill(0)
      }
    },
    load(requestId, task) {
      requestId = identifier(requestId, 'request id')
      if (task?.requestId !== requestId) throw new Error('Hosted request unavailable')
      const scope = scopeOf(task)
      const bytes = decrypt(lookup.get(requestId), requestId, scope)
      try { return { requestId, ...JSON.parse(bytes.toString('utf8')) } }
      finally { bytes.fill(0) }
    },
  }
}

// Persist the authenticated payload before exposing the queue entry. If the
// second write fails or the process crashes, there may be an inert orphan
// payload, but no queued task with missing input. Retry the same requestId.
export function enqueueHostedRequest(taskStore, requestStore, requestId, task, payload) {
  requestStore.put(requestId, task, payload)
  return taskStore.enqueue(requestId, task)
}
