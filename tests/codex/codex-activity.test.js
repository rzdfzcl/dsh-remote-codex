import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cliActivity, hostWriter, activityRecorder } from '../../src/codex/codex-activity.js'

const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
const code = source.slice(source.indexOf('    function completedArguments'), source.indexOf('    function apply(ctx)'))
const definition = Function(code + '\nreturn remoteActivityDefinition()')()

function project(records) {
  const nodes = new Map()
  const location = { kind: 'step', turn: { turn: 2 }, step: { step: 1 } }
  for (const [seq, data] of records.entries()) {
    const event = { seq, time: seq + 10, data, ignorable: true }
    const { role, id } = definition.match['plugin:remote-codex/activity'](event)
    const match = { event, location }
    const context = nodes.get(id) || { key: id, id, matches: [] }
    assert.equal(role, context.start ? 'update' : 'start')
    context.start ??= match
    context.matches.push(match)
    context.state = definition[role](context, match)
    context.node = definition.buildViewNode(context)
    assert.equal(context.node.kind, 'tool-call')
    assert.equal(context.node.anchorSeq, context.start.event.seq)
    nodes.set(id, context)
  }
  return [...nodes.values()].map(c => c.node.data.root)
}

test('native terminal keeps one row on replay and retains bounded output and exit status', () => {
  const records = []
  const a = activityRecorder({ isWindows: true, remotePath: 'D:\\app' }, data => records.push(data))
  const item = { id: '1', type: 'commandExecution', command: 'npm test' }
  a.itemEvent(item, false)
  assert.equal(project(records)[0].phase, 'start')
  a.itemEvent(item, false)
  a.itemEvent({ ...item, exitCode: 1 }, true, 'x'.repeat(5000))
  a.itemEvent(item, true)
  a.finish('', 'completed')
  assert.equal(records.length, 2)
  const [root] = project(records)
  assert.equal(root.call.name, 'pwsh')
  assert.equal(root.args.text('command'), item.command)
  assert.equal(root.content[0].text, 'x'.repeat(4000) + '\n[exit code: 1]')
})

test('edit links, diff metadata and shell patches use the same workspace path', () => {
  for (const [remotePath, path] of [
    ['C:\\WorkSpace\\dsh-remote-codex', 'C:\\WorkSpace\\dsh-remote-codex\\src\\index.js'],
    ['C:\\WorkSpace\\dsh-remote-codex', '\\\\?\\c:\\workspace\\DSH-REMOTE-CODEX\\src\\index.js'],
    ['/repo/', '/repo/src/index.js'],
  ]) {
    const records = []
    const a = activityRecorder({ remotePath }, data => records.push(data))
    const diff = '@@ -1 +1 @@\n-old\n+new\n'
    const item = { id: 'file', type: 'fileChange', changes: [{ kind: 'update', path, diff }] }
    a.itemEvent(item, false)
    a.itemEvent(item, true)
    a.finish('diff --git a/src/index.js b/src/index.js\n+++ b/src/index.js\n' + diff, 'completed')
    const roots = project(records)
    assert.equal(roots.length, 1)
    assert.equal(roots[0].args.text('file_path'), 'src/index.js')
    assert.equal(roots[0].meta.path, 'src/index.js')
    assert.equal(roots[0].meta.diffs[0].path, 'src/index.js')
  }
})

test('activity preserves mount identity and paths outside the remote project', () => {
  for (const [target, path] of [
    [{ remotePath: '/repo' }, '/repo-other/file'],
    [{ remotePath: '/repo' }, '/repo/../file'],
    [{ remotePath: '/repo' }, '/Repo/file'],
    [{ remotePath: '/.dsh-map-id/workspace', mappingId: 'id' }, '/.dsh-map-id/workspace/file'],
  ]) {
    const records = []
    const a = activityRecorder(target, data => records.push(data))
    a.itemEvent({ id: '1', type: 'fileChange', changes: [{ kind: 'add', path, diff: 'new' }] }, true)
    assert.equal(records[0].args.file_path, path)
  }
})

