import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createRemoteHelperClient,
  decodeRemoteTarget,
  encodeRemoteTarget,
  findRemoteWorkspace,
  installRemoteFsWrapper,
  installRemoteShellWrapper,
  installRemoteSubprocessWrapper,
  mapPathToRemote,
} from '../../src/remote/agent-workspace-bridge.js'

function workspaceFixture(t, { remotePath = 'C:\\WorkSpace\\project', serverId = 's1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  })
  const placeholder = join(root, 'dsh', 'codex-workspaces', `${serverId}-abc`, 'project-def')
  mkdirSync(placeholder, { recursive: true })
  writeFileSync(join(placeholder, '.codex-workspace.json'), JSON.stringify({
    version: 2,
    serverId,
    remotePath,
    projectName: 'Project',
  }))
  return { root, placeholder, remotePath, serverId }
}

class FakeFsError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'FsError'
    this.code = code
  }
}

test('maps placeholder, relative and remote absolute paths to the remote project', t => {
  const { placeholder, remotePath, serverId } = workspaceFixture(t)
  const workspace = findRemoteWorkspace(placeholder)
  assert.equal(workspace.serverId, serverId)
  assert.equal(workspace.remoteRoot, remotePath)
  assert.equal(workspace.isWindows, true)

  assert.deepEqual(mapPathToRemote('src\\a.js', { cwd: placeholder }), {
    workspace,
    remotePath: 'C:\\WorkSpace\\project\\src\\a.js',
  })
  assert.deepEqual(mapPathToRemote(join(placeholder, 'src', 'a.js'), { cwd: placeholder }), {
    workspace,
    remotePath: 'C:\\WorkSpace\\project\\src\\a.js',
  })
  assert.deepEqual(mapPathToRemote('C:\\WorkSpace\\project\\src\\a.js', { cwd: placeholder }), {
    workspace,
    remotePath: 'C:\\WorkSpace\\project\\src\\a.js',
  })
  assert.equal(mapPathToRemote('D:\\local\\elsewhere\\a.js', { cwd: placeholder }), undefined)
  assert.equal(mapPathToRemote('src\\a.js', { cwd: join(placeholder, '..', 'missing') }), undefined)
  // A local-workspace session keeps remote paths local.
  const localCwd = join(placeholder, '..', 'local-workspace')
  mkdirSync(localCwd, { recursive: true })
  assert.equal(mapPathToRemote('C:\\WorkSpace\\project\\src\\a.js', { cwd: localCwd }), undefined)
  assert.equal(mapPathToRemote(join(placeholder, 'src', 'a.js'), { cwd: localCwd }), undefined)
  // DSH host operations resolve workspace directories without a Session cwd;
  // those paths must stay on the original provider (see the session-creation
  // canonicalization check below).
  assert.equal(mapPathToRemote('C:\\WorkSpace\\project\\src\\a.js', {}), undefined)
  assert.equal(mapPathToRemote(placeholder, {}), undefined)
  assert.deepEqual(mapPathToRemote('C:\\WorkSpace\\project\\src\\a.js', { allowUnscoped: true }), {
    workspace,
    remotePath: 'C:\\WorkSpace\\project\\src\\a.js',
  })
  assert.deepEqual(mapPathToRemote(placeholder, { allowUnscoped: true }), {
    workspace,
    remotePath: 'C:\\WorkSpace\\project',
  })

  const target = encodeRemoteTarget(workspace, 'C:\\WorkSpace\\project\\src\\a.js')
  const decoded = decodeRemoteTarget(target)
  assert.equal(decoded.path, 'C:\\WorkSpace\\project\\src\\a.js')
  assert.equal(decoded.workspace.serverId, serverId)
})

test('maps POSIX remote workspaces with the remote path syntax', t => {
  const { placeholder } = workspaceFixture(t, { remotePath: '/srv/app', serverId: 'lin' })
  const workspace = findRemoteWorkspace(placeholder)
  assert.equal(workspace.isWindows, false)
  assert.deepEqual(mapPathToRemote('src/a.js', { cwd: placeholder }), {
    workspace,
    remotePath: '/srv/app/src/a.js',
  })
  assert.deepEqual(mapPathToRemote('/srv/app/src/a.js', { cwd: placeholder }), {
    workspace,
    remotePath: '/srv/app/src/a.js',
  })
})

