import test from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { chooseIsolation, enterTask, taskStatus, inspectTask } from './task-workspaces.js'

function setup(t) {
  // Git expands Windows 8.3 aliases in --show-toplevel.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh task-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(root, { recursive: true, force: true })
  })
  const repo = join(root, 'project')
  mkdirSync(repo)
  const target = { serverId: 'test', remotePath: repo, isWindows: process.platform === 'win32' }
  const run = async (_, { cwd, args }) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
    return { code: r.status, stdout: r.stdout, stderr: r.stderr }
  }
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'file'), 'base')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-m', 'base')
  writeFileSync(join(repo, 'file'), 'dirty')
  return { target, git, run, start: (id, opts = {}) => enterTask(id, target, { run, ...opts }) }
}

test('separate branches preserve the source and resume the original dirty worktree', async t => {
  const { target, start, run, git } = setup(t)
  for (const id of ['a', 'b']) chooseIsolation(id, target, true)
  const [a, b] = await Promise.all([start('a'), start('b')])
  assert.notEqual(a.cwd, b.cwd)
  assert.equal(readFileSync(join(a.cwd, 'file'), 'utf8'), 'base')
  writeFileSync(join(a.cwd, 'file'), 'solution A')
  writeFileSync(join(b.cwd, 'file'), 'solution B')
  writeFileSync(join(a.cwd, 'new.txt'), 'new')
  assert.equal(readFileSync(join(target.remotePath, 'file'), 'utf8'), 'dirty')
  const changes = await inspectTask('a', target, run)
  assert.match(changes.diff, /solution A/)
  assert.doesNotMatch(changes.diff, /solution B/)
  assert.match(changes.untracked, /new.txt/)
  assert.equal(taskStatus('a').base, git('rev-parse', 'HEAD'))
  a.release()
  b.release()
  assert.throws(() => chooseIsolation('a', target, false))
  const again = await start('a')
  assert.equal(again.cwd, a.cwd)
  again.release()
  git('-C', a.cwd, 'switch', '-c', 'other')
  await assert.rejects(start('a'), /branch/i)
})

test('queue cancellation and duplicate starts cannot consume a slot', async t => {
  const { target, start } = setup(t)
  for (const id of ['one', 'two', 'three']) chooseIsolation(id, target, true)
  const first = await start('one', { limit: 1 })
  await assert.rejects(start('one'), /busy/)
  const controller = new AbortController()
  const second = start('two', { limit: 1, signal: controller.signal })
  const third = start('three', { limit: 1 })
  assert.equal(taskStatus('three').position, 2)
  controller.abort()
  await assert.rejects(second, { name: 'AbortError' })
  assert.equal(taskStatus('three').position, 1)
  first.release()
  const last = await third
  last.release()
  assert.equal((await start('plain')).cwd, target.remotePath)
})
