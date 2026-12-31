import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdtempSync,rmSync,mkdirSync,realpathSync,lstatSync,readFileSync,writeFileSync,readdirSync,symlinkSync,linkSync } from 'node:fs'
import { serveMappedFiles } from '../../src/projects/mapped-sftp.js'
import { verifyGoalThread } from '../../src/remote/remote-projects.js'
import { readMapping,removeMapping,connectMapping,mappingOnline,stopMappings,mappingCommands,registerMapping } from '../../src/projects/live-mapping.js'
import { MAPPING_ACCESS_LEVELS, mappingAccess, resolveMappingAccess } from '../../src/projects/mapping-access.js'
import { addWorkspace } from '../../src/projects/local-projects.js'
import { describeServers } from '../../src/server/server-config.js'
import { resolveRemoteTarget } from '../../src/remote/remote-context.js'
import { registerServerApi } from '../../src/server/server-api.js'
import { installMappedReveal, installRemoteFiles } from '../../src/server/remote-files.js'

let SFTP
let ssh2Version=''
try{
  const require=createRequire(import.meta.url)
  ;({SFTP}=require('ssh2/lib/protocol/SFTP.js'))
  ssh2Version=String(require('ssh2/package.json').version||'')
}catch{}
// The SFTP test drives ssh2's internal SFTP class; 2.x changed that API.
const ssh2SftpInternalsCompatible=Boolean(SFTP)&&/^1\./.test(ssh2Version)

