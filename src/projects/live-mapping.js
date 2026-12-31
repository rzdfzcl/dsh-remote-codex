import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join, dirname, resolve, win32, posix } from 'node:path'
import { mkdirSync, readFileSync, readdirSync, realpathSync, lstatSync, writeFileSync, unlinkSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createSshAuth, ensureHostKey, sshArguments, runSshCollect, posixQuote } from '../remote/remote-ssh.js'
import { resolveRemoteHome } from '../remote/remote-home.js'
import { serveMappedFiles } from './mapped-sftp.js'
import { mappingAccess } from './mapping-access.js'
import { projectPathKey, windowsDrivePath } from './project-path.js'

const active=new Map()
const pending=new Set()
const home=()=>resolve(process.env.DSH_HOME || join(homedir(),'.dsh'))
const key=path=>projectPathKey(resolve(path))
const file=root=>join(home(),'remote-codex','mappings',createHash('sha256').update(key(root)).digest('hex')+'.json')
const endpoint=s=>JSON.stringify([s.host,s.port||22,s.username||''])
const ps=script=>'powershell -NoProfile -NonInteractive -EncodedCommand '+Buffer.from(script,'utf16le').toString('base64')
const psPath=p=>"[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+Buffer.from(p).toString('base64')+"'))"

export function readMapping(root){
  if(!root)return
  try {
    const m=JSON.parse(readFileSync(file(root),'utf8'))
    if(key(root)!==key(m.root)||!m.id||!m.serverId||!m.remotePath)throw new Error('Invalid workspace mapping.')
    return m
  }catch(e){if(e.code!=='ENOENT')throw e}
}

// Grants are independent of sidebar visibility. An archived or deleted
// workspace must not leave the owner without a way to revoke access.
export function listMappings(){
  const directory=dirname(file(home()))
  let entries
  try{entries=readdirSync(directory)}catch(e){if(e.code==='ENOENT')return [];throw e}
  const result=[]
  for(const name of entries){
    if(!/^[a-f0-9]{64}\.json$/.test(name))continue
    const path=join(directory,name)
    const m=JSON.parse(readFileSync(path,'utf8'))
    if(m.root && file(m.root)===path && m.id)result.push(m)
  }
  return result
}

function folderId(root){
  const s=lstatSync(root,{bigint:true})
  if(!s.isDirectory()||key(realpathSync(root))!==key(root))throw new Error('Mapped folder unavailable.')
  return String(s.dev)+':'+s.ino
}

// The desktop request carries only a path. Match the complete, unique SSHFS
// mount before translating it, even when the host and remote use different OSes.
export function mappedRevealPath(path, workspaceRoot) {
  if (typeof path !== 'string' || !/\.dsh-map-/i.test(path)) return path
  const input = windowsDrivePath(path)
  const mappings = workspaceRoot ? [readMapping(workspaceRoot)] : listMappings()
  for (const mapping of mappings) {
    if (!mapping) continue
    if (typeof mapping.remotePath !== 'string' || !mapping.remotePath) continue
    const mount = mapping.remotePath.replaceAll('\\', '/')
    const windows = /^[a-z]:\//i.test(mount)
    const prefix = input.slice(0, mount.length)
    if (windows ? prefix.toLowerCase() !== mount.toLowerCase() : prefix !== mount) continue
    if (input.length !== mount.length && input[mount.length] !== '/') continue
    const parts = input.slice(mount.length).split('/').filter(Boolean)
    if (parts.some(part => part === '..' || part.includes(':')) || folderId(mapping.root) !== mapping.identity) {
      throw new Error('Invalid mapped file location')
    }
    const local = join(mapping.root, ...parts)
    const actual = key(realpathSync(local))
    const root = key(mapping.root)
    if (actual !== root && !actual.startsWith(root + '/')) throw new Error('Outside mapped workspace')
    return local
  }
  return path
}

