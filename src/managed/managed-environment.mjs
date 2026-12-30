// Administrator-owned profiles live outside the task checkout. A submitted
// prompt and repository contents cannot choose a command or increase access.
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve, relative } from 'node:path'
import { credentialId,stepCredential } from './managed-credentials.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const invalid = () => { throw new Error('Invalid managed environment profile') }

export function projectProfile(dir, project) {
  const path = join(dir,'environments.json')
  if (!existsSync(path)) return null
  const config = JSON.parse(readFileSync(path,'utf8'))
  if (config.schema !== 1 || !Array.isArray(config.projects)) invalid()
  const matches = config.projects.filter(p => {
    if (typeof p?.project !== 'string' || !isAbsolute(p.project)) invalid()
    return !relative(p.project,project)
  })
  if (!matches.length) return null
  const p = matches[0]
  const keys = ['project','version','runtime','network','trustedHost','setup','test','lockfiles','timeoutMs','credentials']
  if (matches.length !== 1 || Object.keys(p).some(key=>!keys.includes(key)) ||
      typeof p.version !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(p.version) ||
      typeof p.runtime !== 'string') invalid()
  const host = /^node@\d+\.\d+\.\d+$/.test(p.runtime)
  if (host) {
    if (p.trustedHost !== true || p.runtime !== 'node@'+process.versions.node || p.network !== 'host') invalid()
  } else if (!/^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/.test(p.runtime) ||
      !['none','setup-only'].includes(p.network) || p.trustedHost) invalid()
  if (!p.setup && !p.test) invalid()
  if (p.credentials!==undefined) {
    if (!p.credentials || typeof p.credentials!=='object' || Array.isArray(p.credentials) ||
        !Object.keys(p.credentials).length) invalid()
    for (const [stage,ref] of Object.entries(p.credentials)) {
      if (!['setup','test'].includes(stage) || !p[stage]) invalid()
      try { credentialId(p.project,stage,ref) } catch { invalid() }
    }
  }
  for (const cmd of [p.setup,p.test]) {
    if (cmd === undefined) continue
    if (!Array.isArray(cmd) || !cmd[0] || cmd.some(value=>typeof value !== 'string' || value.includes('\0')) ||
        (host && cmd[0] !== 'node')) invalid()
  }
  if (p.timeoutMs !== undefined && (!Number.isInteger(p.timeoutMs) || p.timeoutMs < 100 || p.timeoutMs > 3600000)) invalid()
  if (!Array.isArray(p.lockfiles) || p.lockfiles.length > 32 || p.lockfiles.some(file =>
    typeof file !== 'string' || !/^[a-zA-Z0-9_.@+-]+(?:\/[a-zA-Z0-9_.@+-]+)*$/.test(file) ||
    file.split('/').some(part => ['.','..','.git'].includes(part.toLowerCase())))) invalid()
  return { ...p, host, digest:digest(JSON.stringify(p)) }
}

export function environmentKey(job,profile) {
  if (job.sandbox === 'read-only' && (profile.host || profile.setup)) throw new Error('Read-only task cannot run writable steps')
  const locks = profile.lockfiles.map(name=>{
    const file = join(job.cwd,name)
    if (!lstatSync(file).isFile() || relative(realpathSync(job.cwd),realpathSync(file)) !== relative(job.cwd,file)) invalid()
    return [name,digest(readFileSync(file))]
  })
  return digest(JSON.stringify([resolve(job.project),process.platform,process.arch,profile.runtime,profile.digest,locks]))
}

export function prepareEnvironment(dir, job, pinned) {
  const profile = projectProfile(dir,job.project)
  if (profile?.digest !== pinned) throw new Error('Environment changed after submission')
  if (!profile) return null
  const key = environmentKey(job,profile)
  const cache = join(dir,'cache',key)
  mkdirSync(cache,{ recursive:true,mode:0o700 })
  if (!lstatSync(cache).isDirectory() || realpathSync(cache) !== join(realpathSync(dir),'cache',key)) invalid()
  const marker = join(cache,'.dsh-ready')
  return { dir, profile, cache, marker, summary:{
    version:profile.version, runtime:profile.runtime, network:profile.network,
    key, warm:existsSync(marker), config:profile.digest,
  } }
}

