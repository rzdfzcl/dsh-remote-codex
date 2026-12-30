import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteCodexAdapter } from '../../src/codex/codex-bridge.js'
import { discoverCodexModelCatalog } from '../../src/remote/remote-models.js'

const raw = JSON.stringify({ models: [{
  slug: 'demo',
  supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
  default_reasoning_level: 'low',
}] })

function discover(host, live, disk = '', effort = 'high') {
  return discoverCodexModelCatalog({}, { host, command: 'codex' }, async (_, command) => {
    if (command.includes('config.toml')) {
      return { exitCode: 0, stdout: `model = "demo"\nmodel_reasoning_effort = "${effort}"` }
    }
    if (command.includes('models_cache.json')) return { exitCode: 0, stdout: disk }
    if (live instanceof Error) throw live
    return { exitCode: live ? 0 : 1, stdout: live }
  })
}

test('restored model resolves efforts before listModels even when debug models times out', async () => {
  const adapter = new RemoteCodexAdapter({})
  adapter.loadCatalog = () => discover('cold', Object.assign(new Error(), { code: 'TIMEOUT' }), '\ufeff' + raw)
  const model = await adapter.resolveModel('remote-codex', 'demo')
  assert.deepEqual(model.reasoning.efforts.map(entry => entry.id), ['low', 'high'])
  assert.equal(model.reasoning.defaultEffort, 'high')
})

test('failed refresh keeps real efforts and reapplies current config without mutating old selections', async () => {
  const initial = await discover('warm', raw)
  const next = await discover('warm', 'invalid JSON', '', 'low')
  assert.equal(initial.models[0].defaultEffort, 'high')
  assert.equal(next.models[0].defaultEffort, 'low')
  assert.equal(next.models[0].efforts.length, 2)
  assert.equal(next.degraded, true)
})

test('config alone cannot borrow another server’s efforts or mask recovery', async () => {
  await discover('first', raw)
  const limited = await discover('second', '')
  assert.deepEqual(limited.models[0].efforts, [])
  const recovered = await discover('second', '', raw)
  assert.equal(recovered.models[0].efforts.length, 2)
  assert.equal(recovered.changed, true)
})
