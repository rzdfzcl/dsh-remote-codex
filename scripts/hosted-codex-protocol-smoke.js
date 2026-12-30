// Reproducible real local CLI schema and WebSocket handshake check.
// No account credentials, turn/start, or model call. Never uses the user's
// existing Codex profile. This does not certify real task execution.
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,isAbsolute} from 'node:path'
import {createServer} from 'node:net'
import {setTimeout as wait} from 'node:timers/promises'
import {openHostedAppServerConnection} from '../src/remote/remote-projects.js'
const cli=process.argv[2]
if(!cli||!isAbsolute(cli))throw new Error('Supply an absolute trusted Codex CLI executable path')
const root=await mkdtemp(join(tmpdir(),'dsh-protocol-smoke-'))
let child,conn
try{
  for(const dir of ['home','codex','schema','runtime'])await mkdir(join(root,dir),{mode:0o700})
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>['PATH','SYSTEMROOT','WINDIR','PATHEXT','COMSPEC','LANG','LC_ALL'].includes(k.toUpperCase())))
  Object.assign(env,{GIT_ALLOW_PROTOCOL:'file',HOME:join(root,'home'),USERPROFILE:join(root,'home'),CODEX_HOME:join(root,'codex'),
    XDG_CONFIG_HOME:join(root,'home'),XDG_DATA_HOME:join(root,'home'),XDG_RUNTIME_DIR:join(root,'runtime')})
  const generated=spawnSync(cli,['app-server','generate-json-schema','--out',join(root,'schema')],{env,timeout:30000,stdio:'ignore'})
  assert.equal(generated.status,0,'Generate local app-server protocol schema')
  const schema=async name=>JSON.parse(await readFile(join(root,'schema','v2',name+'.json'),'utf8'))
  const turn=await schema('TurnStartParams')
  assert.ok(turn.properties.clientUserMessageId,'CLI protocol does not support client message correlation')
  const events=await schema('ItemCompletedNotification')
  const item=events.definitions.ThreadItem.oneOf.find(x=>x.properties?.type?.enum?.includes('userMessage'))
  assert.ok(item?.properties.clientId,'CLI protocol does not expose authoritative client message correlation')
  console.log('PASS: real CLI schema exposes turn/start.clientUserMessageId and userMessage.clientId')
  const port=await new Promise((resolve,reject)=>{
    const server=createServer();server.once('error',reject)
    server.listen(0,'127.0.0.1',()=>{const p=server.address().port;server.close(()=>resolve(p))})
  })
  child=spawn(cli,['app-server','--listen','ws://127.0.0.1:'+port],{env,stdio:'ignore',windowsHide:true})
  let exited=false
  child.on('error',()=>{exited=true});child.on('exit',()=>{exited=true})
  for(let i=0;i<40&&!exited;i++){
    try{conn=await openHostedAppServerConnection(port);break}catch{await wait(250)}
  }
  assert.ok(conn,'isolated real app-server did not initialize')
  console.log('PASS: local real app-server WebSocket initialize/initialized')
  console.log('No credentials, thread/start, turn/start, or model request made.')
}finally{
  conn?.close()
  if(child){
    const done=child.exitCode!==null||child.signalCode!==null?Promise.resolve():new Promise(resolve=>child.once('exit',resolve))
    child.kill()
    await Promise.race([done,wait(3000)])
  }
  await rm(root,{recursive:true,force:true,maxRetries:22,retryDelay:100})
}
