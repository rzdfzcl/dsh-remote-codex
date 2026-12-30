// Actual DSH plugin glue for the verified owner-only Connection Fetch API.
// Disabled unless the operator explicitly provides a hosted bindings file.
// No generic web-server route, no default credentials, no automatic setup.
import { createRequire } from 'node:module'
import { dirname, join, isAbsolute, win32, posix } from 'node:path'
import { readFileSync } from 'node:fs'
import { readCodexWorkspaceMeta } from '../../server/server-config.js'
import { resolveRemoteTarget } from '../../remote/remote-context.js'
import { createHostedDshProxy } from './hosted-dsh-proxy.js'
import { registerHostedDshConnection } from './hosted-dsh-registration.js'

const OWNER = Object.freeze({ kind: 'verified-dsh-owner' })
function exactRemotePath(a,b){
  if(typeof a!=='string'||typeof b!=='string')return false
  const windows=/^[A-Za-z]:[\\/]/.test(b)||b.startsWith('\\\\')
  return windows?win32.normalize(a).toLowerCase()===win32.normalize(b).toLowerCase():posix.normalize(a)===posix.normalize(b)
}
const valid = value => typeof value === 'string' && value.trim() && value.length <= 1024
export function verifiedConnectionVersion() {
  // Published @deepseek-ai/dsh-client-connection@0.4.0-rc.2 has an exact
  // route owner-principal gate (rpc-host's fetch implementation). Refuse
  // unknown builds until their gate has also been verified.
  const callers = [import.meta.url]
  if (isAbsolute(process.argv[1] || '')) callers.push(process.argv[1])
  for (const caller of callers) {
    try {
      const entry = createRequire(caller).resolve('@deepseek-ai/dsh-client-connection')
      const pkg = JSON.parse(readFileSync(join(dirname(entry),'..','package.json'),'utf8'))
      if(pkg.name==='@deepseek-ai/dsh-client-connection')return pkg.version
    } catch {}
  }
  return null
}
function readBindings(path) {
  if(!isAbsolute(path))throw new Error('Hosted binding file must be absolute')
  const bytes=readFileSync(path)
  if(bytes.length>256*1024)throw new Error('Hosted binding file too large')
  return JSON.parse(bytes.toString('utf8'))
}
function normalizeBindings(config) {
  if(config?.schemaVersion!==1||!Array.isArray(config.bindings)||config.bindings.length>100)throw new Error('Invalid hosted bindings')
  const map=new Map()
  for(const binding of config.bindings){
    if(!binding||typeof binding!=='object'||Object.keys(binding).some(k=>!['workspaceId','serverId','remotePath','projectId','remotePort','tokenRef'].includes(k))||
       !valid(binding.workspaceId)||map.has(binding.workspaceId)||!valid(binding.serverId)||!valid(binding.remotePath)||
       !valid(binding.projectId)||!Number.isSafeInteger(binding.remotePort)||binding.remotePort<1||binding.remotePort>65535||
       !/^[A-Z_][A-Z0-9_]{0,127}$/.test(binding.tokenRef||''))throw new Error('Invalid hosted binding')
    map.set(binding.workspaceId,{...binding})
  }
  return map
}

export function installConfiguredHostedDsh(ctx,{
  configPath=process.env.DSH_REMOTE_CODEX_HOSTED_BINDINGS,
  version=verifiedConnectionVersion,
  loadBindings=readBindings,
  readMeta=readCodexWorkspaceMeta,
  resolveTarget=resolveRemoteTarget,
  readSecret=ref=>process.env[ref],
  createProxy=createHostedDshProxy,
}={}){
  if(!configPath)return false
  if(version()!=='0.4.0-rc.2'){
    ctx.logger?.warn?.('remote-codex: hosted tasks disabled; owner-only Connection protocol version not verified')
    return false
  }
  let bindings
  try{bindings=normalizeBindings(loadBindings(configPath))}
  catch{
    ctx.logger?.warn?.('remote-codex: hosted tasks disabled; invalid operator bindings')
    return false
  }
  ctx.inject(['connection','workspaceRegistry'],inner=>{
    const connection=inner.get('connection'),registry=inner.get('workspaceRegistry')
    if(typeof connection?.fetch?.register!=='function'||typeof registry?.get!=='function')return
    const resolveWorkspace=id=>{
      const binding=bindings.get(id),workspace=registry.get(id)
      if(!binding||!workspace)return null
      const cwd=registry.environments?.mainDirectory?.(workspace.defaultEnvironmentId)
      const meta=readMeta(cwd)
      if(!meta||meta.mapping||meta.serverId!==binding.serverId||!exactRemotePath(meta.remotePath,binding.remotePath))return null
      return {binding,cwd}
    }
    inner.effect(()=>{
      const proxy=createProxy({
        authorizeWorkspace(identity,{workspaceId}){return identity===OWNER&&!!resolveWorkspace(workspaceId)},
        async resolveBinding(identity,workspaceId){
          if(identity!==OWNER)return null
          const found=resolveWorkspace(workspaceId)
          if(!found)return null
          const target=await resolveTarget(ctx,{sessionCwd:found.cwd})
          if (target?.serverId!==found.binding.serverId || !exactRemotePath(target.remotePath,found.binding.remotePath) ||
              resolveWorkspace(workspaceId)?.cwd!==found.cwd) return null
          const token=await readSecret(found.binding.tokenRef)
          return {...found.binding,target,token}
        },
      })
      const disposeProxy=registerHostedDshConnection(connection,proxy,()=>OWNER)
      const disposeList=connection.fetch.register({
        path:'/api/dsh-remote-codex/hosted-bindings',methods:['GET'],requestBody:'buffered',
        async fetch(){
          return Response.json({ok:true,bindings:[...bindings.values()].filter(b=>resolveWorkspace(b.workspaceId))
            .map(b=>({workspaceId:b.workspaceId,projectId:b.projectId}))},{headers:{'cache-control':'no-store'}})
        },
      })
      return async()=>{await Promise.allSettled([disposeProxy?.(),disposeList?.(),proxy.close()])}
    },'remote-codex: owner-only hosted task connection')
  })
  return true
}
