// Optional operator-configured local Docker runner for hosted setup and tests.
// It never downloads images, forwards credentials, uses a remote Docker host
// or weakens permissions. The configured image must already exist by digest.
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { isAbsolute,posix } from 'node:path'
import { localGitEnvironment } from './hosted-delivery.js'

const runtimeCommands={node:['node','--version'],npm:['npm','--version'],python:['python','--version'],
  python3:['python3','--version'],java:['java','-version'],go:['go','version'],rustc:['rustc','--version']}
function mountPath(path){
  if(typeof path!=='string'||!isAbsolute(path)||/[\x00-\x1f,"]/g.test(path))throw new Error('Unsafe Docker mount path')
  return path
}
function localEndpoint(host){
  if(process.platform==='win32')return host==='npipe:////./pipe/docker_engine'
  return typeof host==='string'&&host.startsWith('unix:///')&&!/[\x00-\x1f]/.test(host)
}
export function runDockerCli(args,{timeoutMs=600000}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn('docker',args,{shell:false,windowsHide:true,env:localGitEnvironment(),stdio:['ignore','pipe','pipe']})
    let stdout='',stderr='',finished=false
    const done=(error,result)=>{if(finished)return;finished=true;clearTimeout(timer);error?reject(error):resolve(result)}
    const timer=setTimeout(()=>{try{child.kill()}catch{};done(new Error('Container setup command timed out'))},timeoutMs)
    child.stdout.on('data',chunk=>{stdout=(stdout+chunk.toString('utf8')).slice(-65536)})
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString('utf8')).slice(-65536)})
    child.on('error',()=>done(new Error('Local Docker unavailable')))
    child.on('close',code=>done(null,{exitCode:code,stdout,stderr}))
  })
}

export async function createDockerEnvironmentRunner({
  image,configDir,uid=1000,gid=1000,
  dockerHost=process.platform==='win32'?'npipe:////./pipe/docker_engine':'unix:///var/run/docker.sock',
  run=runDockerCli,
}){
  if(typeof image!=='string'||!/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image))throw new Error('Pinned trusted container image digest required')
  mountPath(configDir)
  if(!Number.isSafeInteger(uid)||uid<1||!Number.isSafeInteger(gid)||gid<1||!localEndpoint(dockerHost))throw new Error('Local non-root container configuration required')
  await mkdir(configDir,{recursive:true,mode:0o700})
  const prefix=['--host',dockerHost,'--config',configDir]
  async function command(args){return run([...prefix,...args])}
  const inspect=await command(['image','inspect','--format','{{json .}}',image])
  if(inspect?.exitCode!==0)throw new Error('Pinned container image not installed')
  let descriptor
  try{descriptor=JSON.parse(inspect.stdout)}catch{throw new Error('Container image metadata unavailable')}
  if(!Array.isArray(descriptor.RepoDigests)||!descriptor.RepoDigests.includes(image)||descriptor.Os!=='linux'||
     typeof descriptor.Architecture!=='string')throw new Error('Pinned Linux container image identity not verified')
  const base=network=>['run','--rm','--pull=never','--network',network==='allow'?'bridge':'none',
    '--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user',uid+':'+gid,
    '--pids-limit','256','--tmpfs','/tmp:rw,nosuid,nodev','--env','CI=1']
  return {
    networkIsolation:true,workspaceIsolation:true,
    async probeRuntime(name){
      const argv=runtimeCommands[name]
      if(!argv)throw new Error('Unsupported container runtime probe')
      const result=await command([...base('deny'),image,...argv])
      if(result?.exitCode!==0)throw new Error('Container runtime probe failed')
      const version=(String(result.stdout||'')+' '+String(result.stderr||'')).match(/(?:^|[^a-zA-Z0-9])v?(\d+\.\d+(?:\.\d+)?(?:[-+][a-zA-Z0-9.]+)?)(?:$|[^a-zA-Z0-9])/)?.[1]
      if(!version)throw new Error('Container runtime version unavailable')
      return {platform:descriptor.Os,arch:descriptor.Architecture,version}
    },
    async run({argv,cwd,network,caches,phase}){
      if(!Array.isArray(argv)||!argv.length||argv.some(arg=>typeof arg!=='string'||arg.includes('\0'))||
          !['allow','deny'].includes(network)||!['setup','test'].includes(phase)||(phase==='test'&&network!=='deny'))throw new Error('Invalid isolated environment execution')
      const args=base(network)
      args.push('--mount','type=bind,source='+mountPath(cwd)+',target=/workspace','--workdir','/workspace')
      for(const cache of caches||[]){
        if(typeof cache.path!=='string'||cache.path.includes('\\')||cache.path.includes(':')||posix.isAbsolute(cache.path)||
          cache.path.split('/').some(part=>!part||part==='.'||part==='..')||/[\x00-\x1f,"]/.test(cache.path))throw new Error('Unsafe cache target')
        args.push('--mount','type=bind,source='+mountPath(cache.directory)+',target=/workspace/'+cache.path)
      }
      const result=await command([...args,image,...argv])
      return {exitCode:result?.exitCode??-1}
    },
  }
}