export function mappingCommands(m,windows){
  const path=windows?win32:posix
  const mount=path.dirname(m.remotePath)
  const proof=path.join(mount,'proof')
  if(windows){
    // Use native inherited handles. PowerShell pipelines transcode binary SFTP.
    if(!/^[a-z]:\\/i.test(mount))throw new Error('SSHFS-Win requires an absolute drive path.')
    const cygwin='/cygdrive/'+mount[0].toLowerCase()+mount.slice(2).replaceAll('\\','/')
    return {
      start:ps([
        "$ErrorActionPreference='Stop'",
        "$ProgressPreference='SilentlyContinue'",
        '$mount='+psPath(mount),
        '$cygwin='+psPath(cygwin),
        "$exe=Join-Path $env:ProgramFiles 'SSHFS-Win\\bin\\sshfs.exe'",
        'if (!(Test-Path -LiteralPath $exe)) { throw "Install WinFsp and SSHFS-Win" }',
        'if (Test-Path -LiteralPath $mount) { throw "Mount path already occupied" }',
        '$info=New-Object Diagnostics.ProcessStartInfo',
        '$info.FileName=$exe',
        '$info.UseShellExecute=$false',
        // Map SFTP ownership to the mounting Windows account. Otherwise WinFsp
        // can deny access to the owner-only virtual root and proof before OPEN.
        '$info.Arguments=\' -f -o slave,uid=-1,gid=-1,cache=no,sshfs_sync localhost:/ "\'+$cygwin+\'"\'',
        '$child=[Diagnostics.Process]::Start($info)',
        '$child.WaitForExit();exit $child.ExitCode',
      ].join('\n')),
      probe:ps("$ErrorActionPreference='Stop';$p="+psPath(proof)+";try{[IO.File]::ReadAllText($p)}catch{[Console]::Error.WriteLine($_.Exception.GetBaseException().GetType().Name);exit 1}"),
    }
  }
  return {
    start:`set -eu
command -v sshfs >/dev/null || { echo "Install sshfs and FUSE on the server" >&2; exit 1; }
p=${posixQuote(mount)}
umask 077
if [ ! -e "$p" ]; then mkdir -m 700 -- "$p"; fi
[ ! -L "$p" ] && [ -d "$p" ] && [ "$(stat -c %u "$p")" = "$(id -u)" ] || exit 1
exec sshfs -f -o slave,auto_unmount,dir_cache=no,direct_io,sshfs_sync,attr_timeout=0,entry_timeout=0,negative_timeout=0 localhost:/ "$p"`,
    probe:`cat -- ${posixQuote(proof)}`,
  }
}

async function startTransport(target,m,signal,proof,authorized){
  const commands=mappingCommands(m,target.isWindows)
  await ensureHostKey(target)
  const auth=await createSshAuth(target)
  try{
    signal.throwIfAborted()
    const child=spawn(target.sshBinary||'ssh',['-T','-o','ServerAliveInterval=10','-o','ServerAliveCountMax=3',
      ...sshArguments(target,commands.start)],{env:auth.env,windowsHide:true,stdio:'pipe'})
    let detail='',receivedData=false
    child.stdout.once('readable',()=>{receivedData=true})
    child.stderr.on('data',b=>{detail=(detail+b).slice(-500)})
    const close=()=>{child.stdin.destroy();child.stdout.destroy();child.kill();void auth.cleanup()}
    signal.addEventListener('abort',close,{once:true})
    const done=new Promise(resolve=>{
      child.once('error',e=>resolve(e))
      child.once('close',()=>resolve(new Error('SSHFS disconnected. '+detail.trim())))
      child.stdin.on('error',resolve)
      serveMappedFiles(child.stdout,child.stdin,{...m,access:mappingAccess(m),proof,signal,authorized}).catch(resolve)
    })
    let probeError=''
    const diagnostic=()=>receivedData ? probeError||detail.trim() :
      'No SFTP response from the SSHFS command. Check the SSH client and remote SSHFS startup. '+detail.trim()
    return {done,diagnostic,probe:async()=>{
      const r=await runSshCollect(target,commands.probe,{signal,timeoutMs:6000})
      if(r.exitCode===0 && r.stdout.trim()===proof)return true
      probeError=r.exitCode===0?'Mount verification token mismatch':r.stderr.trim().slice(-500)||`Probe exited with code ${r.exitCode}`
      return false
    }}
  }catch(e){await auth.cleanup();throw e}
}

function stop(state,error=new Error('Local mapping disconnected.')){
  if(active.get(state.id)===state)active.delete(state.id)
  state.controller.abort(error)
}

export function stopMappings(){
  for(const state of active.values())stop(state)
}

export function reconcileMappingServers(servers){
  for(const state of active.values()){
    if(!servers.some(s=>s.id===state.serverId && endpoint(s)===state.endpoint))stop(state)
  }
}

export function mappingOnline(id){return !!active.get(id)?.ready}

