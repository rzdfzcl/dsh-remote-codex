import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync,rmSync,mkdirSync,realpathSync,lstatSync,readFileSync,writeFileSync,readdirSync,symlinkSync,linkSync } from 'node:fs'
import { serveMappedFiles } from '../../src/projects/mapped-sftp.js'
import { readMapping,removeMapping,connectMapping,mappingOnline,stopMappings,mappingCommands,registerMapping } from '../../src/projects/live-mapping.js'
import { addWorkspace } from '../../src/projects/local-projects.js'
import { resolveRemoteTarget } from '../../src/remote/remote-context.js'
import { registerServerApi } from '../../src/server/server-api.js'

let SFTP
try{({SFTP}=createRequire(import.meta.url)('ssh2/lib/protocol/SFTP.js'))}catch{}

test('SSHFS-Win takes a Cygwin mount path while the probe uses the Windows path',()=>{
  const {start,probe}=mappingCommands({remotePath:'D:\\My Projects\\mount\\workspace'},true)
  const decode=command=>Buffer.from(command.split(' ').at(-1),'base64').toString('utf16le')
  assert.ok(decode(start).includes(Buffer.from('/cygdrive/d/My Projects/mount').toString('base64')))
  assert.ok(decode(probe).includes(Buffer.from('D:\\My Projects\\mount\\proof').toString('base64')))
})

function fixture(t){
  const base=mkdtempSync(join(realpathSync.native(tmpdir()),'dsh-live-'))
  const old=process.env.DSH_HOME
  process.env.DSH_HOME=join(base,'state')
  t.after(()=>{
    stopMappings()
    if(old===undefined)delete process.env.DSH_HOME
    else process.env.DSH_HOME=old
    rmSync(base,{recursive:true,force:true})
  })
  const root=join(base,'local project')
  mkdirSync(root)
  const st=lstatSync(root,{bigint:true})
  const server={id:'s',host:'host',username:'me',port:22,remotePath:'/data'}
  const registry={resolveByPath(){},create(path){assert.equal(path,root);return {id:'ws'}}}
  const ctx={fiber:{entry:{options:{config:{servers:[server]}}}},get:n=>n==='workspaceRegistry'?registry:null}
  const input={location:'mapped',serverId:'s',path:root}
  return {root,base,server,ctx,input,identity:String(st.dev)+':'+st.ino}
}

test('independent ssh2 SFTP client edits live files and cannot escape the local root',{skip:!SFTP,timeout:10000},async t=>{
  const {root,base,identity}=fixture(t)
  const input=new PassThrough(),output=new PassThrough()
  let authorized=false
  const task=serveMappedFiles(input,output,{root,identity,proof:'nonce',authorized:()=>authorized})
  const client=new SFTP({_protocol:{channelData(_,data){
    input.write(data.subarray(0,2));input.write(data.subarray(2))
  }}},{incoming:{},outgoing:{state:'open',window:1e8,packetSize:32768}})
  output.on('data',data=>client.push(data))
  const call=(name,...args)=>promisify(client[name].bind(client))(...args)
  try{
    const ready=once(client,'ready')
    client._init()
    await ready
    assert.equal(String(await call('readFile','/proof')),'nonce')
    await assert.rejects(call('writeFile','/workspace/premature','denied'))
    authorized=true
    await call('mkdir','/workspace/src')
    const name='/workspace/src/文 件'
    const file=join(root,'src','文 件')
    await call('writeFile',name,'first')
    assert.equal(readFileSync(file,'utf8'),'first')
    writeFileSync(file,'second')
    assert.equal(String(await call('readFile',name)),'second')
    await call('writeFile','/workspace/tmp',Buffer.alloc(100000,7))
    await call('ext_openssh_rename','/workspace/tmp',name)
    assert.equal(readFileSync(file).length,100000)
    assert.equal((await call('readdir','/workspace/src'))[0].filename,'文 件')
    await call('unlink',name)
    await call('rmdir','/workspace/src')
    const outside=join(base,'outside')
    mkdirSync(outside)
    writeFileSync(join(outside,'secret'),'original')
    symlinkSync(outside,join(root,'link'),'junction')
    linkSync(join(outside,'secret'),join(root,'hard'))
    for(const p of ['/workspace/../outside/secret','/workspace/link/secret','/workspace/hard',
      '/workspace/.codex-workspace.json','/workspace/a:b','/proof','/workspace/..\\outside\\secret']){
      await assert.rejects(call('writeFile',p,'bad'))
    }
    assert.equal(readFileSync(join(outside,'secret'),'utf8'),'original')
  }finally{input.end();await task}
})

