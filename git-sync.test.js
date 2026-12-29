import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncGitSides } from './git-sync.js'

test('Git sync verifies both checkouts and bounds retries for late writes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const url = join(root, 'shared.git')
  function git(cwd, ...args) {
    const { status, stdout, stderr } = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
    assert.equal(status, 0, stderr)
    return stdout.trim()
  }
  git(root, 'init', '--bare', '-b', 'main', url)
  function checkout(label) {
    const dir = join(root, label)
    git(root, 'clone', url, dir)
    git(dir, 'config', 'merge.ff', 'false')
    return {
      label, dir,
      run(args, env) {
        const { status, stdout, stderr } = spawnSync('git', args, {
          cwd: dir, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env },
        })
        return { code: status, stdout, stderr }
      },
    }
  }
  const local = checkout('local')
  const remote = checkout('remote')
  const sync = () => syncGitSides(local, remote, {
    localBranch: 'main', localUrl: url, remoteUrl: url,
    localTrackingRemotes: ['origin'], remoteTrackingRemotes: ['origin'],
  })
  writeFileSync(join(local.dir, 'a'), 'local')
  writeFileSync(join(remote.dir, 'b'), 'remote')
  const run = remote.run
  let writes = 0
  remote.run = (...args) => {
    if (args[0][0] === 'status' && !writes++) writeFileSync(join(remote.dir, 'late'), 'edit')
    return run(...args)
  }
  assert.deepEqual(await sync(), { ok: true, branch: 'main', localCommitted: true, remoteCommitted: true })
  const head = git(url, 'rev-parse', 'main')
  for (const { dir } of [local, remote]) {
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(git(dir, 'rev-parse', 'origin/main'), head)
    assert.equal(git(dir, 'status', '--porcelain'), '')
    assert.equal(git(dir, 'show', 'HEAD:late'), 'edit')
  }
  await sync()
  assert.equal(git(url, 'rev-parse', 'main'), head)
  let count = 0
  remote.run = (...args) => {
    if (args[0][0] === 'status') writeFileSync(join(remote.dir, 'busy'), String(++count))
    return run(...args)
  }
  await assert.rejects(sync(), { code: 'GIT_SYNC_INCOMPLETE', message: /remote: .*busy/ })
  assert.equal(count, 2)
})
