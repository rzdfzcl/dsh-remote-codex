// Loopback-only JSON API for an authenticated SSH-forwarded hosted service.
// Authentication is injected by the host (no hard-coded tokens or credential
// storage). Host API performs a second project/task authorization check.
import { createServer } from 'node:http'

const MAX_BODY = 2 * 1024 * 1024 + 4096
const valid = value => typeof value === 'string' && value !== '.' && value !== '..' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
const json = (res, status, body) => {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(body))
}
function integer(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value == null) return fallback
  if (!/^\d+$/.test(value)) throw new Error('Invalid query')
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n > max) throw new Error('Invalid query')
  return n
}
async function readBody(req) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim()
  if (type !== 'application/json') throw new Error('JSON body required')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('Request too large')
    chunks.push(chunk)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new Error('Invalid JSON') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid JSON')
  return body
}
const fields = (body, allowed) => {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new Error('Unexpected body fields')
}

export async function startHostedTaskHttp({ api, authenticate, port = 0 }) {
  if (!api || typeof authenticate !== 'function' || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('Authenticated hosted API and valid loopback port are required')
  }
  const server = createServer(async (req, res) => {
    // Never accept direct web-origin requests. DSH connects through its host
    // backend and a loopback-only SSH tunnel.
    if (req.headers.origin || !/^Bearer [^\s]{1,4096}$/.test(req.headers.authorization || '')) {
      json(res, 401, { ok: false, error: 'Authentication required' })
      return
    }
    let identity
    try { identity = await authenticate(req.headers.authorization.slice(7)) }
    catch { identity = null }
    if (!identity) { json(res, 401, { ok: false, error: 'Authentication required' }); return }
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new Error('Invalid request path')
      const url = new URL(req.url, 'http://127.0.0.1')
      const parts = url.pathname.split('/').slice(1).map(part => decodeURIComponent(part))
      if (parts[0] !== 'v1' || parts[1] !== 'projects' || !valid(parts[2]) ||
          !['tasks','settings'].includes(parts[3]) || parts.length > 8) {
        json(res, 404, { ok: false, error: 'Not found' }); return
      }
      const project = parts[2], id = parts[4], method = req.method, operation = parts[5]
      let result
      if(parts[3]==='settings'){
        if(parts.length!==4||method!=='GET'){json(res,404,{ok:false,error:'Not found'});return}
        result=await api.settings(identity,project)
      }
      else if (parts.length === 4 && method === 'GET') result = await api.list(identity, project)
      else if (parts.length === 4 && method === 'POST') {
        const body = await readBody(req)
        fields(body, ['requestId', 'payload'])
        result = await api.enqueue(identity, project, body.requestId, body.payload)
      } else if (valid(id) && parts.length === 5 && method === 'GET') result = await api.read(identity, project, id)
      else if (valid(id) && parts.length === 6 && operation === 'events' && method === 'GET') {
        result = await api.events(identity, project, id, integer(url.searchParams.get('cursor'), 0), integer(url.searchParams.get('limit'), 100, 1000))
      } else if (valid(id) && parts.length === 6 && operation === 'rounds' && method === 'GET') {
        result = await api.rounds(identity, project, id)
      } else if (valid(id) && parts.length === 6 && operation === 'continue' && method === 'POST') {
        const body = await readBody(req)
        fields(body, ['requestId','payload'])
        result = await api.continueTask(identity, project, id, body.requestId, body.payload)
      } else if (valid(id) && parts.length===6 && operation==='changes' && method==='POST'){
        const body=await readBody(req);fields(body,['path'])
        result=await api.changes(identity,project,id,body.path)
      } else if (valid(id) && parts.length===6 && operation==='delivery-preview' && method==='POST'){
        const body=await readBody(req);fields(body,['paths','message'])
        result=await api.previewDelivery(identity,project,id,body.paths,body.message)
      } else if (valid(id) && parts.length===6 && operation==='delivery-confirm' && method==='POST'){
        const body=await readBody(req);fields(body,['confirmed','previewToken','fingerprint','selected','destination','message'])
        result=await api.confirmDelivery(identity,project,id,body)
      } else if (valid(id) && parts.length === 6 && operation === 'cancel' && method === 'POST') {
        const body = await readBody(req)
        fields(body, [])
        result = await api.cancel(identity, project, id)
      } else if (valid(id) && parts.length === 6 && operation === 'approvals' && method === 'GET') {
        result = await api.approvals(identity, project, id)
      } else if (valid(id) && parts.length === 8 && operation === 'approvals' && valid(parts[6]) &&
                 parts[7] === 'decision' && method === 'POST') {
        const body = await readBody(req)
        fields(body, ['decision'])
        result = await api.decideApproval(identity, project, id, parts[6], body.decision)
      } else { json(res, 404, { ok: false, error: 'Not found' }); return }
      json(res, 200, { ok: true, result })
    } catch (error) {
      // Do not return arbitrary exception messages: transport errors can
      // contain prompts, paths, credentials or command output.
      const message = String(error?.message || '')
      if (/Task access denied|Task unavailable/.test(message)) json(res, 403, { ok: false, error: 'Task unavailable' })
      else if (/Request too large/.test(message)) json(res, 413, { ok: false, error: 'Request too large' })
      else if (/Invalid |Unexpected |Unsupported |JSON body|Conflicting |Approval no longer|not verified/.test(message)) {
        json(res, 400, { ok: false, error: 'Invalid or conflicting request' })
      } else json(res, 500, { ok: false, error: 'Hosted operation failed' })
    }
  })
  server.requestTimeout = 30000
  server.headersTimeout = 10000
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  return {
    port: server.address().port,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}
