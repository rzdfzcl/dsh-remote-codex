import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { describeServers, listProjectMetas, projectDirName, readCodexWorkspaceMeta, serverWorkspaceDir, writeWorkspaceMeta } from '../../src/server/server-config.js'
import { normalizeThreadCwd, parseCodexProjects } from '../../src/remote/remote-projects.js'
import { resolveRemoteTarget } from '../../src/remote/remote-context.js'
import { sessionProjectDirectory, verifySessionProject } from '../../src/codex/codex-sessions.js'
import { steerComposerText } from '../../src/codex/codex-bridge.js'
import { addWorkspace, createWorkspaceFolder, listWorkspaceFolders, remotePathState, syncLocalProject } from '../../src/projects/local-projects.js'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'project-binding-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const server = { id: 's1', host: 'host', dirName: 'one', remotePath: '/home' }
  const root = serverWorkspaceDir(server)
  const cwd = join(root, 'app')
  const ctx = {
    fiber: { entry: { options: { config: { servers: [server, { ...server, id: 's2' }] } } } },
    get: name => name === 'sessions' ? { get: () => ({ header: { cwd } }) } : undefined,
  }
  const registered = new Map()
  const registry = {
    list: () => Array.from(registered, ([path,ws]) => ({path,...ws})),
    resolveByPath: dir => registered.get(dir),
    create(dir, name) {
      const workspace = { id: 'ws-' + registered.size, name }
      registered.set(dir, workspace)
      return workspace
    },
  }
  const get = ctx.get
  ctx.get = name => name === 'workspaceRegistry' ? registry : get(name)
  return { server, root, cwd, ctx, registered, home }
}

test('local workspace uses the existing folder unchanged and never checks SSH', async t => {
  const { ctx, registered, home } = fixture(t)
  const path = join(home, 'App')
  mkdirSync(path)
  writeFileSync(join(path, 'original'), 'local')
  const local = { location: 'local', path }
  const first = await addWorkspace(ctx, local, () => assert.fail('unexpected remote request'))
  assert.equal((await addWorkspace(ctx, local)).workspaceId, first.workspaceId)
  assert.equal(registered.get(realpathSync(path)).id, first.workspaceId)
  assert.deepEqual(readdirSync(path), ['original'])
  assert.equal(await resolveRemoteTarget(ctx, {sessionCwd:path}), undefined)
})

test('only verified remote project rows get cloud badges, excluding server and local folders',async t=>{
  const {ctx,server,root,cwd,home,registered}=fixture(t)
  writeWorkspaceMeta(root,server)
  writeWorkspaceMeta(cwd,server,{path:'/home/App'})
  registered.set(root,{id:'server'})
  registered.set(cwd,{id:'remote'})
  registered.set(join(home,'App'),{id:'local'})
  registered.set(join(root,'other'),{id:'unmarked'})
  const [info]=await describeServers(ctx,[server])
  assert.equal(info.serverWorkspaceId,'server')
  assert.deepEqual(info.projectWorkspaceIds,['remote'])
})

test('remote workspace references only its selected server folder and survives marker refresh', async t => {
  const { ctx, server, registered } = fixture(t)
  const input = { location: 'remote', serverId: server.id, path: '/home/App' }
  const check = async (target, path) => {
    assert.equal(target.serverId, server.id)
    assert.equal(path, input.path)
    return { exists:true }
  }
  const first = await addWorkspace(ctx, input, check)
  assert.equal((await addWorkspace(ctx, input, check)).workspaceId, first.workspaceId)
  const [dir] = registered.keys()
  writeWorkspaceMeta(dir, server, {path:input.path})
  assert.equal(readCodexWorkspaceMeta(dir).manualRemote, true)
  assert.equal(readCodexWorkspaceMeta(dir).localPath, undefined)
  assert.equal((await resolveRemoteTarget(ctx,{sessionCwd:dir})).remotePath, input.path)
  await assert.rejects(addWorkspace(ctx,{location:'local',path:dir}), /outside/)
  await assert.rejects(addWorkspace(ctx,{...input,path:'/other/App'}, check), /under/)
  await assert.rejects(addWorkspace(ctx,input,async()=>({exists:false})), /does not exist/)
  assert.equal(registered.size,1)
})

test('remote picker lists safe directories and legacy upload requests are refused', async t => {
  const {ctx,server} = fixture(t)
  const input = {serverId:server.id}
  const result = await listWorkspaceFolders(ctx,input,async (target,script)=>{
    assert.equal(target.remotePath, '/home')
    assert.doesNotMatch(script,/tar |mkdir|config.toml/)
    return {exitCode:0,stdout:'./App\0./My Project\0./../outside\0'}
  })
  assert.deepEqual(result.folders,['/home/App','/home/My Project'])
  for (const direction of ['upload',undefined]) {
    await assert.rejects(syncLocalProject(ctx,{...input,direction}), /Only downloads/)
  }
})

