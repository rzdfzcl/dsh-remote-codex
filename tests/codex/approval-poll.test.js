import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerServerApi } from '../../src/server/server-api.js'
import { attachTurnApprovals, closeAllApprovalBridges } from '../../src/codex/codex-approvals.js'

test('opening an imported active Goal never resolves SSH or takes ownership, even with a pending turn', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-passive-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    closeAllApprovalBridges()
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  mkdirSync(join(home, 'remote-codex'))
  const routes = new Map()
  let lookups = 0
  const ctx = {
    get fiber() { lookups++; throw new Error('Unexpected server lookup') },
    get(name) {
      if (name === 'connection') return { fetch: { register(route) { routes.set(route.path, route.fetch) } } }
      lookups++
    },
    inject(names, fn) { if (names.includes('connection')) fn(this) },
    effect(fn) { fn() },
  }
  registerServerApi(ctx)
  async function poll(endpoint) {
    const path = '/api/dsh-remote-codex/session-' + endpoint
    const response = await routes.get(path)(new Request('http://localhost' + path + '?sessionId=s'))
    assert.equal(response.status, 200)
    return response.json()
  }
  for (const pendingTurnId of [undefined, 'in-progress']) {
    const s = { serverId: 'remote', threadId: 'thread', remoteGoal: { status: 'active' }, pendingTurnId }
    writeFileSync(join(home, 'remote-codex', 'session-sync.json'), JSON.stringify({ sessions: { s } }))
    assert.equal((await poll('goal')).goal.status, 'active')
    for (let i = 0; i < 3; i++) {
      const { bridge, approvals } = await poll('approvals')
      assert.equal(bridge.threadId, '')
      assert.equal(bridge.error, '')
      assert.deepEqual(approvals, [])
    }
  }
  assert.equal(lookups, 0)
  const live = attachTurnApprovals('s', 'thread', () => assert.fail('unexpected RPC'))
  assert.equal((await poll('approvals')).bridge.connected, true)
  live.close()
  assert.equal((await poll('approvals')).bridge.connected, false)
})