test('SSHFS-Win takes a Cygwin mount path while the probe uses the Windows path',()=>{
  const {start,probe}=mappingCommands({remotePath:'D:\\My Projects\\mount\\workspace'},true)
  const decode=command=>Buffer.from(command.split(' ').at(-1),'base64').toString('utf16le')
  assert.match(decode(start),/slave,uid=-1,gid=-1,/)
  assert.match(decode(probe),/GetBaseException/)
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

const homeRun=async (_target,command)=>{
  if(command==='cmd /c echo %USERPROFILE%')return {exitCode:1,stdout:'',stderr:''}
  if(command==='echo $HOME')return {exitCode:0,stdout:'/data\n',stderr:''}
  return {exitCode:1,stdout:'',stderr:''}
}

test('independent ssh2 SFTP client edits live files and cannot escape the local root',{skip:ssh2SftpInternalsCompatible?false:`requires ssh2 1.x (installed: ${ssh2Version||'none'}); run npm install`,timeout:10000},async t=>{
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

test('Goal probe stops a stale mount and cannot follow its replacement',async t=>{
  const {root,ctx,input}=fixture(t)
  let healthy=true, probes=0
  const launch=async()=>({done:new Promise(()=>{}),probe:async()=>{probes++;return healthy}})
  await addWorkspace(ctx,input,undefined,launch,homeRun)
  const target=await resolveRemoteTarget(ctx,{sessionCwd:root,requireMount:true})
  healthy=false
  const read=async()=>({thread:{id:'thread',cwd:target.remotePath}})
  await assert.rejects(verifyGoalThread(target,'thread',read),/mapping unavailable/)
  assert.equal(target.mountSignal.aborted,true)
  assert.equal(mappingOnline(target.mappingId),false)
  const previous=probes
  await assert.rejects(target.verifyMount(),/disconnected/)
  assert.equal(probes,previous)
})

test('registration verifies a fresh live mount, shares it with Codex, and disconnects without a copy',async t=>{
  const {root,server,ctx,input}=fixture(t)
  const launch=async(target,m,signal,proof)=>{
    assert.equal(target.host,server.host)
    assert.equal(proof.length,36)
    assert.match(mappingCommands(m,false).start,/sshfs -f -o slave/)
    return {done:new Promise(()=>{}),probe:async()=>true}
  }
  const workspace=await addWorkspace(ctx,input,undefined,launch,homeRun)
  assert.equal(workspace.workspaceId,'ws')
  ctx.get('workspaceRegistry').list=()=>[{id:'ws',path:root}]
  assert.deepEqual((await describeServers(ctx,[server]))[0].localWorkspaceIds,['ws'])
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
  await assert.rejects(target.verifyMount(),/disconnected/)
  assert.equal(signal.aborted,false)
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
  assert.deepEqual(mappings,[{workspaceId:'ws',id:m.id,root,serverId:'s',access:'full',online:true}])
  assert.equal((await send({action:'remove',id:m.id,workspaceId:'wrong'})).status,409)
  assert.equal((await send({action:'remove',id:m.id,workspaceId:'ws'})).status,200)
  assert.deepEqual((await describeServers(ctx,[server]))[0].localWorkspaceIds,[])
  assert.equal(signal.aborted,true)
  await assert.rejects(connectMapping(server,target,m,launch),/revoked/)
  assert.equal(await resolveRemoteTarget(ctx,{sessionCwd:root}),undefined)
})

test('registration resolves the server home when remotePath is no longer configured',async t=>{
  const {root,server,ctx,input}=fixture(t)
  delete server.remotePath
  const workspace=await addWorkspace(ctx,input,undefined,async(target,m)=>{
    assert.equal(target.remotePath,'/data')
    assert.match(m.remotePath,/^\/data\/\.dsh-map-[\w-]+\/workspace$/)
    return {done:new Promise(()=>{}),probe:async()=>true}
  },homeRun)
  assert.equal(workspace.workspaceId,'ws')
  const m=readMapping(root)
  assert.match(m.remotePath,/^\/data\/\.dsh-map-[\w-]+\/workspace$/)
  assert.equal(mappingOnline(m.id),true)
})

test('registration reports an unavailable remote home before attempting a mount',async t=>{
  const {root,server,ctx,input}=fixture(t)
  delete server.remotePath
  const unavailable=async()=>({exitCode:1,stdout:'',stderr:'Connection refused'})
  await assert.rejects(addWorkspace(ctx,input,undefined,async()=>{
    assert.fail('the mount must not start without a remote home')
  },unavailable),error=>{
    assert.equal(error.code,'REMOTE_HOME_REQUIRED')
    assert.match(error.message,/Remote home directory is unavailable/)
    return true
  })
  assert.equal(readMapping(root),undefined)
})

test('registerMapping resolves an empty mount root from the remote home',async t=>{
  const {root,server}=fixture(t)
  delete server.remotePath
  const result=await registerMapping(server,{isWindows:false,remotePath:''},root,async()=>({id:'ws'}),async(target,m)=>{
    assert.equal(target.remotePath,'/data')
    assert.match(m.remotePath,/^\/data\/\.dsh-map-[\w-]+\/workspace$/)
    return {done:new Promise(()=>{}),probe:async()=>true}
  },homeRun)
  assert.deepEqual(result,{id:'ws'})
  assert.match(readMapping(root).remotePath,/^\/data\/\.dsh-map-[\w-]+\/workspace$/)
})

test('a lost connection during setup does not bind or write a local workspace',async t=>{
  const {ctx,input,root}=fixture(t)
  await assert.rejects(addWorkspace(ctx,input,undefined,async()=>({
    done:Promise.resolve(new Error('SSH lost')),probe:async()=>false,
  }),homeRun),/SSH lost/)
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

async function openSftpSession(t, options = {}) {
  const { root, identity } = fixture(t)
  const input = new PassThrough()
  const output = new PassThrough()
  const task = serveMappedFiles(input, output, { root, identity, proof: 'nonce', ...options })
  const client = new SFTP({_protocol:{channelData(_,data){
    input.write(data.subarray(0,2));input.write(data.subarray(2))
  }}},{incoming:{},outgoing:{state:'open',window:1e8,packetSize:32768}})
  output.on('data', data => client.push(data))
  const call = (name, ...args) => promisify(client[name].bind(client))(...args)
  const ready = once(client, 'ready')
  client._init()
  await ready
  return { root, call, finish: async () => { input.end(); await task } }
}

const sftpTestOptions = ssh2SftpInternalsCompatible ? { timeout: 10000 } : {
  skip: `requires ssh2 1.x (installed: ${ssh2Version || 'none'}); run npm install`,
}

test('mapping access helpers resolve the highest selection and fail safe',()=>{
  assert.deepEqual([...MAPPING_ACCESS_LEVELS],['read','write','full'])
  assert.equal(resolveMappingAccess(undefined),undefined)
  assert.equal(resolveMappingAccess(null),undefined)
  assert.equal(resolveMappingAccess('read'),'read')
  assert.equal(resolveMappingAccess(['read','write']),'write')
  assert.equal(resolveMappingAccess(['write','read']),'write')
  assert.equal(resolveMappingAccess(['read','full']),'full')
  assert.equal(resolveMappingAccess([]),null)
  assert.equal(resolveMappingAccess(['read','admin']),null)
  assert.equal(resolveMappingAccess('admin'),null)
  assert.equal(resolveMappingAccess(['read',null]),null)
  assert.equal(mappingAccess({}),'full')
  assert.equal(mappingAccess({access:'read'}),'read')
  assert.equal(mappingAccess({access:'write'}),'write')
  assert.equal(mappingAccess({access:'admin'}),'read')
})

test('read-only mapping access permits reads and denies writes, deletes and renames',sftpTestOptions,async t=>{
  const { root, call, finish } = await openSftpSession(t, { access: 'read' })
  try {
    writeFileSync(join(root,'existing.txt'),'original')
    mkdirSync(join(root,'folder'))
    assert.equal(String(await call('readFile','/proof')),'nonce')
    assert.equal(String(await call('readFile','/workspace/existing.txt')),'original')
    assert.deepEqual((await call('readdir','/workspace')).map(item=>item.filename).sort(),['existing.txt','folder'])
    await call('stat','/workspace/existing.txt')
    await call('lstat','/workspace/existing.txt')
    for (const [method, ...args] of [
      ['writeFile','/workspace/existing.txt','changed'],
      ['writeFile','/workspace/new.txt','new'],
      ['appendFile','/workspace/existing.txt','more'],
      ['mkdir','/workspace/new-folder'],
      ['unlink','/workspace/existing.txt'],
      ['rmdir','/workspace/folder'],
      ['rename','/workspace/existing.txt','/workspace/moved.txt'],
      ['ext_openssh_rename','/workspace/existing.txt','/workspace/moved.txt'],
      ['setstat','/workspace/existing.txt',{size:0}],
    ]) {
      await assert.rejects(call(method,...args),error=>{
        assert.equal(error.code,3,`${method} must be denied`)
        return true
      })
    }
    const handle = await call('open','/workspace/existing.txt','r')
    try {
      await assert.rejects(call('ext_openssh_fsync',handle),error=>{
        assert.equal(error.code,3,'fsync must be denied')
        return true
      })
    } finally {
      await call('close',handle)
    }
    assert.equal(readFileSync(join(root,'existing.txt'),'utf8'),'original')
    assert.deepEqual(readdirSync(root).sort(),['existing.txt','folder'])
  } finally {
    await finish()
  }
})

test('write mapping access permits edits and mkdir but denies deletes and renames',sftpTestOptions,async t=>{
  const { root, call, finish } = await openSftpSession(t, { access: 'write' })
  try {
    writeFileSync(join(root,'existing.txt'),'original')
    await call('writeFile','/workspace/new.txt','created')
    await call('writeFile','/workspace/existing.txt','rewritten')
    await call('appendFile','/workspace/existing.txt','+')
    assert.equal(readFileSync(join(root,'existing.txt'),'utf8'),'rewritten+')
    await call('mkdir','/workspace/folder')
    await call('setstat','/workspace/existing.txt',{size:0})
    assert.equal(readFileSync(join(root,'existing.txt'),'utf8'),'')
    await call('writeFile','/workspace/existing.txt','rewritten')
    const handle = await call('open','/workspace/existing.txt','r+')
    try {
      await call('write',handle,Buffer.from('EDIT'),0,4,0)
      await call('fsetstat',handle,{size:4})
      await call('ext_openssh_fsync',handle)
    } finally {
      await call('close',handle)
    }
    assert.equal(readFileSync(join(root,'existing.txt'),'utf8'),'EDIT')
    for (const [method, ...args] of [
      ['unlink','/workspace/existing.txt'],
      ['rmdir','/workspace/folder'],
      ['rename','/workspace/existing.txt','/workspace/moved.txt'],
      ['ext_openssh_rename','/workspace/existing.txt','/workspace/moved.txt'],
    ]) {
      await assert.rejects(call(method,...args),error=>{
        assert.equal(error.code,3,`${method} must be denied`)
        return true
      })
    }
    assert.equal(readFileSync(join(root,'existing.txt'),'utf8'),'EDIT')
    assert.deepEqual(readdirSync(root).sort(),['existing.txt','folder','new.txt'])
    assert.deepEqual(readdirSync(join(root,'folder')),[])
  } finally {
    await finish()
  }
})

test('full mapping access keeps delete and rename available',sftpTestOptions,async t=>{
  const { root, call, finish } = await openSftpSession(t, { access: 'full' })
  try {
    await call('writeFile','/workspace/source.txt','one')
    await call('mkdir','/workspace/folder')
    await call('rename','/workspace/source.txt','/workspace/moved.txt')
    await call('ext_openssh_rename','/workspace/moved.txt','/workspace/final.txt')
    assert.equal(readFileSync(join(root,'final.txt'),'utf8'),'one')
    await call('unlink','/workspace/final.txt')
    await call('rmdir','/workspace/folder')
    assert.deepEqual(readdirSync(root),[])
  } finally {
    await finish()
  }
})

test('registration stores the highest selected mapping permission',async t=>{
  const { root, ctx, input } = fixture(t)
  const launch = async () => ({ done: new Promise(()=>{}), probe: async () => true })
  const add = async extra => {
    const workspace = await addWorkspace(ctx, { ...input, ...extra }, undefined, launch, homeRun)
    assert.equal(workspace.workspaceId,'ws')
    const m = readMapping(root)
    assert.equal(mappingOnline(m.id),true)
    removeMapping(root,m.id)
    assert.equal(readMapping(root),undefined)
    return m
  }
  assert.equal((await add({ permissions: ['read','write'] })).access,'write')
  assert.equal((await add({ permissions: ['write','read'] })).access,'write')
  assert.equal((await add({ permissions: ['read','full'] })).access,'full')
  assert.equal((await add({ permissions: 'read' })).access,'read')
  assert.equal((await add({ access: 'write' })).access,'write')
  assert.equal((await add({})).access,'full')
  assert.equal((await add({ permissions: ['full'] })).access,'full')
})

test('registration rejects empty or unknown mapping permissions without mounting',async t=>{
  const { root, ctx, input } = fixture(t)
  let launches = 0
  const launch = async () => {
    launches += 1
    return { done: new Promise(()=>{}), probe: async () => true }
  }
  for (const extra of [
    { permissions: [] },
    { permissions: ['read','admin'] },
    { permissions: 'admin' },
    { permissions: '' },
    { permissions: ['READ'] },
    { permissions: ['read',null] },
    { permissions: 42 },
    { permissions: [], access: 'write' },
  ]) {
    await assert.rejects(addWorkspace(ctx,{ ...input, ...extra },undefined,launch,homeRun),error=>{
      assert.equal(error.code,'MAPPING_ACCESS_INVALID')
      assert.match(error.message,/permission/i)
      return true
    })
  }
  assert.equal(launches,0)
  assert.equal(readMapping(root),undefined)
  assert.deepEqual(readdirSync(root),[])
})

for (const remotePath of ['/data', 'D:\\My Projects']) {
  test('desktop reveal translates only registered mount paths under ' + remotePath, async t => {
    const { root, server } = fixture(t)
    server.remotePath = remotePath
    await registerMapping(server, server, root, async () => ({}), async () => ({
      done: new Promise(() => {}), probe: async () => true,
    }))
    const mapping = readMapping(root)
    const file = join(root, 'a b.txt')
    writeFileSync(file, 'example')
    const signal = new AbortController().signal
    const controller = {
      openWorkspacePath(request, received) {
        assert.equal(this, controller)
        assert.equal(received, signal)
        return request.path
      },
    }
    const original = controller.openWorkspacePath
    const dispose = installMappedReveal({ typertRemote: { service: controller } })
    const reveal = path => controller.openWorkspacePath({ path, action: 'reveal' }, signal)
    const mount = mapping.remotePath.replaceAll('\\', '/')
    const path = mount + '/a b.txt'
    const files = {
      stat: (_, path) => path,
      read: (_, path) => readFileSync(path, 'utf8'),
      readBytes: (_, path, options) => [path, options.baseFile],
      async *changes(_, path) { yield path },
    }
    const scope = { workspaceRoot: root }
    const restore = installRemoteFiles({}, files)
    assert.equal(await files.stat(scope, path), file)
    const modern = { sessionId: 'mapped', roots: [{ host: { kind: 'local' }, rootDir: root }] }
    const location = Object.freeze({ path })
    assert.deepEqual(await files.stat(modern, location), { path: file })
    assert.deepEqual((await files.changes(modern, location).next()).value, { path: file })
    const hosted = { path, hostId: 'other' }
    assert.equal(await files.stat(modern, hosted), hosted)
    assert.equal(await files.read(scope, path), 'example')
    if (remotePath.startsWith('D:')) {
      const extended = '\\\\?\\' + mapping.remotePath + '\\a b.txt'
      assert.equal(await files.read(scope, extended), 'example')
      assert.equal(await reveal(extended), file)
    }
    assert.deepEqual(await files.readBytes(scope, 'image.png', { baseFile: path }), ['image.png', file])
    assert.equal((await files.changes(scope, path).next()).value, file)
    assert.equal(await files.stat({ workspaceRoot: dirname(root) }, path), path)
    restore()
    assert.equal(await reveal(path), file)
    const upper = mount.toUpperCase() + '/a b.txt'
    assert.equal(await reveal(upper), remotePath.startsWith('/') ? upper : file)
    const outside = join(root, 'outside')
    symlinkSync(dirname(root), outside, 'junction')
    await assert.rejects(reveal(mount + '/outside'), /Outside mapped workspace/)
    assert.equal(await reveal(file), file)
    assert.equal(await reveal(mount + '-other'), mount + '-other')
    assert.equal(await controller.openWorkspacePath({ path }, signal), path)
    await assert.rejects(reveal(mount + '/../outside'), /Invalid mapped/)
    removeMapping(root, mapping.id)
    assert.equal(await reveal(path), path)
    dispose()
    assert.equal(controller.openWorkspacePath, original)
  })
}

test('the mapping transport receives the registered access level',async t=>{
  const { root, server } = fixture(t)
  let seen
  await registerMapping(server,{ ...server, isWindows: false },root,async()=>({id:'ws'}),async(target,m)=>{
    seen = m.access
    return { done: new Promise(()=>{}), probe: async () => true }
  },undefined,'write')
  assert.equal(seen,'write')
  assert.equal(readMapping(root).access,'write')
})

test('legacy mapping registrations without access keep full access',async t=>{
  const { root, server } = fixture(t)
  let seen
  await registerMapping(server,{ ...server, isWindows: false },root,async()=>({id:'ws'}),async(target,m)=>{
    seen = m.access
    return { done: new Promise(()=>{}), probe: async () => true }
  })
  assert.equal(seen,'full')
  assert.equal(readMapping(root).access,'full')
})

test('mapping API lists effective access and forwards requested permissions',async t=>{
  const { root, base, ctx, input } = fixture(t)
  const launch = async () => ({ done: new Promise(()=>{}), probe: async () => true })
  await addWorkspace(ctx,{ ...input, permissions: ['read','write'] },undefined,launch,homeRun)
  const m = readMapping(root)
  assert.equal(m.access,'write')
  const routes = new Map(), web = new Map()
  const host = {
    ...ctx, inject(_,fn){fn(this)}, effect(fn){fn()},
    get(name){
      if(name==='connection')return { fetch: { register: r => routes.set(r.path,r.fetch) } }
      if(name==='webServer')return { register: r => web.set(r.path,r.handler) }
      if(name==='workspaceRegistry')return {
        list: () => [{ id:'ws', path:root }],
        resolveByPath: () => undefined,
        create: () => ({ id:'ws' }),
      }
      return ctx.get(name)
    },
  }
  registerServerApi(host)
  const route = '/dsh-remote-codex/mapping'
  const send = body => routes.get('/api'+route)(new Request('http://localhost/api'+route,{method:'POST',body:JSON.stringify(body)}))
  const listed = await (await send({ action:'list' })).json()
  assert.deepEqual(listed.mappings,[{ workspaceId:'ws', id:m.id, root, serverId:'s', access:'write', online:true }])
  const unmapped = join(base,'unmapped')
  mkdirSync(unmapped)
  const rejected = await send({ action:'add', serverId:'s', path:unmapped, permissions: [] })
  assert.equal(rejected.status,400)
  const failure = await rejected.json()
  assert.equal(failure.code,'MAPPING_ACCESS_INVALID')
  assert.match(failure.error,/permission/i)
  assert.equal(readMapping(unmapped),undefined)
  assert.equal((await send({ action:'remove', id:m.id, workspaceId:'ws' })).status,200)
  assert.equal(readMapping(root),undefined)
})

test('Windows drive-root home remains absolute through workspace registration', async t=>{
  const {root,server,ctx,input}=fixture(t)
  delete server.remotePath
  const run=async()=>({exitCode:0,stdout:'D:\\\r\n'})
  await addWorkspace(ctx,input,undefined,async(target,m)=>{
    assert.equal(target.isWindows,true)
    assert.equal(target.remotePath,'D:\\')
    assert.match(m.remotePath,/^D:\\\.dsh-map-[\w-]+\\workspace$/)
    return {done:new Promise(()=>{}),probe:async()=>true}
  },run)
  assert.ok(readMapping(root))
})
