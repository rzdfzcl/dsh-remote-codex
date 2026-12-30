import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, mkdirSync, rmSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { taskGitOperation } from '../../src/tasks/task-delivery.mjs'

function setup(t) {
  const parent = mkdtempSync(join(realpathSync.native(tmpdir()),'dsh delivery-'))
  t.after(()=>rmSync(parent,{ recursive:true,force:true,maxRetries:3 }))
  const root = join(parent,'project')
  mkdirSync(root)
  const id = randomUUID()
  const cwd = join(parent,'dsh-task-'+id)
  const branch = 'dsh/task-'+id
  const run = (dir,...args) => execFileSync('git',args,{ cwd:dir,encoding:'utf8',windowsHide:true,stdio:'pipe' }).trim()
  const git = (...args) => run(cwd,...args)
  const write = (file,content) => writeFileSync(join(cwd,file),content)
  run(root,'init','-b','main')
  run(root,'config','user.name','Test')
  run(root,'config','user.email','test@example.org')
  run(root,'config','commit.gpgsign','false')
  for (const file of ['keep','one','two','remove']) writeFileSync(join(root,file),'original')
  run(root,'add','.')
  run(root,'commit','-m','initial')
  const base = run(root,'rev-parse','HEAD')
  run(root,'worktree','add','-b',branch,cwd,base)
  writeFileSync(join(root,'one'),'original dirty checkout')
  const task = { root,cwd,branch,base,id }
  const review = () => taskGitOperation(task,{ op:'review' })
  const perform = ({ signature,head,repo },op,paths,run) =>
    taskGitOperation(task,{ op,signature,head,repo,paths,message:'only reviewed files' },run)
  return { task,git,write,review,perform }
}

test('selected commit preserves unrelated staged and unstaged edits and handles literal paths',t=>{
  const {task,git,write,review,perform} = setup(t)
  write('keep','keep staged')
  git('add','keep')
  write('keep','keep working')
  write('one','selected')
  write('two','unselected')
  write('新 [a].txt','new')
  write('data.bin',Buffer.from([0,1,2]))
  unlinkSync(join(task.cwd,'remove'))
  const before = review()
  assert.equal(before.files.find(f=>f.path==='data.bin').binary,true)
  assert.equal(perform(before,'preview',['新 [a].txt']).text,'new')
  const {sha} = perform(before,'commit',['one','新 [a].txt','remove'])
  assert.equal(sha,git('rev-parse','HEAD'))
  assert.equal(git('show','HEAD:one'),'selected')
  assert.equal(git('show','HEAD:新 [a].txt'),'new')
  assert.equal(git('show','HEAD:keep'),'original')
  assert.equal(git('show',':keep'),'keep staged')
  assert.equal(readFileSync(join(task.cwd,'keep'),'utf8'),'keep working')
  assert.equal(readFileSync(join(task.root,'one'),'utf8'),'original dirty checkout')
  assert.equal(git('show','HEAD:two'),'original')
  assert.equal(git('diff','--cached','--name-only'),'keep')
  const after = review()
  assert.deepEqual(after.committedFiles.map(row=>row.path).sort(),['one','remove','新 [a].txt'])
  assert.deepEqual(after.files.map(row=>row.path).sort(),['data.bin','keep','two'])
  assert.throws(()=>perform(before,'commit',['two']),/stale/)
})

test('restore only discards an explicitly reviewed unstaged modification',t=>{
  const {task,git,write,review,perform} = setup(t)
  write('one','staged')
  git('add','one')
  write('one','unstaged')
  const first = review()
  const preview = perform(first,'preview',['one'])
  assert.match(preview.staged,/\+staged/)
  assert.match(preview.unstaged,/\+unstaged/)
  write('one','late write')
  assert.throws(()=>perform(first,'restore',['one']),/stale/)
  const second = review()
  assert.throws(()=>perform(second,'commit',['../project/one']),/Invalid/)
  assert.throws(()=>perform(second,'commit',['*']),/Invalid/)
  perform(second,'restore',['one'])
  assert.equal(readFileSync(join(task.cwd,'one'),'utf8'),'staged')
  assert.equal(git('show',':one'),'staged')
  git('switch','-c','different')
  assert.throws(()=>perform(second,'commit',['one']),/branch/)
})

