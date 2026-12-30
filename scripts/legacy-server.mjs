import { execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openHostedAppServerConnection } from '../src/remote/remote-projects.js'
import { FIRST_PORT, inspectServers, retireIdleServer, retirementGuard } from '../src/remote/persistent-server.js'
import { reconcileHistory, saveHandoff } from '../src/remote/legacy-handoff.js'
import evidence from '../src/remote/server-evidence.cjs'

const [mode, id, endpoint, stamp] = process.argv.slice(2)
const pid = Number(id), port = Number(endpoint)
if (process.platform !== 'win32' || !['audit','adopt','handoff','watch'].includes(mode) ||
    !Number.isSafeInteger(pid) || pid <= 1 || !Number.isInteger(port) ||
    port < FIRST_PORT || port >= FIRST_PORT + 16 || !/^[1-9]\d{17}$/.test(stamp)) {
  throw new Error('Expected audit|adopt|handoff|watch PID PORT UTC_CREATION_TICKS on Windows')
}
const server = { pid, port, stamp, legacy: true }
const folder = join(homedir(), '.dsh-remote-codex', 'app-servers')
const receipt = join(folder, port + '.' + stamp + '.adopted')
const home = evidence.defaultHome()
const local = { isWindows: true }
const run = (_, command, options) => new Promise(resolve => {
  const [name, ...args] = command.split(' ')
  const exe = name === 'node' ? process.execPath : 'powershell.exe'
  const child = execFile(exe, args, { windowsHide: true, timeout: options.timeoutMs },
    (error, stdout) => resolve({ exitCode: error ? 1 : 0, stdout }))
  child.stdin.on('error', () => {})
  child.stdin.end(options.input)
})
const proof = readFileSync(new URL('../src/remote/legacy-proof.ps1', import.meta.url), 'utf8')
let sshClients = 0
async function identity(admit) {
  const script = ['$serverId=' + pid, '$stamp=' + stamp, '$port=' + port, '$admit=$' + admit, proof].join('\n')
  const result = await run(local, 'powershell -NoProfile -NonInteractive -EncodedCommand ' +
    Buffer.from(script, 'utf16le').toString('base64'), { timeoutMs: 15000 })
  if (result.exitCode) throw new Error('Could not verify WMI process, account and listener')
  if (result.stdout.trim() === 'GONE') return null
  const count = result.stdout.trim().match(/^VERIFIED (\d+) (\d+)$/)
  if (!count) throw new Error('Invalid process verification')
  sshClients = Number(count[2])
  return Number(count[1])
}
const observe = (_, options) => openHostedAppServerConnection(port, options)
const expected = () => pid + ' ' + stamp + ' ' + evidence.startupEvidence(home,pid,stamp)
async function handoff(record, source, changed) {
  if (record !== readFileSync(receipt,'utf8') || await identity(false) === null) throw new Error('Source changed')
  const current = () => inspectServers(local,'codex',0,run,true)
  const to = await current()
  if (!to.stamp || !to.retired.some(s => s.legacy && s.pid === pid && s.port === port && s.stamp === stamp)) {
    throw new Error('Missing adopted source or managed replacement')
  }
  const target = await openHostedAppServerConnection(to.port,{clientName:'dsh-retirement-observer'})
  try {
    const inventory = () => evidence.migrationInventory(home,record.split(' ')[2])
    const proof = await reconcileHistory({source,target,from:server,to,home,inventory,changed})
    const last = await current()
    if (changed() || last.pid !== to.pid || last.port !== to.port || last.stamp !== to.stamp ||
        last.version !== to.version || readFileSync(receipt,'utf8') !== record) throw new Error('Generation changed')
    saveHandoff(receipt+'.handoff.json',proof)
    return proof
  } finally { target.close() }
}
const summarize = proof => ({
  target:proof.target, threads:proof.threads.length, transient:proof.transient.length,
  turns:proof.threads.reduce((n,t) => n+t.turns.length,0), writers:proof.threads.filter(t=>t.writer).length,
  goals:proof.threads.filter(t=>t.goal).map(t=>({status:t.goal.status, lastTurn:t.turns.at(-1)?.[1]})),
})
const report = status => {
  const line = JSON.stringify({ time:new Date().toISOString(), pid, port, sshClients, ...status })
  console.log(line)
  if (mode === 'watch') writeFileSync(receipt + '.status', line + '\n')
}

if (mode === 'handoff') {
  const record = expected()
  if (await identity(false) === null) throw new Error('Source exited')
  let activity = false
  const mark = () => { activity = true }
  const source = await observe(local,{clientName:'dsh-retirement-observer',onClose:mark,onObservedRequest:mark,
    onNotification:m=>{ if (/^(thread|turn|item|serverRequest)\//.test(m.method)) mark() }})
  try { report({mode,...summarize(await handoff(record,source,()=>activity))}) }
  finally { source.close() }
} else if (mode !== 'watch') {
  const clients = await identity(true)
  if (clients === null) throw new Error('Generation has exited')
  const record = expected()
  const connection = await observe(local, {clientName:'dsh-retirement-observer'})
  try {
    const diagnostics = await connection.request('server/diagnostics', {})
    if (diagnostics.process.id !== pid || resolve(connection.codexHome) !== home) throw new Error('Identity changed')
    const threads = await connection.request('thread/loaded/list', {limit:1})
    const goals = evidence.goalSummary(home,pid,true)
    if (mode === 'adopt') {
      if (await identity(false) === null) throw new Error('Process exited during registration')
      mkdirSync(folder,{recursive:true})
      if (!existsSync(receipt)) writeFileSync(receipt, record, {flag:'wx',mode:0o600})
      if (readFileSync(receipt,'utf8') !== record) throw new Error('Conflicting receipt')
    }
    report({mode, clients, loaded: Boolean(threads.data.length || threads.nextCursor), goals, gauges:diagnostics.gauges})
  } finally { connection.close() }
} else {
  const record = readFileSync(receipt,'utf8')
  if (record !== expected()) throw new Error('No matching legacy receipt')
  for (;;) {
    if (readFileSync(receipt,'utf8') !== record) break
    try {
      const clients = await identity(false)
      if (clients === null) { report({state:'exited'}); break }
      const goals = evidence.goalSummary(home,pid,true)
      let source
      const connect = async (t,options) => (source = await observe(t,options))
      let first
      const guard = (t,s,peer,unused,actualHome,valid) =>
        retirementGuard(t,s,peer,run,actualHome,valid,async () => {
          const proof = await handoff(record,source,()=>false)
          if (peer && !isDeepStrictEqual(first,proof)) throw new Error('Handoff changed during grace')
          first = proof
          return proof
        })
      if (clients) report({state:'protected',clients,goals,reason:sshClients ? 'ssh-connected' : 'connected'})
      else if (await retireIdleServer(local,server,connect,{guard})) {
        report({state:'retired'})
        break
      } else report({state:'deferred'})
    } catch { report({state:'unverified'}) }
    await delay(60000)
  }
}