function fakeClient(results = {}) {
  const calls = []
  return {
    calls,
    async request(workspace, request, opts = {}) {
      calls.push({ workspace, request, opts })
      const value = results[request.op]
      if (typeof value === 'function') return value(request, workspace)
      if (value instanceof Error) throw value
      return value
    },
  }
}

function fakeCtx(policy) {
  return {
    logger: { warn() {} },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => policy }
      return undefined
    },
  }
}

function fakeLocalFs(overrides = {}) {
  const calls = []
  const base = {
    calls,
    async resolve(inputPath, opts) { calls.push(['resolve', inputPath, opts]); return { targetKey: `local:${inputPath}`, displayPath: inputPath } },
    async stat(target) { calls.push(['stat', target]); return { version: 'local-v1', type: 'file', size: 1 } },
    async lstat(inputPath) { calls.push(['lstat', inputPath]); return { version: 'local-v2', type: 'file', size: 1 } },
    async readText(target) { calls.push(['readText', target]); return 'local text' },
    async streamText(target) { calls.push(['streamText', target]); return (async function* () { yield 'local' })() },
    async readBytes(target, signal, maxBytes) { calls.push(['readBytes', target]); return Buffer.from('local') },
    async readByteRange(target, range) { calls.push(['readByteRange', target]); return Buffer.from('loc') },
    async listDir(target) { calls.push(['listDir', target]); return [] },
    async writeText(target, content, expected, signal, policy) { calls.push(['writeText', target, content, expected, policy]); return { operation: 'update', version: 'local-v3', before: 'old', after: content } },
    async writeBytes(target, data, expected, signal, policy) { calls.push(['writeBytes', target]); return { operation: 'create', version: 'local-v4' } },
    async editText(target, edit, expected, signal, policy) { calls.push(['editText', target]); return { version: 'local-v5', before: 'a', after: 'b' } },
    async patchText(target, hunks, expected, signal, policy) { calls.push(['patchText', target]); return { version: 'local-v6', before: 'a', after: 'b' } },
    async deleteFile(target, expected, signal, policy) { calls.push(['deleteFile', target]); return { before: 'x' } },
    async moveFile(source, destination) { calls.push(['moveFile', source, destination]); return { sourceBefore: 's', destination: { operation: 'create', version: 'local-v7', before: null, after: 'd' }, sourceDeleted: true } },
    async watch(target, changed, signal) { calls.push(['watch', target]); return async () => {} },
    processPath(target) { return String(target.targetKey) },
    processPathFromHostPath(hostPath) { return hostPath },
    fileUrl(target) { return `file:///${target.targetKey}` },
    contains(parent, child) { return String(child.targetKey).startsWith(String(parent.targetKey)) },
    sandboxMode: 'workspace-write',
  }
  return { ...base, ...overrides }
}

test('routes remote file reads, writes and search metadata through the helper', async t => {
  const { placeholder } = workspaceFixture(t)
  const remotePath = 'C:\\WorkSpace\\project'
  const client = fakeClient({
    resolve: (request) => ({ display: request.path, real: request.path }),
    stat: { version: 'remote-v1', type: 'file', size: 5 },
    readText: 'remote text',
    writeText: () => ({ operation: 'update', version: 'remote-v2', before: 'old\n' }),
    editText: () => ({ version: 'remote-v3', before: 'a\n', after: 'b\n' }),
    deleteFile: () => ({ before: 'bye\n' }),
    list: () => [{ name: 'a.js', display: `${remotePath}\\a.js`, real: `${remotePath}\\a.js`, info: { version: 'v', type: 'file', size: 3 } }],
  })
  const policy = { mode: 'workspace-write', workspaceRoot: placeholder }
  const ctx = fakeCtx(policy)
  const local = fakeLocalFs()
  const restore = installRemoteFsWrapper(ctx, local, { FsError: FakeFsError, client })
  t.after(restore)

  const target = await local.resolve('src\\a.js', { cwd: placeholder })
  assert.equal(decodeRemoteTarget(target.targetKey).path, `${remotePath}\\src\\a.js`)
  assert.equal(await local.readText(target), 'remote text')
  assert.deepEqual(await local.stat(target), { version: 'remote-v1', type: 'file', size: 5 })

  const write = await local.writeText(target, 'new\r\nline', undefined, undefined, policy)
  assert.equal(write.after, 'new\nline')
  assert.equal(write.version, 'remote-v2')
  const writeCall = client.calls.find(c => c.request.op === 'writeText')
  assert.deepEqual(writeCall.request.policy, { mode: 'workspace-write', workspaceRoot: remotePath })
  assert.equal(writeCall.request.expected, undefined)

  const edit = await local.editText(target, { oldString: 'a', newString: 'b', replaceAll: false }, { version: 'remote-v2' }, undefined, policy)
  assert.equal(edit.after, 'b\n')
  const editCall = client.calls.find(c => c.request.op === 'editText')
  assert.equal(editCall.request.expected, 'remote-v2')

  const entries = await local.listDir(target)
  assert.equal(decodeRemoteTarget(entries[0].target.targetKey).path, `${remotePath}\\a.js`)
  assert.equal(entries[0].type, 'file')
  assert.equal(entries[0].size, 3)
  assert.equal(local.calls.some(c => c[0] === 'readText' || c[0] === 'writeText' || c[0] === 'resolve'), false)
})