test('a commit hook cannot add an unselected file to the task branch',t=>{
  const { task,git,write,review,perform } = setup(t)
  const hooks = join(task.root,'.git','hooks')
  git('config','core.hooksPath',hooks)
  writeFileSync(join(hooks,'pre-commit'),'#!/bin/sh\ngit add -- two\n',{ mode:0o755 })
  write('one','selected')
  write('two','unexpected')
  const before = review()
  assert.throws(()=>perform(before,'commit',['one']),/hook/)
  assert.equal(git('rev-parse','HEAD'),task.base)
  assert.equal(git('diff','--cached','--name-only'),'')
  assert.equal(git('diff','--name-only'),'one\ntwo')
})

test('publish uses the reviewed task SHA, reuses an existing PR and never pushes the original checkout',t=>{
  const { task,git,write,review,perform } = setup(t)
  const bare = join(dirname(task.root),'origin.git')
  git('init','--bare',bare)
  git('remote','add','origin','https://github.com/demo/review.git')
  write('one','reviewed')
  const {sha} = perform(review(),'commit',['one'])
  write('two','not for delivery')
  const snapshot = review()
  assert.equal(snapshot.repo,'demo/review')
  const url = 'https://github.com/demo/review/pull/12'
  let pr,creates = 0,pushes = 0
  const invoke = (cwd,binary,args,options) => {
    if (binary === 'gh') {
      assert.ok(args.includes('demo/review'))
      assert.ok(args.includes(task.branch))
      if (args[1] === 'list') return JSON.stringify(pr ? [pr] : [])
      assert.equal(args[1],'create')
      creates++
      pr = { headRefName:task.branch,headRefOid:sha,isCrossRepository:false,state:'OPEN',url }
      throw new Error('response lost after create')
    }
    assert.equal(binary,'git')
    if (args[0] === 'push') {
      pushes++
      assert.equal(args.at(-1),sha+':refs/heads/'+task.branch)
      assert.equal(args.at(-2),'origin')
      assert.equal(args.some(arg=>arg.startsWith('--force')),false)
      args = [...args.slice(0,-2),bare,args.at(-1)]
    }
    return execFileSync(binary,args,{ cwd,encoding:'utf8',windowsHide:true,stdio:'pipe',input:options?.input })
  }
  assert.throws(()=>perform(snapshot,'publish',undefined,invoke),/response lost/)
  assert.deepEqual(perform(snapshot,'publish',undefined,invoke),{sha,url})
  assert.equal(creates,1)
  assert.equal(pushes,1)
  assert.equal(git('--git-dir='+bare,'rev-parse','refs/heads/'+task.branch),sha)
  assert.equal(git('--git-dir='+bare,'show',sha+':two'),'original')
  git('remote','set-url','origin','https://github.com/demo/other.git')
  assert.throws(()=>perform(snapshot,'publish',undefined,invoke),/Invalid delivery target/)
  assert.equal(pushes,1)
})

test('SSH helper accepts data over stdin without interpolating request strings',async t=>{
  const { task,write,git } = setup(t)
  const { runTaskGit } = await import('../../src/tasks/task-workspaces.js')
  const local = async (_,command,{input}) => {
    assert.equal(command,'node --input-type=module -')
    assert.equal(input.includes('deliberate message'),false)
    const stdout = execFileSync(process.execPath,['--input-type=module','-'],{
      input,encoding:'utf8',windowsHide:true,stdio:'pipe',
    })
    return {exitCode:0,stdout}
  }
  write('one','changed')
  const { head,signature } = await runTaskGit({},task,{op:'review'},local)
  const message = "deliberate message ' & 中文"
  const result = await runTaskGit({},task,{op:'commit',head,signature,paths:['one'],message},local)
  assert.equal(result.sha,git('rev-parse','HEAD'))
  assert.equal(git('log','-1','--format=%s'),message)
})
