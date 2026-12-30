import test from 'node:test'
import assert from 'node:assert/strict'
import {createHostedGitHubPublisher} from '../../src/hosted/hosted-github-publisher.js'
const head='a'.repeat(40),before='b'.repeat(40),branch='dsh/task-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
function fixture(){
 let ref=before,pr=null,remote='git@github.com:owner/repo.git'
 const calls=[],http=[]
 const target={repository:'owner/repo',branch,baseBranch:'main',head,message:'task delivery'}
 const run=async(_,args)=>{
  calls.push(args)
  if(args[0]==='remote')return {code:0,stdout:remote+'\n'}
  if(args[0]==='rev-parse')return {code:0,stdout:head}
  if(args[0]==='symbolic-ref')return {code:0,stdout:'refs/heads/'+branch}
  if(args[0]==='ls-remote')return {code:0,stdout:ref?ref+'\trefs/heads/'+branch+'\n':''}
  if(args[0]==='push'){ref=head;return {code:0,stdout:''}}
  throw new Error('Unexpected Git command')
 }
 const fetchImpl=async(url,options)=>{
  http.push({url,method:options.method,body:options.body})
  assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer fake-test-token')
  if(options.method==='GET')return {ok:true,json:async()=>pr?[pr]:[]}
  pr={number:1,html_url:'https://github.com/owner/repo/pull/1',
   head:{repo:{full_name:'owner/repo'},ref:branch,sha:head},
   base:{repo:{full_name:'owner/repo'},ref:'main'}}
  return {ok:true,json:async()=>pr}
 }
 return {target,calls,http,setRemote:r=>{remote=r},setRef:r=>{ref=r},
  publisher:createHostedGitHubPublisher({workspace:'/repo',repo:'owner/repo',readToken:()=> 'fake-test-token',run,fetchImpl})}
}
test('concrete publisher pushes exact head without force and reuses matching PR',async()=>{
 const f=fixture()
 assert.equal(await f.publisher.lookupBranch(f.target),before)
 await f.publisher.pushBranch({...f.target,previousHead:before,force:false})
 const push=f.calls.find(a=>a[0]==='push')
 assert.deepEqual(push,['push','--porcelain','origin',head+':refs/heads/'+branch])
 const pr=await f.publisher.createPullRequest(f.target)
 assert.equal(pr.url,'https://github.com/owner/repo/pull/1')
 assert.deepEqual(await f.publisher.createPullRequest(f.target),pr)
 assert.equal(f.http.filter(r=>r.method==='POST').length,1)
 assert.match(f.http[0].url,/^https:\/\/api\.github\.com\/repos\/owner\/repo\/pulls/)
})
test('remote mismatch, forced publish and changed remote head are rejected before external write',async()=>{
 const f=fixture()
 await assert.rejects(()=>f.publisher.pushBranch({...f.target,force:true,previousHead:before}),/Forced/)
 f.setRef('c'.repeat(40))
 await assert.rejects(()=>f.publisher.pushBranch({...f.target,force:false,previousHead:before}),/Remote branch changed/)
 f.setRemote('https://github.com/other/repo.git')
 await assert.rejects(()=>f.publisher.createPullRequest(f.target),/origin/)
 assert.equal(f.calls.filter(a=>a[0]==='push').length,0)
 assert.equal(f.http.length,0)
})