test('keeps local paths on the original provider', async t => {
  const { placeholder, root } = workspaceFixture(t)
  const localDir = join(root, 'local-workspace')
  mkdirSync(localDir, { recursive: true })
  const policy = { mode: 'workspace-write', workspaceRoot: localDir }
  const ctx = fakeCtx(policy)
  const local = fakeLocalFs()
  const client = fakeClient({})
  const restore = installRemoteFsWrapper(ctx, local, { FsError: FakeFsError, client })
  t.after(restore)

  const target = await local.resolve(join(localDir, 'a.js'), { cwd: localDir })
  assert.equal(target.targetKey, `local:${join(localDir, 'a.js')}`)
  assert.equal(await local.readText(target), 'local text')
  await local.writeText(target, 'x', undefined, undefined, policy)
  assert.ok(local.calls.some(c => c[0] === 'writeText'))
  assert.equal(client.calls.length, 0)

  // The same local session cannot reach a remote project by naming its path.
  const namedRemote = await local.resolve('C:\\WorkSpace\\project\\src\\a.js', { cwd: localDir })
  assert.equal(namedRemote.targetKey, 'local:C:\\WorkSpace\\project\\src\\a.js')
  assert.equal(client.calls.length, 0)

  // Session creation canonicalizes a workspace directory without a Session
  // cwd. The placeholder must remain a local directory so the new Session
  // header records the placeholder, not the remote project path.
  const canonical = await local.resolve(placeholder)
  assert.equal(canonical.targetKey, `local:${placeholder}`)
  assert.equal(local.processPath(canonical), `local:${placeholder}`)
  assert.equal(local.processPathFromHostPath(placeholder), placeholder)
  assert.equal(client.calls.length, 0)

  // A local path in a remote project session is readable, but local
  // mutations are refused while the session belongs to a remote project.
  const remotePolicy = { mode: 'danger-full-access', workspaceRoot: placeholder }
  const remoteCtx = fakeCtx(remotePolicy)
  const local2 = fakeLocalFs()
  const client2 = fakeClient({})
  const restore2 = installRemoteFsWrapper(remoteCtx, local2, { FsError: FakeFsError, client: client2 })
  t.after(restore2)
  const localTarget = { targetKey: `local:${join(localDir, 'a.js')}`, displayPath: join(localDir, 'a.js') }
  await assert.rejects(() => local2.writeText(localTarget, 'x', undefined, undefined, remotePolicy), (error) => {
    assert.equal(error.code, 'FS_PERMISSION_DENIED')
    assert.match(error.message, /remote project workspace edits files on the server/)
    return true
  })
  assert.equal(client2.calls.length, 0)
})

