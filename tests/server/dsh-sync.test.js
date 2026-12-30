import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCodexPermissions } from '../../src/server/dsh-sync.js'

test('live DSH permissions override remote defaults, including custom settings', () => {
  const remote = { sandbox: 'danger-full-access', approval: 'never' }
  const session = { preset: 'custom', sandbox: 'read-only', approval: 'ask' }
  const services = {
    agents: new Map([['s', { session }]]),
    sessions: new Map([['s', remote]]),
    sessionProjections: { stateOf: (s, key) => key === 'permissions' && s },
  }
  const read = () => resolveCodexPermissions({ get: k => services[k] }, 's', remote)
  assert.deepEqual(read(), { sandbox: 'read-only', approval: 'on-request', reviewer: 'user' })
  Object.assign(session, remote, { preset: 'auto' })
  assert.deepEqual(read(), { sandbox: 'workspace-write', approval: 'on-request', reviewer: 'user' })
})

test('named presets are resolved on every call and absent sessions use remote defaults', () => {
  const session = { name: 'full' }
  const full = { sandbox: 'danger-full-access', approval: 'never' }
  const services = {
    sessions: new Map([['s', session]]),
    permissionPresets: {
      current: s => s.name,
      resolve: name => name === 'full' ? full : { sandbox: 'workspace-write', approval: 'ask' },
    },
  }
  const read = id => resolveCodexPermissions({ get: k => services[k] }, id, { sandbox: 'read-only' })
  assert.deepEqual(read('s'), { ...full, reviewer: 'user' })
  session.name = 'normal'
  assert.deepEqual(read('s'), { sandbox: 'workspace-write', approval: 'on-request', reviewer: 'user' })
  assert.deepEqual(read('missing'), { sandbox: 'read-only', approval: 'on-request' })
})