export function stepCommand(environment,job,stage) {
  const {profile,cache} = environment
  const [binary,...args] = profile[stage]
  if (profile.host) {
    const env = { DSH_TASK_CACHE:cache, npm_config_cache:cache, CI:'true' }
    for (const name of ['PATH','SystemRoot','WINDIR','PATHEXT','TMPDIR','TEMP','TMP','LANG']) {
      if (process.env[name]) env[name] = process.env[name]
    }
    return { binary:process.execPath,args,env }
  }
  const network = stage === 'setup' && profile.network === 'setup-only' ? 'bridge' : 'none'
  const user = process.getuid?.() || 1000
  const group = process.getgid?.() || 1000
  const mount = (source,destination,ro) => {
    if (/[,"\r\n]/.test(source) || !isAbsolute(source)) invalid()
    return 'type=bind,src='+source+',dst='+destination+(ro?',readonly':'')
  }
  const name = 'dsh-'+job.id+'-'+stage
  return { binary:'docker',name,args:[
    'run',...(profile.credentials?.[stage]?['-i']:[]),'--rm','--pull=never','--name',name,'--network',network,'--read-only',
    '--user',user+':'+group,'--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=256',
    '--tmpfs','/tmp:rw,nosuid,nodev,size=512m','--workdir','/workspace',
    '--mount',mount(job.cwd,'/workspace',stage==='test'),
    '--mount',mount(cache,'/cache',stage==='test'),
    '--env','CI=true','--env','HOME=/tmp','--env','DSH_TASK_CACHE=/cache','--env','npm_config_cache=/cache',
    '--entrypoint',binary,profile.runtime,...args,
  ] }
}

export async function runStep(environment,job,stage,signal) {
  const started = Date.now()
  const spec = stepCommand(environment,job,stage)
  if (signal.aborted) return { status:'cancelled',elapsed:0 }
  const ref=environment.profile.credentials?.[stage]
  let input
  if (ref) {
    try {
      input=await stepCredential(environment.dir,job.project,stage,ref,signal)
      const current=prepareEnvironment(environment.dir,job,environment.profile.digest)
      if (current.summary.key!==environment.summary.key || signal.aborted) {
        input.fill(0)
        return {status:signal.aborted?'cancelled':'inputsChanged',elapsed:Date.now()-started}
      }
    } catch {
      input?.fill(0)
      return {status:signal.aborted?'cancelled':'credentialUnavailable',elapsed:Date.now()-started}
    }
  }
  const result = await new Promise(resolveStep=>{
    const child = spawn(spec.binary,spec.args,{
      cwd:spec.name ? environment.cache : job.cwd, env:spec.env, stdio:input?['pipe','ignore','ignore']:'ignore', windowsHide:true, detached:process.platform!=='win32',
    })
    let stopped, timer
    if (input) {
      child.stdin.on('error',()=>{ stopped ||= 'failed' })
      child.stdin.end(input,()=>input.fill(0))
    }
    function stop(reason) {
      if (stopped) return
      stopped = reason
      if (spec.name) {
        const killer = spawn('docker',['kill',spec.name],{ stdio:'ignore',windowsHide:true,timeout:10000 })
        killer.on('error',()=>{})
      } else if (child.pid && process.platform==='win32') {
        const killer = spawn(join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{ stdio:'ignore',windowsHide:true })
        killer.on('error',()=>child.kill())
        killer.on('close',code=>{ if (code) child.kill() })
      } else if (child.pid) {
        try { process.kill(-child.pid,'SIGKILL') } catch { child.kill() }
      }
    }
    const abort = () => stop('cancelled')
    signal.addEventListener('abort',abort,{once:true})
    timer = setTimeout(()=>stop('timeout'),environment.profile.timeoutMs || 600000)
    child.on('error',()=>{ stopped ||= 'failed' })
    child.once('close',code=>{
      signal.removeEventListener('abort',abort)
      clearTimeout(timer)
      resolveStep({ status:stopped || (code===0?'passed':'failed'),code,elapsed:Date.now()-started })
    })
  }).finally(()=>input?.fill(0))
  if (stage==='setup' && result.status==='passed' && !existsSync(environment.marker)) {
    try { writeFileSync(environment.marker,'1',{ flag:'wx',mode:0o600 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  return result
}