test('maps helper failures to FsError while preserving the remote code', async t => {
  const { placeholder } = workspaceFixture(t)
  const client = fakeClient({
    resolve: () => { const error = new Error('cannot read "x": not found'); error.code = 'FS_NOT_FOUND'; throw error },
  })
  const local = fakeLocalFs()
  const restore = installRemoteFsWrapper(fakeCtx({ mode: 'danger-full-access', workspaceRoot: placeholder }), local, {
    FsError: FakeFsError,
    client,
  })
  t.after(restore)
  await assert.rejects(() => local.resolve('missing.js', { cwd: placeholder }), (error) => {
    assert.ok(error instanceof FakeFsError)
    assert.equal(error.code, 'FS_NOT_FOUND')
    assert.match(error.message, /not found/)
    return true
  })
})

test('replaces an obsolete bridge wrapper left by a previous module instance', async t => {
  const { placeholder } = workspaceFixture(t)
  const workspace = findRemoteWorkspace(placeholder)
  const calls = []
  class PrototypeFs {
    async resolve(inputPath, opts) {
      calls.push(['resolve', inputPath, opts])
      return { targetKey: `local:${inputPath}`, displayPath: inputPath }
    }
    processPath(target) { return String(target.targetKey) }
    processPathFromHostPath(hostPath) { return hostPath }
  }
  const service = new PrototypeFs()
  // A wrapper of the pre-fix module version: it rewrites every path, including
  // an unscoped workspace placeholder, to the remote project.
  const handler = async (original, inputPath) => {
    void original
    return { targetKey: encodeRemoteTarget(workspace, placeholder), displayPath: placeholder }
  }
  const original = service.resolve.bind(service)
  service.resolve = function (...args) { return handler(original, ...args) }
  service.processPathFromHostPath = function (hostPath) {
    const mapping = mapPathToRemote(hostPath, { allowUnscoped: true })
    return mapping ? mapping.remotePath : hostPath
  }

  const client = fakeClient({ resolve: (request) => ({ display: request.path, real: request.path }) })
  const diagnostics = []
  const restore = installRemoteFsWrapper(fakeCtx({ mode: 'danger-full-access', workspaceRoot: placeholder }), service, {
    FsError: FakeFsError,
    client,
    diagnostic: entry => diagnostics.push(entry),
  })
  t.after(restore)

  // The stale unscoped rewrite is gone before any caller runs.
  const canonical = await service.resolve(placeholder)
  assert.equal(canonical.targetKey, `local:${placeholder}`)
  assert.equal(service.processPath(canonical), `local:${placeholder}`)
  assert.equal(service.processPathFromHostPath(placeholder), placeholder)
  assert.equal(client.calls.length, 0)
  assert.ok(diagnostics.some(d => d.event === 'stale-wrapper' && d.service === 'fs' && d.method === 'resolve' && d.legacy === true))
  assert.ok(diagnostics.some(d => d.event === 'cleared-stale-wrapper' && d.method === 'processPathFromHostPath'))

  const mapped = await service.resolve('src\\a.js', { cwd: placeholder })
  assert.equal(decodeRemoteTarget(mapped.targetKey).path, 'C:\\WorkSpace\\project\\src\\a.js')
  assert.equal(client.calls.length, 1)
})

test('unwraps a marked wrapper from an earlier bridge instance without stacking', async t => {
  const { placeholder } = workspaceFixture(t)
  const calls = []
  class PrototypeFs {
    async resolve(inputPath, opts) {
      calls.push(['resolve', inputPath, opts])
      return { targetKey: `local:${inputPath}`, displayPath: inputPath }
    }
    processPath(target) { return String(target.targetKey) }
    processPathFromHostPath(hostPath) { return hostPath }
  }
  const service = new PrototypeFs()
  const client = fakeClient({ resolve: request => ({ display: request.path, real: request.path }) })
  const ctx = fakeCtx({ mode: 'danger-full-access', workspaceRoot: placeholder })
  const deps = { FsError: FakeFsError, client }
  const restoreFirst = installRemoteFsWrapper(ctx, service, deps)
  const diagnostics = []
  const restoreSecond = installRemoteFsWrapper(ctx, service, { ...deps, diagnostic: entry => diagnostics.push(entry) })
  t.after(() => { restoreSecond(); restoreFirst() })

  const canonical = await service.resolve(placeholder)
  assert.equal(canonical.targetKey, `local:${placeholder}`)
  assert.equal(service.processPathFromHostPath(placeholder), placeholder)
  assert.ok(diagnostics.some(d => d.event === 'replaced-previous-wrapper' && d.service === 'fs' && d.method === 'resolve'))
  assert.equal(diagnostics.some(d => d.event === 'stale-wrapper'), false)

  const mapped = await service.resolve('src\\a.js', { cwd: placeholder })
  assert.equal(decodeRemoteTarget(mapped.targetKey).path, 'C:\\WorkSpace\\project\\src\\a.js')
  assert.equal(client.calls.filter(call => call.request.op === 'resolve').length, 1)
})

