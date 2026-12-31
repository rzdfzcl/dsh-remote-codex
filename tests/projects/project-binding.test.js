import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { describeServers, listProjectMetas, projectDirName, readCodexWorkspaceMeta, readServers, saveServers, serverWorkspaceDir, writeWorkspaceMeta } from '../../src/server/server-config.js'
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

test('server settings save without a remote directory and drop the legacy field', async () => {
  const entry = { options: { config: { servers: [{ id: 'keep', name: 'Kept', host: 'old.example', remotePath: '/legacy' }] } } }
  const ctx = {
    fiber: { entry },
    get(name) {
      if (name === 'configEditor') {
        return { async edit(_entry, mutate) { entry.options.config = mutate(entry.options.config) } }
      }
      return undefined
    },
  }
  assert.equal('remotePath' in readServers(ctx)[0], false)
  const saved = await saveServers(ctx, [
    { name: 'TencentCloud', host: '81.70.45.215', port: 22, username: 'rzdfzcl' },
  ])
  assert.equal(saved.length, 1)
  assert.equal(saved[0].host, '81.70.45.215')
  assert.equal(saved[0].remotePath, undefined)
  assert.equal('remotePath' in saved[0], false)
  assert.equal('remotePath' in entry.options.config.servers[0], false)
  await assert.rejects(saveServers(ctx, [
    { name: 'Bad', host: 'm;<xGF#d*k&UYsXr5-EC', port: 22, username: 'Administrator' },
  ]), /主机地址格式不正确/)
  await assert.rejects(saveServers(ctx, [
    { name: 'Secret-password-value', host: '81.70.45.215', port: 22, username: 'Administrator', password: 'Secret-password-value' },
  ]), /不能填写或包含 SSH 密码/)
})

test('a new server stores its password under the id assigned during save', async () => {
  const entry = { options: { config: { servers: [] } } }
  const records = new Map()
  const ctx = {
    fiber: { entry },
    get(name) {
      if (name === 'configEditor') {
        return { async edit(_entry, mutate) { entry.options.config = mutate(entry.options.config) } }
      }
      if (name === 'credentials') {
        return {
          async readRecord(key) { return records.get(key) },
          async modifyRecord(key, mutate) {
            const record = await mutate(records.get(key))
            records.set(key, record)
            return record
          },
          async deleteRecord(key) { records.delete(key) },
          async describeRecord(key) { return { configured: records.has(key) } },
        }
      }
      return undefined
    },
  }
  const saved = await saveServers(ctx, [{
    name: 'NewServer',
    host: '81.70.45.215',
    port: 22,
    username: 'Administrator',
    password: 'S3cret-pass',
  }])
  assert.equal(saved.length, 1)
  const key = `dsh-remote-codex/server-${saved[0].id}`
  assert.equal(records.has(key), true)
  assert.equal(records.get(key).payload.password, 'S3cret-pass')
  assert.equal('password' in entry.options.config.servers[0], false)
})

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

test('local workspace membership follows the chosen server without changing execution or badges', async t => {
  const {ctx,server,home,registered,root}=fixture(t)
  const path=join(home,'App')
  mkdirSync(path)
  writeWorkspaceMeta(root,server)
  registered.set(root,{id:'parent'})
  const local={location:'local',path,serverId:server.id}
  const {workspaceId}=await addWorkspace(ctx,local)
  const [info]=await describeServers(ctx,[server])
  assert.equal(info.serverWorkspaceId,'parent')
  assert.deepEqual(info.localWorkspaceIds,[workspaceId])
  assert.deepEqual(info.projectWorkspaceIds,[])
  assert.equal(await resolveRemoteTarget(ctx,{sessionCwd:path}),undefined)
  assert.deepEqual(readdirSync(path),[])
  assert.equal((await addWorkspace(ctx,{...local,serverId:'s2'})).workspaceId,workspaceId)
  const [first,second]=await describeServers(ctx,[server,{id:'s2',dirName:'two'}])
  assert.deepEqual(first.localWorkspaceIds,[])
  assert.deepEqual(second.localWorkspaceIds,[workspaceId])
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
    assert.ok([input.path, '/other/App'].includes(path))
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
  await assert.rejects(addWorkspace(ctx,{...input,path:'relative/app'}, check), /absolute/)
  await assert.rejects(addWorkspace(ctx,input,async()=>({exists:false})), /does not exist/)
  assert.equal(registered.size,1)
  const other = await addWorkspace(ctx,{...input,path:'/other/App'}, check)
  assert.notEqual(other.workspaceId, first.workspaceId)
  assert.equal(registered.size,2)
})