test('registration verifies a fresh live mount, shares it with Codex, and disconnects without a copy',async t=>{
  const {root,server,ctx,input}=fixture(t)
  const launch=async(target,m,signal,proof)=>{
    assert.equal(target.host,server.host)
    assert.equal(proof.length,36)
    assert.match(mappingCommands(m,false).start,/sshfs -f -o slave/)
    return {done:new Promise(()=>{}),probe:async()=>true}
  }
  const workspace=await addWorkspace(ctx,input,undefined,launch)
  assert.equal(workspace.workspaceId,'ws')
  const m=readMapping(root)
  assert.equal(mappingOnline(m.id),true)
  assert.deepEqual(readdirSync(root),[])
  const target=await resolveRemoteTarget(ctx,{sessionCwd:root,requireMount:true})
  assert.match(target.remotePath,/^\/data\/\.dsh-map-[\w-]+\/workspace$/)
  assert.equal(target.mountSignal.aborted,false)
  assert.throws(()=>removeMapping(root,'wrong'))
  await assert.rejects(connectMapping({...server,host:'other'},target,m,launch),/changed/)
  assert.equal(target.mountSignal.aborted,true)
  const signal=await connectMapping(server,target,m,launch)
  const routes=new Map(),web=new Map()
  const host={
    ...ctx,inject(_,fn){fn(this)},effect(fn){fn()},
    get(name){
      if(name==='connection')return {fetch:{register:r=>routes.set(r.path,r.fetch)}}
      if(name==='webServer')return {register:r=>web.set(r.path,r.handler)}
      if(name==='workspaceRegistry')return {list:()=>[{id:'ws',path:root}]}
      return ctx.get(name)
    },
  }
  registerServerApi(host)
  const route='/dsh-remote-codex/mapping'
  assert.equal(web.has(route),false)
  const send=body=>routes.get('/api'+route)(new Request('http://localhost/api'+route,{method:'POST',body:JSON.stringify(body)}))
  const {mappings}=await (await send({action:'list'})).json()
  assert.deepEqual(mappings,[{workspaceId:'ws',id:m.id,root,serverId:'s',online:true}])
  assert.equal((await send({action:'remove',id:m.id,workspaceId:'wrong'})).status,409)
  assert.equal((await send({action:'remove',id:m.id,workspaceId:'ws'})).status,200)
  assert.equal(signal.aborted,true)
  await assert.rejects(connectMapping(server,target,m,launch),/revoked/)
  assert.equal(await resolveRemoteTarget(ctx,{sessionCwd:root}),undefined)
})

test('a lost connection during setup does not bind or write a local workspace',async t=>{
  const {ctx,input,root}=fixture(t)
  await assert.rejects(addWorkspace(ctx,input,undefined,async()=>({
    done:Promise.resolve(new Error('SSH lost')),probe:async()=>false,
  })),/SSH lost/)
  assert.equal(readMapping(root),undefined)
  assert.deepEqual(readdirSync(root),[])
})

test('OpenSSH binary channel carries reverse SFTP requests, verifies proof and revokes access',
  {skip:process.env.DSH_TEST_SSH!=='1'||!SFTP, timeout:20000},async t=>{
  const {execFileSync}=await import('node:child_process')
  const {Server,utils}=createRequire(import.meta.url)('ssh2')
  const {base,root,server}=fixture(t)
  const user=join(base,'user'),host=join(base,'host'),known=join(base,'known_hosts')
  for(const key of [user,host])execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',key],{windowsHide:true})
  const expected=utils.parseKey(readFileSync(user+'.pub'))
  const clients=new Set()
  let client
  const ssh=new Server({hostKeys:[readFileSync(host)]},c=>{
    clients.add(c)
    c.on('error',()=>{}).on('close',()=>clients.delete(c))
    c.on('authentication',auth=>{
      if(auth.method!=='publickey'||auth.username!=='fixture'||!auth.key.data.equals(expected.getPublicSSH())||
         (auth.signature && !expected.verify(auth.blob,auth.signature)))return auth.reject()
      auth.accept()
    })
    c.on('ready',()=>c.on('session',accept=>accept().on('exec',(accept,reject,info)=>{
      const ch=accept()
      ch.on('error',()=>{})
      if(info.command.includes('exec sshfs')){
        // Simulate the server filesystem driver. OpenSSH and SFTP run for real.
        const sftp=new SFTP({_protocol:{channelData(_,data){ch.write(data)}}},
          {incoming:{},outgoing:{state:'open',window:1e8,packetSize:32768}})
        ch.on('data',data=>sftp.push(data))
        sftp.once('ready',()=>{client=sftp})
        sftp._init()
      }else if(client&&info.command.startsWith('cat -- ')){
        client.readFile('/proof',(error,data)=>{
          if(!error)ch.write(data)
          ch.exit(error?1:0)
          ch.end()
        })
      }else{ch.exit(1);ch.end()}
    })))
  })
  ssh.listen(0,'127.0.0.1')
  await once(ssh,'listening')
  try{
    Object.assign(server,{host:'127.0.0.1',port:ssh.address().port,username:'fixture'})
    writeFileSync(known,'[127.0.0.1]:'+server.port+' '+readFileSync(host+'.pub','utf8'))
    const target={...server,privateKeyPath:user,sshOptions:['-F','none','-o','IdentitiesOnly=yes','-o','IdentityAgent=none',
      '-o','UserKnownHostsFile="'+known.replaceAll('\\','/')+'"']}
    await registerMapping(server,target,root,async()=>({id:'ws'}))
    await promisify(client.writeFile.bind(client))('/workspace/source.txt','from server')
    assert.equal(readFileSync(join(root,'source.txt'),'utf8'),'from server')
    const {id}=readMapping(root)
    removeMapping(root,id)
    assert.equal(mappingOnline(id),false)
  }finally{
    stopMappings()
    for(const c of clients)c.end()
    ssh.close()
  }
})
