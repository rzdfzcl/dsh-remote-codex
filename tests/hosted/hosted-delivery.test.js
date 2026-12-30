import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync,unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { hostedChanges, previewHostedDelivery, deliverHostedTask, runLocalTaskGit, localGitEnvironment } from '../../src/hosted/hosted-delivery.js'
const branch = 'dsh/task-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

function setup(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-delivery-'))
  const repo = join(dir, 'repo'), workspace = join(dir, 'task')
  mkdirSync(repo)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(repo, 'a.txt'), 'base a')
  writeFileSync(join(repo, 'b.txt'), 'base b')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'base')
  const baseSha = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'worktree', 'add', '-b', branch, workspace, baseSha)
  writeFileSync(join(workspace, 'a.txt'), 'edited a')
  writeFileSync(join(workspace, 'b.txt'), 'edited b')
  writeFileSync(join(workspace, 'new.txt'), 'new content')
  writeFileSync(join(repo, 'a.txt'), 'untouched source edit')
  const task = { workspace, branch, baseSha }
  const destination = { repository: 'owner/project', baseBranch: 'main' }
  const calls = []
  let ref = null, pr = null
  const publisher = {
    async lookupBranch() { return ref },
    async pushBranch(args) { calls.push(['push', args]); ref = args.head },
    async findPullRequest() { return pr },
    async createPullRequest(args) { calls.push(['pr', args]); return pr = { branch: args.branch, baseBranch: args.baseBranch, head: args.head, url: 'https://example.invalid/pr/1' } },
  }
  return { repo, workspace, task, git, destination, publisher, calls }
}
test('hosted review separates staged, committed and working changes without writing the index',async t=>{
  const {git,workspace,task}=setup(t)
  git(workspace,'add','a.txt')
  git(workspace,'commit','-m','first')
  writeFileSync(join(workspace,'a.txt'),'staged version')
  git(workspace,'add','a.txt')
  writeFileSync(join(workspace,'a.txt'),'unstaged version')
  unlinkSync(join(workspace,'b.txt'))
  const path='资料 空格.txt'
  writeFileSync(join(workspace,path),'新内容')
  const before=git(workspace,'status','--porcelain')
  const list=await hostedChanges({task})
  assert.equal(list.blocked,'staged')
  assert.equal(list.files.find(f=>f.path==='a.txt').committed,true)
  assert.equal(list.files.find(f=>f.path==='b.txt').deleted,1)
  assert.equal(list.files.find(f=>f.path===path).untracked,true)
  assert.doesNotMatch(JSON.stringify(list),/新内容|unstaged version/)
  const detail=await hostedChanges({task,path:'a.txt'})
  assert.match(detail.committed,/\+edited a/)
  assert.match(detail.staged,/\+staged version/)
  assert.match(detail.working,/\+unstaged version/)
  assert.match((await hostedChanges({task,path})).working,/新内容/)
  await assert.rejects(hostedChanges({task,path:'../outside'}),/Invalid selected/)
  await assert.rejects(hostedChanges({task,path:'unrelated'}),/Unknown task change/)
  assert.equal(git(workspace,'status','--porcelain'),before)
  writeFileSync(join(workspace,'a.txt'),Buffer.from([0,1,2,3]))
  assert.equal((await hostedChanges({task})).files.find(f=>f.path==='a.txt').binary,true)
})

test('owner-approved selective delivery preserves original and unrelated edits', async t => {
  const f = setup(t)
  const preview = await previewHostedDelivery({ task: f.task, paths: ['a.txt', 'new.txt'] })
  assert.match(preview.diff, /edited a/)
  assert.doesNotMatch(preview.diff, /edited b/)
  assert.equal(preview.newFileHashes.length, 1)
  let approval
  const result = await deliverHostedTask({ ...f, preview, message: 'selected change', authorize: value => { approval = value; return true } })
  assert.deepEqual(approval.selected, ['a.txt', 'new.txt'])
  assert.equal(f.git(f.workspace, 'show', '--format=', '--name-only', 'HEAD'), 'a.txt\nnew.txt')
  assert.equal(f.git(f.workspace, 'status', '--short'), 'M b.txt')
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'untouched source edit')
  assert.equal(f.calls[0][1].force, false)
  assert.match(result.url, /pr\/1/)
  const next = await previewHostedDelivery({ task: f.task, paths: ['a.txt', 'new.txt'] })
  await deliverHostedTask({ ...f, preview: next, message: 'selected change', authorize: () => true })
  assert.equal(f.calls.length, 2, 'retry did not push or open another PR')
})

test('preview changes, unsafe paths, staged files and unselected commits are rejected', async t => {
  const f = setup(t)
  const preview = await previewHostedDelivery({ task: f.task, paths: ['a.txt'] })
  writeFileSync(join(f.workspace, 'a.txt'), 'changed since preview')
  await assert.rejects(() => deliverHostedTask({ ...f, preview, message: 'change', authorize: () => true }), /review again/)
  await assert.rejects(() => previewHostedDelivery({ task: f.task, paths: ['../private'] }), /Invalid selected/)
  f.git(f.workspace, 'add', 'b.txt')
  await assert.rejects(() => previewHostedDelivery({ task: f.task, paths: ['a.txt'] }), /staged/)
  f.git(f.workspace, 'commit', '-m', 'other')
  await assert.rejects(() => previewHostedDelivery({ task: f.task, paths: ['a.txt'] }), /unselected/)
  assert.equal(f.calls.length, 0)
})

test('denied or stale approval never commits, pushes or opens PR', async t => {
  const f = setup(t)
  const preview = await previewHostedDelivery({ task: f.task, paths: ['a.txt'] })
  await assert.rejects(() => deliverHostedTask({ ...f, preview, message: 'change', authorize: () => false }), /not authorized/)
  assert.equal(f.git(f.workspace, 'rev-parse', 'HEAD'), preview.head)
  await assert.rejects(() => deliverHostedTask({ ...f, preview, message: 'change', authorize: () => {
    writeFileSync(join(f.workspace, 'a.txt'), 'changed during approval')
    return true
  } }), /review again/)
  assert.equal(f.git(f.workspace, 'rev-parse', 'HEAD'), preview.head)
  assert.equal(f.calls.length, 0)
})

test('changed selected content during commit cannot be published', async t => {
  const f = setup(t)
  const preview = await previewHostedDelivery({ task: f.task, paths: ['a.txt'] })
  const run = async (cwd, args) => {
    if (args.includes('commit')) writeFileSync(join(f.workspace, 'a.txt'), 'unreviewed racing content')
    return runLocalTaskGit(cwd, args)
  }
  await assert.rejects(() => deliverHostedTask({ ...f, preview, message: 'change', authorize: () => true, run }), /differs from approved/)
  assert.equal(f.calls.length, 0)
})

test('hosted credentials and Git workspace overrides are not inherited by Git subprocesses', () => {
  const env = localGitEnvironment({ PATH: '/bin', HOME: '/home/user', DSH_HOSTED_TASK_KEY: 'secret', DSH_HOSTED_TASK_TOKEN: 'secret',
    OPENAI_API_KEY: 'secret', GIT_DIR: '/other', GIT_TERMINAL_PROMPT: '1' })
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/user', GIT_TERMINAL_PROMPT: '0' })
})
