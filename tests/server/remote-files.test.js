import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serverWorkspaceDir, writeWorkspaceMeta } from '../../src/server/server-config.js'
import { installRemoteFiles, remoteFile } from '../../src/server/remote-files.js'

test('pending previews are discarded after rebinding, changing server or unloading', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'preview-binding-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(temp, { recursive: true, force: true })
  })
  const server = { id: 'test', host: 'example.org', dirName: 'test' }
  const ctx = { fiber: { entry: { options: { config: { servers: [server] } } } } }
  const cwd = join(serverWorkspaceDir(server), 'project')
  const service = { stat() {}, config: {} }
  writeWorkspaceMeta(cwd, server, { path: 'C:\\WorkSpace\\dsh-remote-codex' })
  const restore = installRemoteFiles(ctx, service, (_, request) => request.path)
  const scope = { workspaceRoot: cwd, sessionId: 'windows' }
  assert.equal(await service.stat(scope, 'C:/WorkSpace/dsh-remote-codex/index.js'), 'index.js')
  restore()
  for (const change of ['directory', 'host', 'unload']) {
    server.host = 'example.org'
    writeWorkspaceMeta(cwd, server, { path: '/repo' })
    const started = Promise.withResolvers()
    const pending = Promise.withResolvers()
    const dispose = installRemoteFiles(ctx, service, () => {
      started.resolve()
      return pending.promise
    })
    const result = service.stat({ workspaceRoot: cwd }, 'file.txt')
    await started.promise
    if (change === 'directory') writeWorkspaceMeta(cwd, server, { path: '/other' })
    if (change === 'host') server.host = 'other.example.org'
    if (change === 'unload') dispose()
    pending.resolve({ bytes: 42 })
    await assert.rejects(result, /Remote workspace changed/, change)
    dispose()
  }
})

