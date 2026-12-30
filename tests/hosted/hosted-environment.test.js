import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeHostedEnvironment, planHostedEnvironment, initializeHostedEnvironment } from '../../src/hosted/hosted-environment.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-environment-'))
  const workspace = join(root, 'repo'), cacheRoot = join(root, 'cache')
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'lock.json'), 'initial')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = {
    schemaVersion: 1, version: '1', runtime: { name: 'node', version: '24.24.0' },
    setup: [['npm', 'ci']], test: [['node', '--test']], lockfiles: ['lock.json'], cacheDirs: ['.cache/npm'], network: 'setupOnly',
  }
  const calls = []
  const runner = {
    networkIsolation: true, workspaceIsolation: true,
    async probeRuntime() { return { platform: 'linux', arch: 'x64', version: '24.24.0' } },
    async run(command) { calls.push(command); return { exitCode: 0 } },
  }
  return { root, workspace, cacheRoot, config, calls, runner }
}

test('fingerprint includes configuration, runtime, platform, architecture and lockfile content', async t => {
  const f = fixture(t)
  const args = { workspace: f.workspace, platform: 'linux', arch: 'x64', runtimeVersion: '24.24.0' }
  const first = await planHostedEnvironment(f.config, args)
  assert.deepEqual(await planHostedEnvironment(f.config, args), first)
  assert.notEqual((await planHostedEnvironment(f.config, { ...args, platform: 'win32' })).cacheKey, first.cacheKey)
  assert.notEqual((await planHostedEnvironment(f.config, { ...args, arch: 'arm64' })).cacheKey, first.cacheKey)
  assert.notEqual((await planHostedEnvironment({ ...f.config, version: '2' }, args)).cacheKey, first.cacheKey)
  writeFileSync(join(f.workspace, 'lock.json'), 'changed')
  assert.notEqual((await planHostedEnvironment(f.config, args)).cacheKey, first.cacheKey)
  await assert.rejects(() => planHostedEnvironment(f.config, { ...args, runtimeVersion: 'wrong' }), /mismatch/)
})

test('cold and warm caches share a key but do not skip worktree setup; test network is denied', async t => {
  const f = fixture(t)
  const a = await initializeHostedEnvironment(f)
  const b = await initializeHostedEnvironment(f)
  assert.deepEqual(a, b)
  assert.equal(f.calls.length, 4)
  assert.deepEqual(f.calls.map(c => [c.phase, c.network]), [['setup', 'allow'], ['test', 'deny'], ['setup', 'allow'], ['test', 'deny']])
  assert.deepEqual(f.calls[0].argv, ['npm', 'ci'])
  assert.deepEqual(f.calls[0].caches, f.calls[2].caches)
  writeFileSync(join(f.workspace, 'lock.json'), 'new')
  const c = await initializeHostedEnvironment(f)
  assert.notEqual(c.cacheKey, a.cacheKey)
  assert.notDeepEqual(f.calls[4].caches, f.calls[0].caches)
})

test('unsafe paths, unknown fields, shell strings and missing isolation are rejected', async t => {
  const f = fixture(t)
  for (const path of ['../secret', 'C:\\secret', '/tmp', 'a/../b']) {
    assert.throws(() => normalizeHostedEnvironment({ ...f.config, lockfiles: [path] }), /inside project/)
  }
  assert.throws(() => normalizeHostedEnvironment({ ...f.config, password: 'no' }), /fields/)
  assert.throws(() => normalizeHostedEnvironment({ ...f.config, setup: ['npm ci'] }), /argv/)
  await assert.rejects(() => initializeHostedEnvironment({ ...f, runner: { ...f.runner, networkIsolation: false } }), /isolated/)
  await assert.rejects(() => initializeHostedEnvironment({ ...f, cacheRoot: join(f.workspace, 'cache') }), /outside/)
})

test('escaping symlink lockfiles fail closed and changed snapshots are not executed', async t => {
  const f = fixture(t)
  writeFileSync(join(f.root, 'outside'), 'sensitive')
  try { symlinkSync(join(f.root, 'outside'), join(f.workspace, 'link')) } catch (error) {
    if (process.platform !== 'win32') throw error
    t.skip('Windows symlink privilege unavailable')
    return
  }
  await assert.rejects(() => initializeHostedEnvironment({ ...f, config: { ...f.config, lockfiles: ['link'] } }), /escapes/)
  await assert.rejects(() => initializeHostedEnvironment({ ...f, expectedCacheKey: 'stale' }), /snapshot changed/)
  assert.equal(f.calls.length, 0)
})

test('setup failure prevents validation commands and fails initialization', async t => {
  const f = fixture(t)
  const runner = { ...f.runner, async run(command) { f.calls.push(command); return { exitCode: 2 } } }
  await assert.rejects(() => initializeHostedEnvironment({ ...f, runner }), /setup command failed/)
  assert.deepEqual(f.calls.map(c => c.phase), ['setup'])
})
