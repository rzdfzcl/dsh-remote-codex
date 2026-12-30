// Optional one-way credential delivery to an administrator-selected step.
// No credential value belongs in a profile, argv, environment or SQLite.
import { createHash,randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstatSync,readFileSync,mkdirSync,renameSync,writeFileSync,realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute,join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const unavailable = () => new Error('Step credential unavailable')
const maxSize=16384

export function credentialId(project,stage,ref) {
  if (!isAbsolute(project) || !['setup','test'].includes(stage) ||
      typeof ref!=='string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(ref)) throw unavailable()
  const path=resolve(project)
  const binding=[process.platform==='win32'?path.toLowerCase():path,stage,ref]
  return 'dsh-'+createHash('sha256').update(JSON.stringify(binding)).digest('hex')
}

function validate(value) {
  if (!Buffer.isBuffer(value) || !value.length || value.length>maxSize) throw unavailable()
  return value
}

function dpapi(value,id,protect,signal) {
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const operation=protect?'Protect':'Unprotect'
  const script=[
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser",
    "$entropy=[Text.Encoding]::UTF8.GetBytes('"+id+"')",
    "$output=[Security.Cryptography.ProtectedData]::"+operation+"($bytes,$entropy,$scope)",
    "[Console]::Out.Write([Convert]::ToBase64String($output))",
  ].join(';')
  return new Promise((ok,fail)=>{
    const child=execFile(shell,['-NoProfile','-NonInteractive','-Command',script],
      {signal,windowsHide:true,timeout:10000,maxBuffer:65536,cwd:process.env.SystemRoot},
      (err,out)=>err?fail(unavailable()):ok(Buffer.from(out,'base64')))
    child.stdin.on('error',()=>fail(unavailable()))
    child.stdin.end(value.toString('base64'))
  })
}

function vault(dir) {
  const path=join(dir,'credentials')
  if (!lstatSync(path).isDirectory() || realpathSync(path)!==join(realpathSync(dir),'credentials')) throw unavailable()
  return path
}

export async function storeWindowsCredential(dir,project,stage,ref,value) {
  if (process.platform!=='win32') throw unavailable()
  const id=credentialId(project,stage,ref)
  const sealed=await dpapi(validate(value),id,true)
  if (!sealed.length) throw unavailable()
  mkdirSync(join(dir,'credentials'),{recursive:true,mode:0o700})
  const destination=join(vault(dir),id)
  const temp=destination+'.'+randomUUID()
  writeFileSync(temp,sealed,{flag:'wx',mode:0o600,flush:true})
  renameSync(temp,destination)
}

function readEntry(path,id) {
  if (!path || !isAbsolute(path)) throw unavailable()
  const file=join(path,id)
  const stat=lstatSync(file)
  if (!stat.isFile() || stat.size>32768) throw unavailable()
  return readFileSync(file)
}

export function systemdCredential(directory,project,stage,ref) {
  return validate(readEntry(directory,credentialId(project,stage,ref)))
}

export async function stepCredential(dir,project,stage,ref,signal) {
  try {
    signal.throwIfAborted()
    if (process.platform==='linux') return systemdCredential(process.env.CREDENTIALS_DIRECTORY,project,stage,ref)
    if (process.platform!=='win32') throw unavailable()
    const id=credentialId(project,stage,ref)
    return validate(await dpapi(readEntry(vault(dir),id),id,false,signal))
  } catch { throw unavailable() }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [op,project,stage,ref,...extra]=process.argv.slice(2)
  try {
    if (extra.length || !['id','store'].includes(op)) throw unavailable()
    const id=credentialId(project,stage,ref)
    if (op==='store') {
      if (process.stdin.isTTY || process.platform!=='win32') throw unavailable()
      let value=Buffer.alloc(0)
      for await (const chunk of process.stdin) value=validate(Buffer.concat([value,chunk]))
      try { await storeWindowsCredential(join(homedir(),'.dsh-remote-codex'),project,stage,ref,value) }
      finally { value.fill(0) }
    }
    console.log(id)
  } catch {
    console.error('Credential operation failed. Expected id or store, absolute project path, setup or test, and reference name. Windows store requires piped input.')
    process.exitCode=1
  }
}
