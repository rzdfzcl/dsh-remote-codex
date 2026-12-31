import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {openHostedTaskHost} from '../../src/hosted/hosted-task-host.js'
import {ensureHostedWorkspace} from '../../src/hosted/hosted-workspace.js'

for (const lost of [false,true]) test(lost?'lost PR acknowledgement survives restart without republishing':'hosted delivery requires exact owner preview token and explicitly confirmed destination',async t=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-delivery-host-')),source=join(root,'repo')
 mkdirSync(source)
 const git=(cwd,...args)=>{const r=spawnSync('git',args,{cwd,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim()}
 git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid')
 writeFileSync(join(source,'file'),'base');git(source,'add','.');git(source,'commit','-m','base')
 let turnStatus='inProgress',worktree,remoteHead=null,pr=null,pushes=0
 let creates=0
 const config={
  root:join(root,'state'),key:randomBytes(32),serverId:'remote',
  authorize(context,capability){return context==='owner'&&capability.projectId==='repo'?'owner':null},
  resolveWorkspace:async({requestId,projectId})=>{worktree=await ensureHostedWorkspace({sourceRoot:source,taskRoot:join(root,'tasks'),requestId,projectId});return worktree},
  async connect(_,options){return{close(){options.onClose()},async request(method,args){
   if(method==='thread/start'||method==='thread/resume')return{thread:{id:'thread',cwd:worktree.cwd}}
   if(method==='turn/start')return{turn:{id:'turn'}}
   if(method==='thread/read')return{thread:{id:'thread',cwd:worktree.cwd,turns:[{id:'turn',status:turnStatus}]}}
   throw new Error('Unexpected method')
  }}},
  deliveryForTask:()=>({destination:{repository:'owner/repo',baseBranch:'main'},publisher:{
   async lookupBranch(){return remoteHead},
   async pushBranch(args){pushes++;remoteHead=args.head},
   async findPullRequest(){return pr},
   async createPullRequest(args){
    creates++
    pr={branch:args.branch,baseBranch:args.baseBranch,head:args.head,url:'https://github.com/owner/repo/pull/1'}
    if(lost)throw new Error('lost response')
    return pr
   },
  }}),
 }
 let host=openHostedTaskHost(config)
 t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true})})
 const task=await host.api.enqueue('owner','repo','request',{input:[{type:'text',text:'work'}]})
 await host.tick()
 await assert.rejects(()=>host.api.changes('owner','repo',task.id),/Review unavailable/)
 turnStatus='completed';await host.tick()
 writeFileSync(join(worktree.cwd,'file'),'changed')
 await assert.rejects(()=>host.api.changes('guest','repo',task.id),/denied/)
 const listing=await host.api.changes('owner','repo',task.id)
 assert.deepEqual(listing.files.map(file=>file.path),['file'])
 assert.match((await host.api.changes('owner','repo',task.id,'file')).working,/changed/)
 const preview=await host.api.previewDelivery('owner','repo',task.id,['file'],'approved change')
 assert.match(preview.diff,/changed/)
 const confirmation={confirmed:true,previewToken:preview.previewToken,fingerprint:preview.fingerprint,selected:preview.selected,destination:preview.destination,message:preview.message}
 await assert.rejects(()=>host.api.confirmDelivery('guest','repo',task.id,confirmation),/denied/)
 await assert.rejects(()=>host.api.confirmDelivery('owner','repo',task.id,{...confirmation,confirmed:false}),/confirmation/)
 await assert.rejects(()=>host.api.confirmDelivery('owner','repo',task.id,{...confirmation,message:'changed after preview'}),/preview expired or changed/)
 assert.equal(pushes,0)
 const confirm=()=>host.api.confirmDelivery('owner','repo',task.id,confirmation)
 let delivered
 if(lost){
  await assert.rejects(confirm(),/lost response/)
  await host.close()
  host=openHostedTaskHost(config)
  await assert.rejects(host.api.checkDelivery('guest','repo',task.id),/denied/)
  const check=()=>host.api.checkDelivery('owner','repo',task.id)
  const original=pr
  pr=null
  assert.equal((await check()).status,'unconfirmed')
  await assert.rejects(host.api.previewDelivery('owner','repo',task.id,['file'],'again'),/locked/)
  pr={...original,head:'a'.repeat(40)}
  await assert.rejects(check(),/identity/)
  pr=original
  delivered=(await check()).receipt
  assert.deepEqual((await check()).receipt,delivered)
  assert.equal(git(worktree.cwd,'rev-list','--count','HEAD'),'2')
 }else delivered=await confirm()
 assert.equal(creates,1)
 assert.deepEqual((await host.api.checkDelivery('owner','repo',task.id)).receipt,delivered)
 const events=await host.api.events('owner','repo',task.id,0,100)
 assert.deepEqual(events.filter(e=>e.type==='deliveryProgress').map(e=>e.phase),['committing','committed','pushing','pushed','creatingPR'])
 assert.doesNotMatch(JSON.stringify(events),/owner\/repo|approved change|github\.com/)
 assert.equal(delivered.url,'https://github.com/owner/repo/pull/1')
 assert.equal(pushes,1)
 await assert.rejects(()=>host.api.confirmDelivery('owner','repo',task.id,confirmation),/preview expired or changed/)
 assert.equal(pushes,1)
})