test('DSH workspace file preview runs the SSH reader only for registered project placeholders', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'preview-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(temp, { recursive: true, force: true })
  })
  const server = { id: 'test', host: 'example.org', name: 'test', dirName: 'test' }
  const ctx = { fiber: { entry: { options: { config: { servers: [server] } } } } }
  const cwd = join(serverWorkspaceDir(server), 'project')
  const root = join(temp, 'remote')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeWorkspaceMeta(cwd, server, { path: root })
  const name = "src/中文 'file'.md"
  writeFileSync(join(root, name), 'abc\n文字\nlast')
  writeFileSync(join(root, 'src', 'image.png'), Buffer.from([0, 255, 12]))
  const local = async () => 'local'
  const service = {
    read: local, stat: local, list: local, readBytes: local,
    async *changes() { yield { kind: 'local' } },
    config: { maxBytes: 10, maxEntries: 10, maxLines: 2, maxFileBytes: 12 },
  }
  const scope = { workspaceRoot: cwd }
  const requests = []
  const dispose = installRemoteFiles(ctx, service, (target, req, signal) =>
    remoteFile(target, req, signal, (_, command, { input }) => {
      requests.push(req.op)
      assert.equal(command, 'node --input-type=commonjs -')
      const result = spawnSync(process.execPath, ['--input-type=commonjs', '-'], { input, encoding: 'utf8' })
      return { ...result, exitCode: result.status }
    }))
  assert.equal(await service.read({ workspaceRoot: temp }, name, {}), 'local')
  // Sidebar uses the displayed path, while the host can supply the canonical
  // session directory. Neither the listing nor the preview should hit disk there.
  const alias = join(temp, 'profile-link')
  symlinkSync(temp, alias, 'junction')
  const displayed = join(alias, 'codex-workspaces', server.dirName, 'project')
  const sidebar = { sessionId: 'sidebar', roots: [{ host: { kind: 'local' }, rootDir: displayed }] }
  const location = Object.freeze({ path: cwd })
  const feed = service.changes(sidebar, location)
  assert.equal((await feed.next()).value.kind, 'ready')
  const listing = await service.list(sidebar, location)
  assert.deepEqual(listing.entries, [{ name: 'src', type: 'directory' }])
  assert.deepEqual(requests, ['observe'])
  await feed.return()
  writeFileSync(join(root, 'remote-only.txt'), 'created after initial listing')
  assert.ok((await service.list(sidebar, location)).entries.some(e => e.name === 'remote-only.txt'))
  rmSync(join(root, 'remote-only.txt'))
  assert.ok((await service.list(sidebar, { path: cwd + '/src' })).entries.some(e => e.name === 'image.png'))
  const doc = { path: cwd + '/' + name }
  assert.equal((await service.stat(sidebar, doc)).bytes, 15)
  assert.equal((await service.read(sidebar, doc, {})).text, 'abc\n文字')
  const resource = await service.readBytes(sidebar, { path: 'image.png' }, { baseFile: doc.path })
  assert.deepEqual([...resource.data], [0, 255, 12])
  assert.equal(await service.list(sidebar, { path: cwd, hostId: 'other' }), 'local')
  const other = { sessionId: 'sidebar', roots: [{ host: { kind: 'exec-host', id: 'other' }, rootDir: cwd }] }
  assert.equal(await service.list(other, location), 'local')
  assert.equal((await service.changes(other, location).next()).value.kind, 'local')
  requests.length = 0
  const controller = new AbortController()
  const changes = service.changes(scope, join(cwd, 'src'), controller.signal)
  assert.deepEqual((await changes.next()).value, { kind: 'ready' })
  const nested = await service.list(scope, join(cwd, 'src'))
  assert.ok(nested.entries.some(item => item.name === 'image.png'))
  assert.deepEqual(requests, ['observe'])
  await service.list(scope, 'src')
  assert.deepEqual(requests, ['observe', 'list'])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const nextChange = async stream => {
    const result = stream.next()
    t.mock.timers.tick(10000)
    const { value } = await result
    assert.equal(value.kind, 'change')
    return value.change
  }
  const extra = join(root, 'src', 'new.txt')
  writeFileSync(extra, 'new')
  assert.equal((await nextChange(changes)).absolutePath, join(root, 'src'))
  const fileChanges = service.changes(scope, extra, controller.signal)
  assert.equal((await fileChanges.next()).value.kind, 'ready')
  assert.equal((await service.stat(scope, extra)).bytes, 3)
  assert.equal(requests.at(-1), 'observe')
  rmSync(extra)
  assert.deepEqual(await nextChange(fileChanges), { absolutePath: extra, absent: true })
  writeFileSync(extra, 'back')
  assert.equal((await nextChange(fileChanges)).version, (await service.stat(scope, extra)).version)
  await fileChanges.return()
  t.mock.timers.reset()
  const pending = changes.next()
  controller.abort()
  assert.equal((await pending).done, true)
  const closed = service.changes(scope, 'src')
  await closed.next()
  await closed.return()
  rmSync(extra)
  assert.ok(!(await service.list(scope, 'src')).entries.some(item => item.name === 'new.txt'))
  assert.equal(requests.at(-1), 'list')
  const rebound = service.changes(scope, 'src')
  await rebound.next()
  server.host = 'another.example.org'
  await service.list(scope, 'src')
  assert.equal(requests.at(-1), 'list')
  await rebound.return()
  server.host = 'example.org'
  const localChanges = service.changes({ workspaceRoot: temp }, '.')
  assert.deepEqual((await localChanges.next()).value, { kind: 'local' })
  await localChanges.return()
  assert.equal((await service.list(scope, '.')).entries[0].name, 'src')
  const stat = await service.stat(scope, join(root, name))
  assert.equal(stat.bytes, 15)
  const page = await service.read(scope, join(cwd, name), {})
  assert.equal(page.text, 'abc\n文字')
  assert.equal(page.eof, false)
  assert.equal(page.version, stat.version)
  assert.equal((await service.read(scope, name, { offset: 3 })).text, 'last')
  const image = await service.readBytes(scope, 'image.png', { baseFile: stat.absolutePath, range: { offset: 1, length: 2 } })
  assert.deepEqual([...image.data], [255, 12])
  assert.equal(image.eof, true)
  await assert.rejects(service.readBytes(scope, '/image.png', { baseFile: name }), /relative/)
  assert.deepEqual([...(await service.readBytes(scope, '.\\image.png', { baseFile: name })).data], [0, 255, 12])
  await assert.rejects(service.readBytes(scope, name, {}), /too large/)
  await assert.rejects(service.read(scope, name, { limit: 3 }), /range/)
  await assert.rejects(service.stat(scope, '../outside'), /Outside/)
  writeFileSync(join(temp, 'outside.txt'), 'private')
  symlinkSync(temp, join(root, 'escape'), 'junction')
  await assert.rejects(service.stat(scope, 'escape/outside.txt'), /Outside/)
  dispose()
  assert.equal(service.read, local)
})
