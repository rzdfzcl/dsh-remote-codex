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
    config: { maxBytes: 10, maxEntries: 10, maxLines: 2, maxFileBytes: 12 },
  }
  const scope = { workspaceRoot: cwd }
  const dispose = installRemoteFiles(ctx, service, (target, req, signal) =>
    remoteFile(target, req, signal, (_, command, { input }) => {
      assert.equal(command, 'node --input-type=commonjs -')
      const result = spawnSync(process.execPath, ['--input-type=commonjs', '-'], { input, encoding: 'utf8' })
      return { ...result, exitCode: result.status }
    }))
  assert.equal(await service.read({ workspaceRoot: temp }, name, {}), 'local')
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