test('file items and final shell patch produce distinct native diffs without duplicate paths', () => {
  const records = []
  const a = activityRecorder({}, data => records.push(data))
  const diff = '@@ -1 +1 @@\n-old\n+new\n@@ -5 +5 @@\n-a\n+b\n'
  a.itemEvent({ id: 'file', type: 'fileChange', changes: [
    { kind: { type: 'update' }, path: '/repo/x', diff },
    { kind: { type: 'add' }, path: '/repo/y', diff: 'created' },
  ] }, true)
  a.finish(['x', 'z'].map(p => 'diff --git a/' + p + ' b/' + p + '\n--- a/' + p + '\n+++ b/' + p + '\n' + diff).join(''), 'completed')
  const roots = project(records)
  assert.deepEqual(roots.map(r => r.name), ['edit', 'write', 'edit'])
  assert.deepEqual(roots[0].meta.diffs[1], { path: '/repo/x', oldText: 'a', newText: 'b' })
  assert.equal(roots[1].args.text('content'), 'created')
  assert.equal(roots[2].meta.path, 'z')
})

test('interrupted tools settle as errors without recording private MCP arguments', () => {
  const records = []
  const a = activityRecorder({}, data => records.push(data))
  a.itemEvent({ type: 'mcpToolCall', id: 'a', server: 's', tool: 't', arguments: { token: 'secret' } }, false)
  a.finish('', 'interrupted')
  assert.equal(project(records)[0].isError, true)
  assert.ok(!JSON.stringify(records).includes('secret'))
  assert.ok(!source.includes('turn.activity'))
})

test('DSH 0.3 resolves the host session-store writer even when dsh-session only exports types', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-session-host-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const base = join(dir, 'host.cjs')
  for (const name of ['dsh-session', 'dsh-session-store']) {
    const path = join(dir, 'node_modules', '@deepseek-ai', name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'index.js'), name === 'dsh-session' ? 'module.exports = {}'
      : 'module.exports = {Session: class Session {}, appendPluginRecord() {}}')
  }
  const api = createRequire(base)('@deepseek-ai/dsh-session-store')
  assert.equal(hostWriter(new api.Session(), [base]), api.appendPluginRecord)
  assert.equal(hostWriter({}, [base]), undefined)
})

test('CLI command events project to the same native terminal node', () => {
  const records = []
  const recorder = activityRecorder({}, data => records.push(data))
  const item = { type: 'command_execution', id: 'cmd', command: 'pwd' }
  cliActivity(recorder, { type: 'item.started', item })
  cliActivity(recorder, { type: 'item.completed', item: { ...item, exit_code: 0, aggregated_output: '/repo' } })
  recorder.finish('', 'closed')
  const roots = project(records)
  assert.equal(roots.length, 1)
  assert.equal(roots[0].name, 'bash')
  assert.match(roots[0].content[0].text, /repo/)
})

test('native progress nodes use their own sequence and preserve the complete shell command on expansion', () => {
  const location = { kind: 'step', turn: { turn: 1 }, step: { step: 2 } }
  const records = []
  const a = activityRecorder({ isWindows: true }, data => records.push(data))
  a.stage({ type: 'agent_message', phase: 'commentary', id: 'x', text: 'Checking' }, true)
  const command = '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command git status'
  a.itemEvent({ id: 'tool', type: 'commandExecution', command }, false)
  a.itemEvent({ id: 'tool', type: 'commandExecution', exitCode: 0 }, true)
  const event = { data: records[0], seq: 9, time: 10, ignorable: true }
  const match = { event, location }
  const { id } = definition.match['plugin:remote-codex/activity'](event)
  const node = definition.buildViewNode({ id, key: id, matches: [match], start: match, state: event })
  assert.equal(node.kind, 'assistant-step')
  assert.equal(node.anchorSeq, 9)
  assert.deepEqual(node.data.blocks, [{ kind: 'text', text: 'Checking' }])
  const [root] = project(records.slice(1))
  assert.equal(root.args.text('description'), 'git status')
  assert.equal(root.args.text('command'), command)
})
