import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  registerCodexWorkspaceWriteBack, syncCodexWorkspaces, serverWorkspaceDir,
  projectDirName, writeWorkspaceMeta, listProjectMetas,
} from '../../src/server/server-config.js'

function fixture(t) {
  const old = process.env.DSH_HOME
  const home = process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'workspace-delete-'))
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const server = { id: 's', dirName: 'srv', host: 'example' }
  const rows = new Map()
  const calls = [], warnings = []
  let handler, next = 0
  const emit = change => handler({ domain: 'workspace', ...change })
  const registry = {
    get: id => rows.get(id),
    list: () => [...rows.values()],
    resolveByPath: path => registry.list().find(row => row.path === path),
    create(path, title) {
      const row = { id: String(++next), path, title }
      rows.set(row.id, row)
      return row
    },
    delete(id, rollback = false) {
      emit({ table: '', operation: 'put', value: { pendingMutation: { operation: 'delete', workspaceId: id } } })
      let result
      if (!rollback) {
        rows.delete(id)
        result = emit({ table: 'workspaces', operation: 'deleted', key: id })
      }
      emit({ table: '', operation: 'put', value: {} })
      return result
    },
  }
  const ctx = {
    get: name => name === 'workspaceRegistry' ? registry : undefined,
    on: (name, fn) => { handler = fn },
    effect: fn => t.after(fn()),
    logger: { warn: message => warnings.push(message) },
  }
  const remote = {
    groups: [{ id: 'p', name: 'app', roots: ['/app'] }],
    target: (_, s) => s.host,
    list: () => remote.groups,
    config: () => [{ path: '/app' }],
    delete(host, id) {
      calls.push([host, id])
      if (remote.offline) throw new Error('offline')
      remote.groups = remote.groups.filter(group => group.id !== id)
    },
  }
  registerCodexWorkspaceWriteBack(ctx, { servers: [server] }, remote)
  async function sync() {
    const result = (await syncCodexWorkspaces(ctx, [server], remote)).servers[0]
    assert.equal(result.error, undefined)
    return result.children
  }
  return { sync, registry, remote, calls, warnings, server }
}

test('committed deletion removes the cloud project and an empty list stays empty', async t => {
  const { sync, registry, calls, remote } = fixture(t)
  const [app] = await sync()
  await registry.delete(app.id, true)
  assert.deepEqual(calls, [])
  const deletion = registry.delete(app.id)
  const pull = sync()
  await deletion
  assert.deepEqual(calls, [['example', 'p']])
  assert.deepEqual(await pull, [])
  remote.groups = [{ id: 'new', roots: ['/app'] }]
  assert.equal((await sync()).length, 1)
})

test('offline deletion retries on sync and does not restore manual markers', async t => {
  const { sync, registry, calls, remote, warnings, server } = fixture(t)
  const dir = serverWorkspaceDir(server)
  writeWorkspaceMeta(join(dir, projectDirName('/app')), server, { path: '/app', manualRemote: true })
  const [app] = await sync()
  remote.offline = true
  await registry.delete(app.id)
  assert.equal(warnings.length, 1)
  remote.offline = false
  assert.deepEqual(await sync(), [])
  assert.deepEqual(await sync(), [])
  assert.deepEqual(listProjectMetas(dir, server.id), [])
  assert.deepEqual(calls, [['example', 'p'], ['example', 'p']])
})

test('sync cleanup and ordinary local deletion never issue project/delete', async t => {
  const { sync, registry, calls, remote } = fixture(t)
  await sync()
  remote.groups = []
  assert.deepEqual(await sync(), [])
  await registry.delete(registry.create(tmpdir(), 'local').id)
  assert.deepEqual(calls, [])
})

test('legacy config roots stay removed without changing trust settings', async t => {
  const { sync, registry, calls, remote } = fixture(t)
  remote.list = () => { throw new Error('method not found') }
  const [app] = await sync()
  await registry.delete(app.id)
  assert.deepEqual(await sync(), [])
  assert.deepEqual(calls, [])
})

test('a stale project list arriving during deletion cannot recreate the workspace', async t => {
  const { sync, registry, calls, remote } = fixture(t)
  const [app] = await sync()
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  remote.list = () => {
    started.resolve()
    return response.promise
  }
  const pull = sync()
  await started.promise
  const deletion = registry.delete(app.id)
  response.resolve(remote.groups)
  assert.deepEqual(await pull, [])
  await deletion
  assert.deepEqual(calls, [['example', 'p']])
})

test('failed retries keep the deleted project hidden while other projects sync', async t => {
  const { sync, registry, calls, remote } = fixture(t)
  remote.groups[0].roots.push('/second')
  const [app] = await sync()
  remote.offline = true
  await registry.delete(app.id)
  remote.groups.push({ id: 'q', name: 'other', roots: ['/other'] })
  assert.deepEqual((await sync()).map(row => row.title), ['other'])
  assert.deepEqual(calls, [['example', 'p'], ['example', 'p']])
})
