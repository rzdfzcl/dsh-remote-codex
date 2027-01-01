import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inspectWorkspace, isRemoteProjectWorkspace } from '../../src/remote/remote-context.js'

test('workspace routing distinguishes a remote project placeholder from a local folder', t => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-kind-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  })

  const local = join(root, 'local')
  mkdirSync(local, { recursive: true })
  assert.deepEqual(inspectWorkspace(local), { kind: 'local' })
  assert.equal(isRemoteProjectWorkspace(local), false)

  const remote = join(root, 'remote')
  mkdirSync(remote, { recursive: true })
  writeFileSync(join(remote, '.codex-workspace.json'), JSON.stringify({
    version: 2,
    serverId: 's1',
    remotePath: '/srv/app',
    projectName: 'App',
  }))
  assert.equal(isRemoteProjectWorkspace(remote), true)
  const info = inspectWorkspace(remote)
  assert.equal(info.kind, 'remote-project')
  assert.equal(info.meta.remotePath, '/srv/app')
  assert.equal(info.meta.projectName, 'App')
})
