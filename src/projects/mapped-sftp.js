// SFTP v3 over the SSH client's stdio. No listener, login or arbitrary shell.
// The mount root is virtual. If it disappears, its child "workspace" disappears too.
import { constants as flags } from 'node:fs'
import { lstat, open, opendir, mkdir, rename, unlink, rmdir, utimes, chmod, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { mappingAccess } from './mapping-access.js'

const u32 = n => { const b=Buffer.alloc(4); b.writeUInt32BE(n>>>0); return b }
const u64 = n => { const b=Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b }
const str = s => { const b=Buffer.from(s); return Buffer.concat([u32(b.length),b]) }
const deny = () => { throw Object.assign(new Error('Denied'),{code:'EACCES'}) }
const dir = {mode:0o40700,size:0}
function attrs(st) {
  return Buffer.concat([u32(15),u64(st.size),u32(st.uid),u32(st.gid),u32(st.mode),
    u32(st.atimeMs/1000),u32(st.mtimeMs/1000)])
}
const entry = (name,stat) => Buffer.concat([str(name),str(name),attrs(stat)])
const safe = name => name && !/[\\:\x00-\x1f/]/.test(name) && name!=='.' && name!=='..' &&
  !/^\.codex-workspace\.json$/i.test(name) &&
  (process.platform!=='win32'||(!/[. ]$/.test(name)&&!/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)))

