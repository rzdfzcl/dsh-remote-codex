import test from 'node:test'
import assert from 'node:assert/strict'
import { RemoteCodexAdapter } from '../../src/codex/codex-bridge.js'
import { discoverCodexModelCatalog } from '../../src/remote/remote-models.js'

test('DSH only blocks images when the remote model explicitly excludes them', async () => {
  const adapter = new RemoteCodexAdapter({})
  const models = [
    { slug: 'unknown' },
    { slug: 'empty', input_modalities: [] },
    { slug: 'text', input_modalities: ['text'], supports_image_detail_original: true },
    { slug: 'vision', inputModalities: ['image'] },
    { slug: 'legacy', supports_image_detail_original: true },
  ]
  const catalog = await discoverCodexModelCatalog({}, { host: 'images', command: 'codex' },
    async (_, command) => ({
      exitCode: 0,
      stdout: command.includes('config.toml') ? 'model = "configured"' : JSON.stringify({ models }),
    }))
  adapter.loadCatalog = async () => catalog
  const listed = await adapter.listModels('remote-codex')
  assert.equal(listed.length, 6)
  for (const item of listed) {
    const { model } = await adapter.prepareCall('remote-codex', item.id)
    const expected = item.id === 'text' ? ['text'] : ['text', 'image']
    assert.deepEqual(item.inputModalities, expected, item.id)
    assert.deepEqual(model.inputModalities, expected, item.id)
  }
  assert.deepEqual((await adapter.resolveModel('remote-codex', 'missing')).inputModalities, ['text', 'image'])
})