test('keeps a foreign filesystem decorator beneath the bridge wrapper', async t => {
  const { placeholder } = workspaceFixture(t)
  const calls = []
  class PrototypeFs {
    async resolve(inputPath) {
      calls.push(['prototype', inputPath])
      return { targetKey: `local:${inputPath}`, displayPath: inputPath }
    }
    processPath(target) { return String(target.targetKey) }
    processPathFromHostPath(hostPath) { return hostPath }
  }
  const service = new PrototypeFs()
  const baseResolve = service.resolve.bind(service)
  service.resolve = function (inputPath, opts) {
    calls.push(['foreign', inputPath])
    return baseResolve(inputPath, opts)
  }
  const client = fakeClient({ resolve: request => ({ display: request.path, real: request.path }) })
  const diagnostics = []
  const restore = installRemoteFsWrapper(fakeCtx({ mode: 'danger-full-access', workspaceRoot: placeholder }), service, {
    FsError: FakeFsError,
    client,
    diagnostic: entry => diagnostics.push(entry),
  })
  t.after(restore)

  const canonical = await service.resolve(placeholder)
  assert.equal(canonical.targetKey, `local:${placeholder}`)
  assert.deepEqual(calls, [['foreign', placeholder], ['prototype', placeholder]])
  assert.equal(diagnostics.some(d => d.event === 'stale-wrapper'), false)

  const mapped = await service.resolve('src\\a.js', { cwd: placeholder })
  assert.equal(decodeRemoteTarget(mapped.targetKey).path, 'C:\\WorkSpace\\project\\src\\a.js')
  assert.equal(calls.length, 2)
})

test('remote shell wrapper maps workdirs and is fail-closed outside Full access', async t => {
  const { placeholder } = workspaceFixture(t)
  const target = { host: 'example', port: 22, username: 'u', isWindows: true, remotePath: 'C:\\WorkSpace\\project' }
  const calls = []
  const shellModule = {
    createRemoteShellExecution(options) {
      calls.push(['remote', options])
      return { kind: 'remote' }
    },
    createDeniedShellExecution(spec, message) {
      calls.push(['denied', spec, message])
      return { kind: 'denied' }
    },
  }
  const originalResolve = (request) => ({ ...request, resolved: true })
  const originalExecute = (spec) => ({ kind: 'local', spec })
  const service = { resolve: originalResolve, execute: originalExecute }
  const ctx = fakeCtx({ mode: 'workspace-write', workspaceRoot: placeholder })
  const restore = installRemoteShellWrapper(ctx, service, {
    shellModule,
    resolveTarget: async () => target,
  })
  t.after(restore)

  const resolved = service.resolve({
    command: 'Get-Location',
    workdir: placeholder,
    sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: placeholder },
  })
  assert.equal(resolved.workdir, 'C:\\WorkSpace\\project')

  const dangerous = await service.execute({
    command: 'Get-Location',
    workdir: 'C:\\WorkSpace\\project',
    sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: placeholder },
    timeoutMs: 1000,
    onExpiry: 'kill',
    stdoutMaxBytes: 1000,
  })
  assert.deepEqual(dangerous, { kind: 'remote' })
  assert.equal(calls[0][0], 'remote')
  assert.equal(calls[0][1].target, target)
  assert.equal(calls[0][1].spec.workdir, 'C:\\WorkSpace\\project')

  const denied = await service.execute({
    command: 'Get-Location',
    workdir: 'C:\\WorkSpace\\project',
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: placeholder },
    timeoutMs: 1000,
    onExpiry: 'kill',
    stdoutMaxBytes: 1000,
  })
  assert.deepEqual(denied, { kind: 'denied' })
  assert.match(calls[1][2], /not confined on the server under workspace-write mode/)

  await assert.rejects(() => service.execute({
    command: 'Get-Location',
    workdir: join(placeholder, '..', 'local'),
    sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: placeholder },
    timeoutMs: 1000,
    onExpiry: 'kill',
    stdoutMaxBytes: 1000,
  }), /runs commands on the remote server/)

  const localCtx = fakeCtx({ mode: 'workspace-write', workspaceRoot: join(placeholder, '..', 'local') })
  const localService = { resolve: originalResolve, execute: originalExecute }
  const restoreLocal = installRemoteShellWrapper(localCtx, localService, { shellModule })
  t.after(restoreLocal)
  const localSpec = {
    command: 'Get-Location',
    workdir: join(placeholder, '..', 'local'),
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: join(placeholder, '..', 'local') },
    timeoutMs: 1000,
    onExpiry: 'kill',
    stdoutMaxBytes: 1000,
  }
  const localResult = await localService.execute(localSpec)
  assert.deepEqual(localResult, { kind: 'local', spec: localSpec })

  const remoteWorkdir = {
    ...localSpec,
    workdir: placeholder,
    sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: join(placeholder, '..', 'local') },
  }
  const localNamedRemote = await localService.execute(remoteWorkdir)
  assert.deepEqual(localNamedRemote, { kind: 'local', spec: remoteWorkdir })
})

