import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {openHostedTaskHost} from '../../src/hosted/hosted-task-host.js'
import {ensureHostedWorkspace} from '../../src/hosted/hosted-workspace.js'

test('hosted delivery requires exact owner preview token and explicitly confirmed destination',async t=>{
 const root=mkdtempSync(join(tmpdir(),'dsh-delivery-host-')),source=join(root,'repo')
 mkdirSync(source)
 const git=(cwd,...args)=>{const r=spawnSync('git',args,{cwd,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim()}
 git(source,'init','-b','main');git(source,'config','user.name','Test');git(source,'config','user.email','test@example.invalid')
 writeFileSync(join(source,'file'),'base');git(source,'add','.');git(source,'commit','-m','base')
 let turnStatus='inProgress',worktree,remoteHead=null,pr=null,pushes=0
 const host=openHostedTaskHost({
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
   async createPullRequest(args){return pr={branch:args.branch,baseBranch:args.baseBranch,head:args.head,url:'https://github.com/owner/repo/pull/1'}},
  }}),
 })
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
 const delivered=await host.api.confirmDelivery('owner','repo',task.id,confirmation)
 assert.equal(delivered.url,'https://github.com/owner/repo/pull/1')
 assert.equal(pushes,1)
 await assert.rejects(()=>host.api.confirmDelivery('owner','repo',task.id,confirmation),/preview expired or changed/)
 assert.equal(pushes,1)
})