export async function connectMapping(server,target,m,start=startTransport){
  if(!pending.has(key(m.root)) && readMapping(m.root)?.id!==m.id)throw new Error('Mapping revoked.')
  // Legacy mapping files have no access field and keep full access; an
  // unreadable stored value degrades to read-only before the transport starts.
  m={...m,access:mappingAccess(m)}
  let identity
  try{identity=folderId(m.root)}catch{}
  if(m.endpoint!==endpoint(server)||m.serverId!==server.id||identity!==m.identity){
    const old=active.get(m.id)
    if(old)stop(old)
    throw new Error('Mapped folder or server changed. Disconnect and authorize again.')
  }
  const existing=active.get(m.id)
  if(existing){
    await existing.readyPromise
    if(!await existing.probe().catch(()=>false)){
      stop(existing)
      throw new Error('Local mapping unavailable. Reconnect before continuing.')
    }
    return existing.controller.signal
  }
  const state={id:m.id,serverId:m.serverId,endpoint:m.endpoint,controller:new AbortController()}
  active.set(m.id,state)
  const {signal}=state.controller
  let diagnostic
  const timer=setTimeout(()=>{
    const detail=diagnostic?.() || 'Check the remote SSHFS installation and mount permissions.'
    stop(state,new Error('SSHFS mount timed out. '+detail))
  },30000)
  state.readyPromise=(async()=>{
    const transport=await start(target,m,signal,randomUUID(),()=>state.ready && !signal.aborted)
    diagnostic=transport.diagnostic
    state.probe=transport.probe
    transport.done.then(error=>stop(state,error),error=>stop(state,error))
    do{
      await delay(350,null,{signal})
      if(await state.probe()){
        signal.throwIfAborted()
        state.ready=true
        return
      }
    }while(!signal.aborted)
  })()
  try{
    await state.readyPromise
    signal.throwIfAborted()
    return signal
  }catch(e){
    stop(state,e)
    throw signal.reason
  }finally{clearTimeout(timer)}
}

export async function registerMapping(server,target,root,register,start,run,access){
  const dir=key(root),stateRoot=key(home())
  if(dir===stateRoot||dir.startsWith(stateRoot+'/')||stateRoot.startsWith(dir+'/')||
      dir===key(homedir())||dir===key(tmpdir())||key(tmpdir()).startsWith(dir+'/')){
    throw new Error('Choose a project folder outside the DSH data directory.')
  }
  if(pending.has(dir)||readMapping(root))throw new Error('Folder already mapped. Disconnect it first.')
  const id=randomUUID()
  const rootPath=value=>/^[A-Za-z]:[\\/]/.test(value)?win32:posix
  const validRoot=value=>{
    const text=typeof value==='string'?value.trim():''
    return Boolean(text)&&rootPath(text).isAbsolute(text)&&!/["\r\n]/.test(text)
  }
  let mountRoot=[server.remotePath,target.remotePath]
    .map(value=>typeof value==='string'?value.trim():'')
    .find(validRoot)||''
  if(!mountRoot){
    const home=await resolveRemoteHome(target,run)
    if(home&&validRoot(home.path)){
      target={...target,remotePath:home.path,isWindows:home.isWindows}
      mountRoot=home.path.trim()
    }
  }
  if(!mountRoot)throw Object.assign(new Error(
    'Could not resolve a valid SSH mount root from the remote home directory. Check the SSH connection and retry.',
  ),{code:'REMOTE_HOME_REQUIRED'})
  const path=rootPath(mountRoot)
  target={...target,isWindows:path===win32}
  const effectiveAccess=mappingAccess({access})
  const m={id,root,identity:folderId(root),serverId:server.id,endpoint:endpoint(server),
    remotePath:path.join(mountRoot,'.dsh-map-'+id,'workspace'),access:effectiveAccess}
  pending.add(dir)
  try{
    const signal=await connectMapping(server,target,m,start)
    signal.throwIfAborted()
    mkdirSync(dirname(file(root)),{recursive:true,mode:0o700})
    writeFileSync(file(root),JSON.stringify(m),{flag:'wx',mode:0o600})
    try{
      const result=await register()
      signal.throwIfAborted()
      return result
    }catch(e){unlinkSync(file(root));throw e}
  }catch(e){
    if(active.has(id))stop(active.get(id))
    throw e
  }finally{pending.delete(dir)}
}

export function removeMapping(root,id){
  const m=readMapping(root)
  if(!m||m.id!==id||pending.has(key(root)))throw new Error('Mapping changed.')
  if(active.has(id))stop(active.get(id))
  unlinkSync(file(root))
}