test('remote picker lists safe directories and legacy upload requests are refused', async t => {
  const {ctx,server} = fixture(t)
  const input = {serverId:server.id}
  const result = await listWorkspaceFolders(ctx,input,async (target,script)=>{
    if (script === 'cmd /c echo %USERPROFILE%') return {exitCode:1,stdout:'',stderr:''}
    if (script === 'echo $HOME') return {exitCode:0,stdout:'/home\n',stderr:''}
    assert.equal(target.remotePath, '/home')
    assert.doesNotMatch(script,/tar |mkdir|config.toml/)
    return {exitCode:0,stdout:'./App\0./My Project\0./../outside\0'}
  })
  assert.deepEqual(result.folders,['/home/App','/home/My Project'])
  assert.deepEqual(result.roots,['/'])
  let commands = 0
  const nested = await listWorkspaceFolders(ctx,{...input,parent:'/home/App'},async (_,script)=>{
    if (script === 'cmd /c echo %USERPROFILE%') return {exitCode:1,stdout:''}
    if (script === 'echo $HOME') return {exitCode:0,stdout:'/home\n'}
    commands++
    return {exitCode:0,stdout:'./src\0'}
  })
  assert.deepEqual(nested.folders,['/home/App/src'])
  assert.equal(commands,1)
  for (const direction of ['upload',undefined]) {
    await assert.rejects(syncLocalProject(ctx,{...input,direction}), /Only downloads/)
  }
})

test('native directory probes use the remote home and handle spaces, Unicode and missing folders',async t=>{
  const {home,server,ctx}=fixture(t)
  const root=join(realpathSync.native(home),'server root')
  const path=join(root,"App's 项目")
  mkdirSync(path,{recursive:true})
  const outside=join(realpathSync.native(home),'outside')
  mkdirSync(outside)
  const target={isWindows:process.platform==='win32'}
  const run=async (_,command)=>{
    if(command==='cmd /c echo %USERPROFILE%')return target.isWindows?{exitCode:0,stdout:root+'\r\n',stderr:''}:{exitCode:1,stdout:'',stderr:''}
    if(command==='echo $HOME')return target.isWindows?{exitCode:1,stdout:'',stderr:''}:{exitCode:0,stdout:root+'\n',stderr:''}
    const [exe,...args]=target.isWindows ? command.split(' ') : ['sh','-c',command]
    const result=spawnSync(exe,args,{encoding:'utf8',windowsHide:true})
    return {exitCode:result.status,stdout:result.stdout,stderr:result.stderr}
  }
  const {folders,roots}=await listWorkspaceFolders(ctx,{serverId:server.id},run)
  assert.ok(roots.includes(process.platform==='win32'?root.slice(0,3):'/'))
  assert.ok(roots.every(path=>!folders.includes(path)))
  assert.deepEqual(folders,[path])
  const returned=await listWorkspaceFolders(ctx,{serverId:server.id,parent:root},run)
  assert.equal(returned.path,root)
  assert.deepEqual(returned.folders,[path])
  const input={serverId:server.id,parent:path,name:"New 项目"}
  for (const name of ['..','a/b','a\\b','.dsh-map-private','']) {
    await assert.rejects(createWorkspaceFolder(ctx,{...input,name},run),/Invalid folder|mapped workspace/)
  }
  assert.deepEqual((await listWorkspaceFolders(ctx,{serverId:server.id,parent:outside},run)).folders,[])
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