test('native directory probes handle spaces, Unicode, missing folders and outside paths',async t=>{
  const {home,server,ctx}=fixture(t)
  const root=join(realpathSync.native(home),'server root')
  server.remotePath=root
  const path=join(root,"App's 项目")
  mkdirSync(path,{recursive:true})
  const target={isWindows:process.platform==='win32'}
  const run=async (_,command)=>{
    const [exe,...args]=target.isWindows ? command.split(' ') : ['sh','-c',command]
    const result=spawnSync(exe,args,{encoding:'utf8',windowsHide:true})
    return {exitCode:result.status,stdout:result.stdout,stderr:result.stderr}
  }
  const {folders}=await listWorkspaceFolders(ctx,{serverId:server.id},run)
  assert.deepEqual(folders,[path])
  const input={serverId:server.id,parent:path,name:"New 项目"}
  for (const name of ['..','a/b','a\\b','.dsh-map-private','']) {
    await assert.rejects(createWorkspaceFolder(ctx,{...input,name},run),/Invalid folder|mapped workspace/)
  }
  await assert.rejects(createWorkspaceFolder(ctx,{...input,parent:home},run),/must be under/)
  await assert.rejects(listWorkspaceFolders(ctx,{...input,parent:home},run),/must be under/)
  const created=await createWorkspaceFolder(ctx,input,run)
  assert.equal(created.path,join(path,input.name))
  assert.deepEqual((await listWorkspaceFolders(ctx,input,run)).folders,[created.path])
  await assert.rejects(createWorkspaceFolder(ctx,input,run),/Cannot create folder/)
  assert.equal((await remotePathState(target,path,root,run)).exists,true)
  assert.equal((await remotePathState(target,join(root,'missing'),root,run)).exists,false)
  await assert.rejects(remotePathState(target,home,root,run),/directory check failed/)
})

test('sync destination never replaces remote cwd, stale approvals fail after rebinding', async t => {
  const { server, root, cwd, ctx } = fixture(t)
  const entry = { serverId: server.id, remoteCwd: '/work/App' }
  writeWorkspaceMeta(cwd, server, { path: entry.remoteCwd, localPath: 'C:\\work\\App', codexProjectId: 'old' })
  const target = await resolveRemoteTarget(ctx, { sessionId: 'chat' })
  assert.equal(target.remotePath, entry.remoteCwd)
  assert.equal(verifySessionProject(ctx, 'chat', entry), entry.remoteCwd)
  writeWorkspaceMeta(cwd, { id: 's2' }, { path: entry.remoteCwd })
  assert.throws(() => verifySessionProject(ctx, 'chat', entry), /binding changed/)
  assert.deepEqual(listProjectMetas(root, 's1'), [])
  assert.deepEqual(readCodexWorkspaceMeta(cwd), { serverId: 's2', remotePath: entry.remoteCwd })
  writeWorkspaceMeta(cwd, server, { path: '/work/app' })
  assert.throws(() => verifySessionProject(ctx, 'chat', entry), /directory changed/)
})

test('project discovery and thread matching respect remote path semantics', () => {
  assert.equal(parseCodexProjects("[projects.'/work/App']\n[projects.'/work/app']").length, 2)
  assert.notEqual(normalizeThreadCwd('/work/App'), normalizeThreadCwd('/work/app'))
  assert.notEqual(normalizeThreadCwd('/work/a\\b'), normalizeThreadCwd('/work/a/b'))
  assert.equal(normalizeThreadCwd('D:\\work\\App\\'), normalizeThreadCwd('d:/WORK/app'))
  assert.equal(normalizeThreadCwd('/'), '/')
})

test('legacy mixed-case placeholder survives discovery of a lowercase sibling', t => {
  const { server, root } = fixture(t)
  const old = projectDirName('/work/app')
  writeWorkspaceMeta(join(root, old), server, { path: '/Work/app' })
  assert.equal(projectDirName('/Work/app', server), old)
  assert.notEqual(projectDirName('/work/app', server), old)
})

test('session cannot continue another thread on the same server', t => {
  const { server } = fixture(t)
  assert.throws(() => sessionProjectDirectory('chat', { serverId: server.id },
    { serverId: server.id, threadId: 'old' }, 'new'), /binding changed/)
})

test('directory changed between status and steer prevents writing', async () => {
  let reads = 0
  const connect = async () => ({
    close() {},
    async request(method) {
      assert.equal(method, 'thread/read')
      return { thread: { id: 'th', cwd: ++reads === 1 ? '/work/app' : '/other/app',
        turns: [{ id: 'turn', status: 'inProgress' }] } }
    },
  })
  await assert.rejects(steerComposerText({ remotePath: '/work/app' }, 'th', 'hello', undefined, connect), /directory changed/)
  assert.equal(reads, 2)
})
