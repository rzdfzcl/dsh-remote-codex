// Optional loopback service. Only the remote account owner can issue grants
// from the CLI. No administrative operations are exposed over HTTP.
import { createServer } from 'node:http'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openQueue } from './managed-queue.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const roles = new Set(['viewer','approver','operator'])
const idPattern = /^[a-f0-9-]{36}$/
const error = (status,message) => Object.assign(new Error(message),{ status })

export function accessStore(queue) {
  const { db } = queue
  db.exec(`
    CREATE TABLE IF NOT EXISTS access_grants (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, actor TEXT NOT NULL,
      role TEXT NOT NULL, project TEXT NOT NULL, taskId TEXT,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, revoked INTEGER
    );
    CREATE TABLE IF NOT EXISTS access_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, grantId TEXT NOT NULL,
      action TEXT NOT NULL, job TEXT, outcome TEXT NOT NULL
    );
  `)
  function audit(grant,action,job,outcome) {
    db.prepare('INSERT INTO access_audit(at,grantId,action,job,outcome) VALUES(?,?,?,?,?)')
      .run(Date.now(),grant.id,action,job || null,outcome)
  }
  function issue({ actor,role,project,taskId=null,hours=8 }) {
    if (typeof actor!=='string' || !/^[a-zA-Z0-9_.@-]{1,80}$/.test(actor) || !roles.has(role) ||
        typeof project!=='string' || !isAbsolute(project) || !Number.isSafeInteger(hours) || hours<1 || hours>168) {
      throw new Error('Expected a named actor, viewer/approver/operator role, absolute project path and 1–168 hours.')
    }
    if (taskId!==null && !db.prepare('SELECT 1 FROM worktrees WHERE project=? AND taskId=?').get(project,taskId)) {
      throw new Error('Task unavailable')
    }
    const key = randomBytes(32).toString('base64url')
    const id = randomUUID()
    const created = Date.now(), expires = created+hours*3600000
    queue.atomic(()=>{
      db.prepare('INSERT INTO access_grants(id,digest,actor,role,project,taskId,created,expires) VALUES(?,?,?,?,?,?,?,?)')
        .run(id,hash(key),actor,role,project,taskId,created,expires)
      audit({id},'issue',null,'ok')
    })
    return { id,actor,role,project,taskId,expires,key }
  }
  function revoke(id) {
    queue.atomic(()=>{
      if (!db.prepare('UPDATE access_grants SET revoked=? WHERE id=? AND revoked IS NULL').run(Date.now(),id).changes) {
        throw new Error('Grant unavailable')
      }
      audit({id},'revoke',null,'ok')
    })
  }
  function authorize(key) {
    const grant = db.prepare('SELECT id,actor,role,project,taskId,expires FROM access_grants WHERE digest=? AND revoked IS NULL AND expires>?')
      .get(hash(key),Date.now())
    if (!grant || !roles.has(grant.role)) throw error(401,'Access expired or unavailable')
    return grant
  }
  function command(key,op,body) {
    if (!['overview','read','answer','cancel'].includes(op)) throw error(404,'Unknown action')
    if (!body || Array.isArray(body) || typeof body!=='object') throw error(400,'Invalid input')
    const { id,after,before,token,decision } = body
    const allowed = { overview:['before'],read:['id','after'],answer:['id','token','decision'],cancel:['id'] }
    if (op!=='overview' && (typeof id!=='string' || !idPattern.test(id))) throw error(400,'Invalid job')
    if (op==='answer' && (typeof token!=='string' || !idPattern.test(token) ||
        !['accept','decline','cancel'].includes(decision))) throw error(400,'Invalid decision')
    let grant
    try {
      const result = queue.command({ op,id,after,before,token,decision },()=>{
        grant = authorize(key)
        if (Object.keys(body).some(field=>!allowed[op].includes(field))) throw error(403,'Access denied')
        if (op==='answer' && decision==='cancel' && grant.role!=='operator') throw error(403,'Access denied')
        // Roll back this receipt with the action if the queue rejects it.
        if (op==='answer' || op==='cancel') audit(grant,op,id,'ok')
        return grant
      })
      if (op==='answer' || op==='cancel') {
        return { ok:true }
      }
      // Do not expose remote filesystem paths, login configuration, raw
      // prompts, or command details to readers.
      const safe = row => {
        const { id,taskId,branch,base,phase,cancel,created,updated,pending,position,progress } = row
        return { id,taskId,branch,base,phase,cancel,created,updated,pending,position,progress }
      }
      const identity = { actor:grant.actor,role:grant.role,expires:grant.expires }
      if (op==='overview') return { ...result,rows:result.rows.map(safe),identity }
      const approvals = result.approvals.map(a=>({
        token:a.token,method:a.method,command:a.command,reason:a.reason,expiresAt:a.expiresAt,
        choices:a.choices.filter(choice=>choice!=='cancel' || grant.role==='operator'),
      }))
      return { ...result,job:safe(result.job),approvals,identity }
    } catch (reason) {
      if (grant) audit(grant,op,op==='overview'?null:id,'denied')
      if (reason.status) throw reason
      if (reason.message==='Approval unavailable') throw error(409,'Approval unavailable')
      throw error(403,'Access denied')
    }
  }
  return { issue,revoke,command }
}

