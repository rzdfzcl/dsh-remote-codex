import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openHostedTaskHost } from '../../src/hosted/hosted-task-host.js'
import { startHostedTaskHttp } from '../../src/hosted/hosted-task-http.js'
import { createHostedTaskClient } from '../../src/hosted/hosted-task-client.js'

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-http-'))
  const token = randomBytes(32).toString('hex')
  const host = openHostedTaskHost({
    root, key: randomBytes(32), serverId: 'remote',
    authorize(context, capability) { return context?.account === 'owner' && capability.projectId === 'allowed' ? 'owner' : null },
    async resolveWorkspace() { return { cwd: '/repo/allowed' } },
  })
  const server = await startHostedTaskHttp({ api: host.api, authenticate: value => value === token ? { account: 'owner' } : null })
  t.after(async () => { await server.close(); await host.close(); rmSync(root, { recursive: true, force: true }) })
  return { server, host, token, client: createHostedTaskClient({ port: server.port, token }) }
}

test('authenticated loopback API protects project and supports durable task and event operations', async t => {
  const f = await fixture(t)
  await assert.rejects(() => f.client.list('other'), /403/)
  const payload = { input: [{ type: 'text', text: 'authorized' }] }
  const queued = await f.client.enqueue('allowed', 'request', payload)
  assert.equal(queued.workspace, '/repo/allowed')
  assert.equal((await f.client.enqueue('allowed', 'request', payload)).id, queued.id)
  assert.equal((await f.client.read('allowed', queued.id)).status, 'queued')
  assert.equal((await f.client.list('allowed')).length, 1)
  assert.deepEqual((await f.client.events('allowed', queued.id)).map(x => x.type), ['queued'])
  assert.equal((await f.client.cancel('allowed', queued.id)).status, 'cancelled')
  assert.deepEqual((await f.client.events('allowed', queued.id, 1)).map(x => x.type), ['cancelledBeforeClaim'])
})

test('wrong token, browser Origin and client-selected workspace fail closed', async t => {
  const f = await fixture(t)
  const bad = createHostedTaskClient({ port: f.server.port, token: 'wrong' })
  await assert.rejects(() => bad.list('allowed'), /401/)
  const base = `http://127.0.0.1:${f.server.port}/v1/projects/allowed/tasks`
  const forbidden = await fetch(base, { headers: { origin: 'https://example.invalid', authorization: 'Bearer ' + f.token } })
  assert.equal(forbidden.status, 401)
  const injected = await fetch(base, { method: 'POST', headers: {
    'content-type': 'application/json', authorization: 'Bearer ' + f.token,
  }, body: JSON.stringify({ requestId: 'request', workspace: '/private', payload: { input: [{ type: 'text', text: 'hi' }] } }) })
  assert.equal(injected.status, 400)
  assert.equal((await f.client.list('allowed')).length, 0)
})

test('OpenSSH forwards hosted HTTP and reconnects after a dropped SSH session without replay', {
  skip:process.env.DSH_TEST_SSH!=='1',timeout:45000,
},async t=>{
  const {createRequire}=await import('node:module')
  const {Server,utils}=createRequire(import.meta.url)('ssh2')
  const {createConnection}=await import('node:net')
  const {once}=await import('node:events')
  const {setTimeout:delay}=await import('node:timers/promises')
  const {writeFileSync,readFileSync,realpathSync}=await import('node:fs')
  const {execFileSync}=await import('node:child_process')
  const {createHostedDshProxy}=await import('../../src/hosted/dsh/hosted-dsh-proxy.js')
  const {openHostedTaskHttpTunnel}=await import('../../src/remote/remote-projects.js')
  const f=await fixture(t)
  const dir=mkdtempSync(join(realpathSync.native(tmpdir()),'dsh-forward-'))
  const user=join(dir,'user'),host=join(dir,'host'),known=join(dir,'known_hosts')
  const sessions=new Set(),tunnels=[]
  let proxy,server
  t.after(async()=>{
    await proxy?.close()
    for(const client of sessions)client.end()
    if(server?.address())await new Promise(done=>server.close(done))
    rmSync(dir,{recursive:true,force:true,maxRetries:5})
  })
  for(const key of [user,host])execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',key],{windowsHide:true})
  const expected=utils.parseKey(readFileSync(user+'.pub'))
  server=new Server({hostKeys:[readFileSync(host)]},client=>{
    sessions.add(client)
    client.on('error',()=>{}).on('close',()=>sessions.delete(client))
    client.on('authentication',auth=>{
      if(auth.method!=='publickey'||auth.username!=='fixture'||!auth.key.data.equals(expected.getPublicSSH())||
        (auth.signature && !expected.verify(auth.blob,auth.signature)))return auth.reject()
      auth.accept()
    })
    client.on('ready',()=>client.on('tcpip',(accept,reject,info)=>{
      if(info.destIP!=='127.0.0.1'||info.destPort!==f.server.port)return reject()
      const channel=accept()
      const socket=createConnection(f.server.port,'127.0.0.1')
      channel.on('error',()=>socket.destroy()).on('close',()=>socket.destroy())
      socket.on('error',()=>channel.destroy()).on('close',()=>channel.end())
      socket.pipe(channel).pipe(socket)
    }))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=server.address().port
  writeFileSync(known,'[127.0.0.1]:'+port+' '+readFileSync(host+'.pub','utf8'))
  const target={serverId:'test',username:'fixture',host:'127.0.0.1',port,privateKeyPath:user,
    sshOptions:['-F','none','-o','IdentitiesOnly=yes','-o','IdentityAgent=none','-o','UserKnownHostsFile="'+known.replaceAll('\\','/')+'"']}
  proxy=createHostedDshProxy({
    authorizeWorkspace:()=>true,
    resolveBinding:()=>({serverId:'test',projectId:'allowed',target,remotePort:f.server.port,token:f.token}),
    async openTunnel(...args){const tunnel=await openHostedTaskHttpTunnel(...args);tunnels.push(tunnel);return tunnel},
  })
  const request=(op,...args)=>proxy.request('owner','workspace',op,args)
  const queued=await request('enqueue','ssh-request',{input:[{type:'text',text:'test'}]})
  assert.equal((await request('read',queued.id)).status,'queued')
  assert.equal(tunnels.length,1)
  for(const client of sessions)client.end()
  for(let i=0;i<100 && tunnels[0].isOpen();i++)await delay(50)
  assert.equal(tunnels[0].isOpen(),false)
  assert.deepEqual((await request('list')).map(row=>row.id),[queued.id])
  assert.equal(tunnels.length,2)
  assert.equal((await request('cancel',queued.id)).status,'cancelled')
  assert.deepEqual((await request('events',queued.id)).map(e=>e.type),['queued','cancelledBeforeClaim'])
})
