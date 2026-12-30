import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { ensureHostedWorkspace } from '../../src/hosted/hosted-workspace.js'

function setup(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-workspace-'))
  const sourceRoot = join(dir, 'source'), taskRoot = join(dir, 'tasks')
  mkdirSync(sourceRoot)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  git(sourceRoot, 'init', '-b', 'main')
  git(sourceRoot, 'config', 'user.name', 'Test')
  git(sourceRoot, 'config', 'user.email', 'test@example.invalid')
  writeFileSync(join(sourceRoot,'file'), 'base')
  git(sourceRoot, 'add', '.')
  git(sourceRoot, 'commit', '-m', 'base')
  const base = git(sourceRoot, 'rev-parse', 'HEAD')
  writeFileSync(join(sourceRoot,'file'), 'dirty source')
  return { sourceRoot, taskRoot, projectId: 'project', git, base }
}
test('separate requests create separate task worktrees and retry preserves local edits and original base', async t => {
  const f = setup(t)
  const a = await ensureHostedWorkspace({ ...f, requestId: 'a' })
  const b = await ensureHostedWorkspace({ ...f, requestId: 'b' })
  assert.notEqual(a.cwd, b.cwd)
  assert.equal(a.baseSha, f.base)
  assert.equal(readFileSync(join(a.cwd,'file'),'utf8'),'base')
  writeFileSync(join(a.cwd,'file'),'task a')
  assert.equal(readFileSync(join(b.cwd,'file'),'utf8'),'base')
  assert.equal(readFileSync(join(f.sourceRoot,'file'),'utf8'),'dirty source')
  f.git(f.sourceRoot, 'add', 'file')
  f.git(f.sourceRoot, 'commit', '-m', 'source update')
  assert.deepEqual(await ensureHostedWorkspace({ ...f, requestId: 'a' }), a)
  assert.equal(readFileSync(join(a.cwd,'file'),'utf8'),'task a')
})
test('changed worktree branch is not reset and overlapping roots are rejected', async t => {
  const f = setup(t)
  const a = await ensureHostedWorkspace({ ...f, requestId:'a' })
  f.git(a.cwd, 'switch', '-c', 'different')
  await assert.rejects(() => ensureHostedWorkspace({ ...f, requestId:'a' }), /branch mismatch/)
  assert.equal(f.git(a.cwd,'branch','--show-current'),'different')
  await assert.rejects(() => ensureHostedWorkspace({ ...f, requestId: 'bad', taskRoot: join(f.sourceRoot,'tasks') }), /separate/)
})