export function accessServer(queue) {
  const {command} = accessStore(queue)
  const html = readFileSync(new URL('./managed-console.html',import.meta.url),'utf8')
  return createServer({requestTimeout:10000,headersTimeout:10000},async (req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Frame-Options','DENY')
    const respond = (status,value)=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
      res.end(JSON.stringify(value))
    }
    try {
      const host = req.headers.host
      if (!/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host) ||
          (req.headers.origin && req.headers.origin!=='http://'+host) ||
          (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site']))) {
        throw error(403,'Local origin required')
      }
      if (req.method==='GET' && req.url==='/') {
        const nonce = randomBytes(18).toString('base64')
        res.setHeader('Content-Security-Policy',"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'")
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
        res.end(html.replaceAll('NONCE_PLACEHOLDER',nonce))
        return
      }
      const match = /^\/api\/(overview|read|answer|cancel)$/.exec(req.url)
      if (req.method!=='POST' || !match) throw error(404,'Not found')
      const auth = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')
      if (!auth) throw error(401,'Access required')
      if (req.headers['content-type']?.split(';')[0]!=='application/json') throw error(415,'JSON required')
      let input=''
      req.setEncoding('utf8')
      for await (const part of req) {
        input+=part
        if (input.length>8192) throw error(413,'Request too large')
      }
      let body
      try { body=JSON.parse(input) } catch { throw error(400,'Invalid JSON') }
      respond(200,command(auth[1],match[1],body))
    } catch (reason) {
      respond(reason.status || 500,{ error:reason.status ? reason.message : 'Request failed' })
    }
  })
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  const queue=openQueue()
  const access=accessStore(queue)
  const [op,...args] = process.argv.slice(2)
  let server
  try {
    if (op==='serve') {
      const port=Number(args[0] || 17891)
      if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('Invalid port')
      server=accessServer(queue)
      server.listen(port,'127.0.0.1',()=>console.log('Task console on 127.0.0.1:'+port))
      server.once('close',()=>queue.db.close())
      const stop=()=>server.close()
      process.once('SIGINT',stop)
      process.once('SIGTERM',stop)
    } else if (op==='grant') {
      const [actor,role,project,scope,hours='8']=args
      if (!scope) throw new Error('Specify a task ID or the literal project to grant project-wide access.')
      console.log(JSON.stringify(access.issue({ actor,role,project,taskId:scope==='project'?null:scope,hours:Number(hours) })))
    } else if (op==='revoke') access.revoke(args[0])
    else if (op==='list') console.log(JSON.stringify(queue.db.prepare('SELECT id,actor,role,project,taskId,expires,revoked FROM access_grants ORDER BY created DESC').all()))
    else if (op==='audit') console.log(JSON.stringify(queue.db.prepare('SELECT a.*,g.actor FROM access_audit a JOIN access_grants g ON g.id=a.grantId ORDER BY seq DESC LIMIT 100').all()))
    else throw new Error('Expected serve, grant, revoke, list or audit')
  } catch (reason) {
    console.error(reason.message)
    process.exitCode=1
  } finally { if (!server) queue.db.close() }
}