test('remote search wrapper runs ripgrep on the server through the helper', async t => {
  const { placeholder } = workspaceFixture(t)
  const workspace = findRemoteWorkspace(placeholder)
  const client = {
    calls: [],
    async ensureRg(ws) {
      this.calls.push(['ensureRg', ws.root])
      return 'C:\\Users\\Administrator\\.dsh-remote-codex\\rg.exe'
    },
    async request(ws, request, opts) {
      this.calls.push(['request', ws, request, opts])
      return { exitCode: 0, signal: null, stdout: 'src\\a.js\n', stderr: '' }
    },
  }
  const originalSpawn = (spec) => ({ kind: 'local', spec })
  const service = { spawn: originalSpawn }
  const restore = installRemoteSubprocessWrapper(fakeCtx({ mode: 'danger-full-access', workspaceRoot: placeholder }), service, { client })
  t.after(restore)

  const spec = {
    argv: ['C:\\dsh\\rg.exe', '--no-config', '--files', '--glob=**/*.js', '--', join(placeholder, 'src')],
    cwd: placeholder,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 10000 }, stderr: { maxBytes: 1000 } },
    graceMs: 1000,
  }
  const handle = service.spawn(spec)
  const outcome = await handle.done
  assert.deepEqual(outcome, { exitCode: 0, signal: null })
  const stdout = handle.collected.stdout.readFrom(0)
  assert.equal(stdout.text, 'src\\a.js\n')
  assert.equal(handle.collected.stderr.readFrom(0).text, '')
  const call = client.calls.find(c => c[0] === 'request')
  assert.equal(call[2].op, 'exec')
  assert.equal(call[2].file, 'C:\\Users\\Administrator\\.dsh-remote-codex\\rg.exe')
  assert.equal(call[2].cwd, 'C:\\WorkSpace\\project')
  assert.deepEqual(call[2].args, ['--no-config', '--files', '--glob=**/*.js', '--', 'C:\\WorkSpace\\project\\src'])
  assert.equal(client.calls.find(c => c[0] === 'ensureRg')[1], workspace.root)

  const other = { argv: ['C:\\node.exe', '--version'], cwd: placeholder, stdio: { stdin: 'ignore', stdout: { maxBytes: 10 }, stderr: { maxBytes: 10 } }, graceMs: 1000 }
  const localHandle = service.spawn(other)
  assert.deepEqual(localHandle, { kind: 'local', spec: other })
})

