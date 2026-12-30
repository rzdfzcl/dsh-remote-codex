import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDockerEnvironmentRunner} from '../../src/hosted/hosted-docker-runner.js'
function setup(t){
 const root=mkdtempSync(join(tmpdir(),'dsh-docker-')),configDir=join(root,'config'),cwd=join(root,'workspace'),cache=join(root,'cache')
 mkdirSync(cwd);mkdirSync(cache)
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 const image='registry.example.invalid/node@sha256:'+'a'.repeat(64),calls=[]
 const run=async args=>{
  calls.push(args)
  if(args.includes('inspect'))return {exitCode:0,stdout:JSON.stringify({RepoDigests:[image],Os:'linux',Architecture:'amd64'})}
  if(args.includes('--version'))return {exitCode:0,stdout:'v24.24.0'}
  return {exitCode:0}
 }
 return {root,configDir,cwd,cache,image,calls,run}
}
test('pinned local Docker runner enforces network, read-only root, non-root uid and bounded mounts',async t=>{
 const f=setup(t)
 const runner=await createDockerEnvironmentRunner(f)
 assert.deepEqual(await runner.probeRuntime('node'),{platform:'linux',arch:'amd64',version:'24.24.0'})
 await runner.run({argv:['npm','ci'],cwd:f.cwd,network:'allow',phase:'setup',caches:[{path:'.cache/npm',directory:f.cache}]})
 await runner.run({argv:['node','--test'],cwd:f.cwd,network:'deny',phase:'test'})
 const setupArgs=f.calls.at(-2),testArgs=f.calls.at(-1),probe=f.calls[1]
 assert.equal(setupArgs[setupArgs.indexOf('--network')+1],'bridge')
 assert.equal(testArgs[testArgs.indexOf('--network')+1],'none')
 assert.equal(probe[probe.indexOf('--network')+1],'none')
 for(const args of [setupArgs,testArgs]){
  assert.ok(args.includes('--pull=never'));assert.ok(args.includes('--read-only'))
  assert.ok(args.includes('no-new-privileges'));assert.ok(args.includes('ALL'));assert.ok(args.includes('1000:1000'))
  assert.ok(!args.includes('--privileged'));assert.ok(!args.includes('--env-file'))
  assert.ok(args.some(x=>x.includes('target=/workspace')))
 }
 await assert.rejects(()=>runner.run({argv:['node','--test'],cwd:f.cwd,network:'allow',phase:'test'}),/Invalid/)
 await assert.rejects(()=>runner.run({argv:['npm','ci'],cwd:f.cwd,network:'deny',phase:'setup',caches:[{path:'../escape',directory:f.cache}]}),/Unsafe/)
})
test('missing/mismatching images, remote Docker sockets and root user fail closed',async t=>{
 const f=setup(t)
 await assert.rejects(()=>createDockerEnvironmentRunner({...f,image:'node:latest'}),/digest/)
 await assert.rejects(()=>createDockerEnvironmentRunner({...f,dockerHost:'tcp://example.invalid:2375'}),/non-root/)
 await assert.rejects(()=>createDockerEnvironmentRunner({...f,uid:0}),/non-root/)
 await assert.rejects(()=>createDockerEnvironmentRunner({...f,run:async()=>({exitCode:1})}),/not installed/)
 await assert.rejects(()=>createDockerEnvironmentRunner({...f,run:async()=>({exitCode:0,stdout:'{}'})}),/not verified/)
})
