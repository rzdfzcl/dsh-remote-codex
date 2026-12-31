import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mappedRemoteThread, registerSessionArchive, rememberRemoteTurn } from '../../src/codex/codex-sessions.js'
import { sharedThreadStore } from '../../src/codex/codex-threads.js'
import { serverWorkspaceDir, writeWorkspaceMeta } from '../../src/server/server-config.js'

test('DSH archive mirrors only the bound remote thread', async t => {
  const old = process.env.DSH_HOME
  const home = process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'archive-'))
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const server = { id: 's', host: 'host', dirName: 'one' }
  const cwd = join(serverWorkspaceDir(server), 'app')
  writeWorkspaceMeta(cwd, server, { path: '/app' })
  const warnings = [], calls = []
  let archive, closed = 0, remoteCwd = '/app', offline = false
  let onRead
  const ctx = {
    workspaceRegistry: { archivedSessionIds: ['history'] },
    fiber: { entry: { options: { config: { servers: [server] } } } },
    get: name => name === 'sessionPersistence' ? { stat: async () => ({ header: { cwd } }) } : undefined,
    on(name, handler) {
      assert.equal(name, 'domain/changed')
      archive = (...archivedSessionIds) => handler({
        domain: 'workspace', table: '', operation: 'put', value: { archivedSessionIds },
      })
    },
    logger: { warn: message => warnings.push(message) },
  }
  registerSessionArchive(ctx, async (target, id) => {
    assert.equal(target.serverId, 's')
    return {
      async request(method, params) {
        calls.push([method, params])
        if (method === 'thread/read') {
          await onRead?.()
          return { thread: { id, cwd: remoteCwd } }
        }
        if (offline) throw new Error('disconnected')
      },
      close() { closed++ },
    }
  })
  sharedThreadStore().set('history', 'old')
  await archive('history', 'local')
  assert.deepEqual(warnings, [])
  assert.deepEqual(calls, [])

  const target = { serverId: 's', remotePath: '/app' }
  await rememberRemoteTurn('saved', target, 'remote')
  await archive('history', 'local', 'saved')
  await archive('history', 'local', 'saved')
  assert.deepEqual(calls, [
    ['thread/read', { threadId: 'remote', includeTurns: false }],
    ['thread/archive', { threadId: 'remote' }],
  ])
  assert.equal(closed, 1)
  assert.equal(mappedRemoteThread('saved').threadId, 'remote')
  assert.deepEqual(warnings, [])

  await rememberRemoteTurn('moved', { ...target, serverId: 'other' }, 'remote')
  await archive()
  sharedThreadStore().set('saved', 'replacement')
  await archive('moved', 'saved')
  assert.equal(calls.length, 2)
  assert.equal(warnings.length, 2)

  sharedThreadStore().set('managed', 'task')
  remoteCwd = '/other'
  await archive('managed')
  assert.equal(calls.length, 3)
  assert.equal(closed, 2)
  remoteCwd = '/app'
  offline = true
  await archive()
  await archive('managed')
  assert.deepEqual(calls.at(-1), ['thread/archive', { threadId: 'task' }])
  assert.match(warnings.at(-1), /managed.*disconnected/)
  assert.equal(closed, 3)

  offline = false
  await rememberRemoteTurn('rebound', target, 'original')
  onRead = () => rememberRemoteTurn('rebound', { ...target, remotePath: '/other' }, 'original')
  await archive('rebound')
  assert.equal(calls.at(-1)[0], 'thread/read')
  assert.match(warnings.at(-1), /rebound.*directory changed/)
  assert.equal(closed, 4)

  onRead = () => writeWorkspaceMeta(cwd, server, { path: '/other' })
  await archive('managed')
  assert.equal(calls.at(-1)[0], 'thread/read')
  assert.match(warnings.at(-1), /managed.*directory changed/)
  assert.equal(closed, 5)

  writeWorkspaceMeta(cwd, server, { path: '/app' })
  await archive()
  onRead = () => archive()
  await archive('managed')
  assert.equal(calls.at(-1)[0], 'thread/read')
  assert.equal(closed, 6)
})