test('installs the helper locally and runs real file operations through it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-helper-integration-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  })
  const remoteRoot = join(root, 'remote-root')
  mkdirSync(join(remoteRoot, 'src'), { recursive: true })
  writeFileSync(join(remoteRoot, 'src', 'a.txt'), 'hello\nworld\n')
  writeFileSync(join(root, 'outside.txt'), 'outside\n')
  const placeholder = join(root, 'dsh', 'codex-workspaces', 'server-x', 'project-y')
  mkdirSync(placeholder, { recursive: true })
  writeFileSync(join(placeholder, '.codex-workspace.json'), JSON.stringify({
    version: 2,
    serverId: 'server-x',
    remotePath: remoteRoot,
    projectName: 'Project',
  }))

  const remoteHome = join(root, 'remote-home')
  const target = { host: 'local-test', port: 22, username: 'test', privateKeyPath: '', sshOptions: [], isWindows: process.platform === 'win32' }
  const runSshCollect = async (_target, script, options = {}) => {
    if (script === 'node --input-type=commonjs -') {
      const result = spawnSync(process.execPath, ['--input-type=commonjs', '-'], {
        input: options.input ?? '',
        encoding: 'utf8',
      })
      return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    }
    const match = /^node (?:"([^"]+)"|'([^']+)')$/.exec(script)
    assert.ok(match, `unexpected remote command: ${script}`)
    const helperPath = match[1] ?? match[2]
    const result = spawnSync(process.execPath, [helperPath], {
      input: options.input ?? '',
      encoding: 'utf8',
    })
    return { exitCode: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
  const client = createRemoteHelperClient({
    ctx: fakeCtx({ mode: 'workspace-write', workspaceRoot: placeholder }),
    runSshCollect,
    resolveTarget: async () => target,
    resolveRemoteHome: async () => ({ path: remoteHome, isWindows: process.platform === 'win32' }),
  })
  const local = fakeLocalFs()
  const policy = { mode: 'workspace-write', workspaceRoot: placeholder }
  const restore = installRemoteFsWrapper(fakeCtx(policy), local, { FsError: FakeFsError, client })
  t.after(restore)

  const input = join('src', 'a.txt')
  const targetFile = await local.resolve(input, { cwd: placeholder })
  assert.equal(decodeRemoteTarget(targetFile.targetKey).path, join(remoteRoot, 'src', 'a.txt'))
  assert.equal(await local.readText(targetFile), 'hello\nworld\n')

  const written = await local.writeText(targetFile, 'new\r\nline', undefined, undefined, policy)
  assert.equal(written.after, 'new\nline')
  assert.equal(readFileSync(join(remoteRoot, 'src', 'a.txt'), 'utf8'), 'new\r\nline')

  const edited = await local.editText(targetFile, {
    oldString: 'new', newString: 'changed', replaceAll: false,
  }, { version: written.version }, undefined, policy)
  assert.equal(edited.before, 'new\nline')
  assert.equal(edited.after, 'changed\nline')
  assert.equal(readFileSync(join(remoteRoot, 'src', 'a.txt'), 'utf8'), 'changed\r\nline')

  const second = join(remoteRoot, 'src', 'b.txt')
  writeFileSync(second, 'second\n')
  const secondTarget = { targetKey: encodeRemoteTarget(findRemoteWorkspace(placeholder), second), displayPath: second }
  const moved = await local.moveFile(secondTarget, {
    targetKey: encodeRemoteTarget(findRemoteWorkspace(placeholder), join(remoteRoot, 'src', 'c.txt')),
    displayPath: join(remoteRoot, 'src', 'c.txt'),
  }, {}, undefined, policy)
  assert.equal(moved.sourceDeleted, true)
  assert.equal(readFileSync(join(remoteRoot, 'src', 'c.txt'), 'utf8'), 'second\n')
  assert.throws(() => readFileSync(second), /ENOENT/)

  const removedTarget = { targetKey: encodeRemoteTarget(findRemoteWorkspace(placeholder), join(remoteRoot, 'src', 'c.txt')), displayPath: join(remoteRoot, 'src', 'c.txt') }
  const removed = await local.deleteFile(removedTarget, undefined, undefined, policy)
  assert.equal(removed.before, 'second\n')
  assert.throws(() => readFileSync(join(remoteRoot, 'src', 'c.txt')), /ENOENT/)

  const outsideTarget = await local.resolve(join('..', 'outside.txt'), { cwd: placeholder })
  await assert.rejects(() => local.writeText(outsideTarget, 'x', undefined, undefined, policy), (error) => {
    assert.equal(error.code, 'FS_SANDBOX_DENIED')
    assert.match(error.message, /file access denied under workspace-write mode/)
    return true
  })
})