export async function serveMappedFiles(input,output,{root,identity,proof,signal,authorized=()=>true,access}) {
  // Missing access is the legacy/direct-caller default (full); an unknown
  // stored value degrades to read-only.
  const level=mappingAccess({access})
  const canWrite=level!=='read'
  const canDelete=level==='full'
  const handles=new Map()
  let next=1,initialized=false
  async function inspect(path) {
    const st=await lstat(path)
    if (!st.isDirectory() && !(st.isFile() && st.nlink===1)) deny()
    return st
  }
  async function resolve(name,create=false) {
    if (!authorized() || !name.startsWith('/workspace/')) deny()
    const parts=name.slice(11).split('/')
    if (!parts.every(safe)) deny()
    let path=root,st
    for (let i=0;i<parts.length;i++) {
      path=join(path,parts[i])
      try { st=await inspect(path) }
      catch(e){ if(create && i===parts.length-1 && e.code==='ENOENT')return {path};throw e }
      if(i<parts.length-1&&!st.isDirectory())deny()
    }
    return {path,st}
  }
  async function request(packet) {
    signal?.throwIfAborted()
    const type=packet[0],id=packet.readUInt32BE(1)
    let offset=5
    const number=()=>{offset+=4;return packet.readUInt32BE(offset-4)}
    const size=()=>{offset+=8;const n=Number(packet.readBigUInt64BE(offset-8));if(!Number.isSafeInteger(n))deny();return n}
    const bytes=()=>{const n=number();offset+=n;if(offset>packet.length)deny();return packet.subarray(offset-n,offset)}
    const text=()=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes())
    const name=()=>text().replace(/\/+$/,'')||'/'
    const reply=(kind,...data)=>Buffer.concat([Buffer.from([kind]),u32(id),...data])
    const status=n=>reply(101,u32(n),str(''),str(''))
    const handle=()=>{const h=handles.get(text());if(!h)deny();return h}
    const register=h=>{const key=String(next++);handles.set(key,h);return reply(102,str(key))}
    const probe={mode:0o100400,size:proof.length}
    if(type===1&&!initialized){
      initialized=true
      return Buffer.concat([Buffer.from([2]),u32(3),str('posix-rename@openssh.com'),str('1'),str('fsync@openssh.com'),str('1')])
    }
    if(!initialized)deny()
    try {
      const rootStat=await inspect(root)
      const exact=await lstat(root,{bigint:true})
      if(!rootStat.isDirectory()||identity!==String(exact.dev)+':'+exact.ino)deny()
      const stat=async p=>p==='/'?dir:p==='/workspace'?rootStat:p==='/proof'?probe:(await resolve(p)).st
      if(type===17||type===7)return reply(105,attrs(await stat(name())))
      if(type===16){
        const p=name(),canonical=p==='.'?'/':p
        return reply(104,u32(1),entry(canonical,await stat(canonical)))
      }
      if(type===4){
        const key=text(),h=handles.get(key)
        if(!h)deny()
        handles.delete(key)
        await h.file?.close()
        await h.directory?.close()
        return status(0)
      }
      if(type===3||type===11){
        if(handles.size>=256)deny()
        const p=name()
        if(type===11){
          if(p==='/')return register({virtual:true})
          if(!authorized())deny()
          const path=p==='/workspace'?root:(await resolve(p)).path
          return register({directory:await opendir(path),path})
        }
        const f=number()
        if(p==='/proof'&&f===1)return register({proof:true})
        const write=!!(f&2)
        if(write&&!canWrite)deny()
        if(!write&&(f&60))deny()
        const {path,st}=await resolve(p,!!(f&8))
        if(st&&!st.isFile())deny()
        const mode=(write?(f&1?flags.O_RDWR:flags.O_WRONLY):flags.O_RDONLY)|
          (f&8?flags.O_CREAT:0)|(f&32?flags.O_EXCL:0)|
          (f&4?flags.O_APPEND:0)|(flags.O_NOFOLLOW||0)
        const mask=number()
        if(mask&1)size()
        if(mask&2){number();number()}
        const permissions=mask&4?number()&0o777:0o644
        signal?.throwIfAborted()
        const file=await open(path,mode,permissions)
        try{
          const actual=await file.stat()
          if(!actual.isFile()||actual.nlink!==1||(st&&(actual.ino!==st.ino||actual.dev!==st.dev)))deny()
          signal?.throwIfAborted()
          if(f&16)await file.truncate(0)
          return register({file,write})
        }catch(e){await file.close();throw e}
      }
      if(type===12){
        const h=handle(),rows=[]
        if(h.virtual){
          if(h.sent)return status(1)
          h.sent=true
          return reply(104,u32(2),entry('workspace',rootStat),entry('proof',probe))
        }
        if(!h.directory)deny()
        while(rows.length<32){
          const item=await h.directory.read()
          if(!item)break
          if(!safe(item.name))continue
          try{rows.push(entry(item.name,await inspect(join(h.path,item.name))))}
          catch(e){if(!['EACCES','ENOENT'].includes(e.code))throw e}
        }
        return rows.length?reply(104,u32(rows.length),...rows):status(1)
      }
      if(type===8){
        const h=handle()
        return reply(105,attrs(h.proof?probe:await h.file.stat()))
      }
      if(type===5){
        const h=handle(),at=size(),length=Math.min(number(),128*1024)
        const data=Buffer.alloc(length)
        const n=h.proof?Buffer.from(proof).copy(data,0,Math.min(at,proof.length)):
          (await h.file.read(data,0,length,at)).bytesRead
        return n?reply(103,str(data.subarray(0,n))):status(1)
      }
      if(type===6){
        const h=handle(),at=size(),data=bytes()
        if(!h.write||!canWrite)deny()
        for(let i=0;i<data.length;){
          signal?.throwIfAborted()
          const {bytesWritten}=await h.file.write(data,i,data.length-i,at+i)
          if(!bytesWritten)deny()
          i+=bytesWritten
        }
        return status(0)
      }
      if(type===9||type===10){
        if(!canWrite)deny()
        const h=type===10?handle():null
        if(h&&!h.write)deny()
        const path=h?null:(await resolve(name())).path
        const mask=number()
        if(mask&~13)return status(8)
        const length=mask&1?size():null,mode=mask&4?number()&0o777:null
        const times=mask&8?[number(),number()]:null
        signal?.throwIfAborted()
        if(length!==null)await (h?h.file.truncate(length):truncate(path,length))
        if(mode!==null)await (h?h.file.chmod(mode):chmod(path,mode))
        if(times)await (h?h.file.utimes(...times):utimes(path,...times))
        return status(0)
      }
      const ext=type===200?text():''
      if(ext==='fsync@openssh.com'){if(!canWrite)deny();await handle().file.sync();return status(0)}
      if(type===18||ext==='posix-rename@openssh.com'){
        if(!canDelete)deny()
        const from=await resolve(name()),to=await resolve(name(),true)
        if(type===18&&to.st)deny()
        signal?.throwIfAborted()
        await rename(from.path,to.path)
        return status(0)
      }
      if([13,14,15].includes(type)){
        if(type===14?!canWrite:!canDelete)deny()
        const {path}=await resolve(name(),type===14)
        signal?.throwIfAborted()
        if(type===14)await mkdir(path)
        else if(type===15)await rmdir(path)
        else await unlink(path)
        return status(0)
      }
      return status(8)
    }catch(e){
      return status(e.code==='ENOENT'?2:['EPERM','EACCES'].includes(e.code)?3:4)
    }
  }
  let buffer=Buffer.alloc(0)
  try{
    for await(const chunk of input){
      buffer=Buffer.concat([buffer,chunk])
      while(buffer.length>=4){
        const n=buffer.readUInt32BE()
        if(n<5||n>1024*1024)throw new Error('Invalid SFTP packet')
        if(buffer.length<4+n)break
        const data=await request(buffer.subarray(4,4+n))
        buffer=buffer.subarray(4+n)
        if(!output.write(Buffer.concat([u32(data.length),data])))await once(output,'drain',{signal})
      }
    }
  }finally{
    await Promise.allSettled([...handles.values()].map(h=>h.file?.close()||h.directory?.close()))
  }
}
