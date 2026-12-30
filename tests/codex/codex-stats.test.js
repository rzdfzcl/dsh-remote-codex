import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newestQuota, quotaScript, quotaWindows, reduceStats, statsScript } from '../../src/codex/codex-stats.js'

const id = '00000000-0000-0000-0000-000000000001'
const event = (type, payload, n = 1) => JSON.stringify({
  timestamp: new Date(n * 1000).toISOString(), ordinal: n, type: 'event_msg', payload: { type, ...payload },
})
const usage = event('token_count', {
  info: {
    total_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 100, total_tokens: 2100 },
    last_token_usage: { total_tokens: 300 }, model_context_window: 1000,
  },
  rate_limits: { primary: { used_percent: 90, window_minutes: 300, resets_at: 123 } },
}, 2)

test('duplicate usage and quota-only updates do not inflate steps, tokens or context', () => {
  const s = { turns: 0, steps: 0, elapsed: 0 }
  for (const line of [event('task_started'), usage, usage, event('token_count', { info: null }), event('task_complete', {}, 4)]) reduceStats(s, line)
  assert.equal(s.tokens, 2100)
  assert.equal(s.steps, 1)
  assert.equal(s.turns, 1)
  assert.equal(s.elapsed, 3000)
  assert.equal(s.input, 2000)
  assert.equal(s.cached, 1500)
  assert.equal(s.cache, 75)
  assert.deepEqual(s.context, { last: 300, limit: 1000 })
  assert.deepEqual(s.quota.windows, [{ index: 0, minutes: 300, remaining: 10, reset: 123000 }])
})

test('account API windows preserve zero, clamp overflow, ignore missing and unrelated limits', () => {
  assert.deepEqual(quotaWindows({ primary: { usedPercent: 0 }, secondary: { usedPercent: 101 } }).map(w => w.remaining), [100, 0])
  assert.deepEqual(quotaWindows({ limitId: 'review', primary: { usedPercent: 0 } }), [])
  assert.deepEqual(quotaWindows({ primary: { usedPercent: null } }), [])
  assert.throws(() => statsScript(false, '../*', 0))
})

test('newest quota is selected across account and session snapshots', () => {
  const old = { windows: [{ remaining: 80 }], time: 100 }
  const fresh = { windows: [{ remaining: 44 }], time: 200 }
  assert.equal(newestQuota(old, null, fresh, { windows: [] }), fresh)
  assert.equal(newestQuota(null, { windows: [{ remaining: 1 }] }), undefined)
})

const win = process.platform === 'win32'
const bash = 'C:/Program Files/Git/bin/bash.exe'
for (const windows of [true, false]) {
  test((windows ? 'PowerShell' : 'POSIX') + ' incremental rollout filter', {
    skip: windows ? !win : win && !existsSync(bash),
  }, t => {
    const home = mkdtempSync(join(tmpdir(), 'stats-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const dir = join(home, 'sessions', '2026', '12', '29')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'rollout-date-' + id + '.jsonl')
    const start = event('task_started') + '\n' + event('agent_message', { message: 'private' }) + '\n'
    const data = start + usage + '\n' + event('task_complete', { last_agent_message: 'private' }) + '\n'
    writeFileSync(file, data)
    function read(offset) {
      const script = statsScript(windows, id, offset)
      const args = windows ? script.split(' ').slice(1) : ['-c', script]
      const env = { ...process.env, CODEX_HOME: home.replaceAll('\\', '/') }
      return execFileSync(windows ? 'powershell' : win ? bash : 'sh', args, {
        env, encoding: 'utf8', stdio: 'pipe',
      }).trim().split(/\r?\n/)
    }
    const lines = read(0)
    assert.equal(Number(lines[0]), Buffer.byteLength(data))
    assert.deepEqual(lines.slice(1).map(x => JSON.parse(x).payload.type), ['task_started', 'token_count', 'task_complete'])
    assert.ok(!lines.join('').includes('private'))
    assert.deepEqual(read(Buffer.byteLength(start)).slice(1), lines.slice(2))
    assert.equal(read(Buffer.byteLength(data)).length, 1)
  })
}

for (const windows of [true, false]) {
  test((windows ? 'PowerShell' : 'POSIX') + ' quota fallback reads the newest rollout snapshot', {
    skip: windows ? !win : win && !existsSync(bash),
  }, t => {
    const home = mkdtempSync(join(tmpdir(), 'quota-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const dir = join(home, 'sessions', '2026', '12', '29')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'rollout-date-' + id + '.jsonl')
    const newer = event('token_count', {
      info: null,
      rate_limits: { primary: { used_percent: 40, window_minutes: 300, resets_at: 456 } },
    }, 3)
    writeFileSync(file, [usage, 'not-json', newer, event('task_complete', {}, 4)].join('\n') + '\n')
    const script = quotaScript(windows)
    const args = windows ? script.split(' ').slice(1) : ['-c', script]
    const env = { ...process.env, CODEX_HOME: home.replaceAll('\\', '/') }
    const output = execFileSync(windows ? 'powershell' : win ? bash : 'sh', args, {
      env, encoding: 'utf8', stdio: 'pipe',
    }).trim()
    const parsed = JSON.parse(output)
    assert.equal(parsed.payload.type, 'token_count')
    assert.equal(parsed.payload.rate_limits.primary.used_percent, 40)
    assert.equal(parsed.ordinal, 3)
  })
}
