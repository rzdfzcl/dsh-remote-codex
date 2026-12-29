import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function loadStats() {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const start = source.indexOf('    const remoteProjections =')
  const end = source.indexOf('    function RemoteTurnControls', start)
  return Function(source.slice(start, end) + '\nreturn { showRemoteProjections, quotaHalves }')()
}

function loadQuotaCss() {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const start = source.indexOf('    function quotaIconDeclarations')
  const end = source.indexOf('    function workspaceViewStorageKey', start)
  const { quotaHalves } = loadStats()
  return Function('quotaHalves', 'getComputedStyle',
    source.slice(start, end) + '\nreturn { accountQuotaCss, accountQuotaArea }')(
    quotaHalves,
    () => ({ content: '""', paddingRight: '6px' }),
  )
}

test('remote projections keep host sequence and restore newer host values across shared views', () => {
  const { showRemoteProjections } = loadStats()
  let sync
  const rows = new Map([['tokenUsage', { kind: 'sequenced', seq: 3, value: {} }]])
  const store = { rows, changed() {}, subscribeAny(fn) { sync = fn; return () => { sync = null } } }
  const stats = { turns: 1, steps: 5, input: 2000, cached: 1500, output: 100, elapsed: 3000,
    context: { last: 300, limit: 1000 } }
  const close = showRemoteProjections(store, stats)
  assert.deepEqual(rows.get('tokenUsage'), { kind: 'sequenced', seq: 3, value: {
    uncachedInputTokens: 500, cacheReadTokens: 1500, cacheWriteTokens: 0, outputTokens: 100,
  } })
  assert.equal(rows.get('sessionStats').value.decodeMs, 3000)
  assert.deepEqual(rows.get('contextPressure').value, { pressureTokens: 300, contextWindow: 1000 })
  const next = { kind: 'sequenced', seq: 4, value: {} }
  rows.set('tokenUsage', next)
  sync()
  const closeSecond = showRemoteProjections(store, { ...stats, output: 200, context: null })
  close()
  assert.equal(rows.has('contextPressure'), false)
  assert.equal(rows.get('tokenUsage').value.outputTokens, 200)
  closeSecond()
  assert.equal(sync, null)
  assert.deepEqual([...rows], [['tokenUsage', next]])
})

test('server quota splits primary and secondary windows and ignores expired ones', () => {
  const { quotaHalves } = loadStats()
  const now = 10000
  const quota = { windows: [
    { index: 0, remaining: 0, reset: 1 },
    { index: 1, remaining: 44, reset: 20000 },
    { index: 0, remaining: 12, reset: null },
  ] }
  assert.deepEqual(quotaHalves(quota, now), { primary: 12, secondary: 44 })
  assert.deepEqual(quotaHalves({ windows: [{ index: 0, remaining: 0, reset: 1 }] }, now),
    { primary: null, secondary: null })
  assert.deepEqual(quotaHalves(null, now), { primary: null, secondary: null })
})

test('account row shows the two-half quota ring at its right edge', () => {
  const { accountQuotaCss } = loadQuotaCss()
  const quota = { windows: [{ index: 0, remaining: 100 }, { index: 1, remaining: 44 }] }
  const css = accountQuotaCss({ id: 'server-1' }, quota)
  assert.match(css, /button\[data-signed-out="false"\]\[aria-haspopup="menu"\]:not\(\[data-collapsed="true"\]\)::after/)
  assert.match(css, /margin-left: auto/)
  assert.match(css, /width: 40px; height: 40px/)
  assert.match(css, /conic-gradient\(from 270deg/)
  assert.match(css, /var\(--dsw-alias-label-primary\) 0deg 180\.00deg/)
  assert.match(css, /var\(--dsw-alias-label-tertiary\) 180deg 259\.20deg/)
  assert.match(css, /mask: url\("data:image\/svg\+xml/)
  assert.match(css, /center \/ 40px 40px no-repeat/)
  assert.doesNotMatch(css, /state-error-primary/)
  assert.equal(accountQuotaCss(null, quota), '')
})

test('account icon keeps the ring while one window remains, and warns when low', () => {
  const { accountQuotaCss } = loadQuotaCss()
  const partial = accountQuotaCss({ id: 'server-1' }, { windows: [
    { index: 0, remaining: 0 }, { index: 1, remaining: 84 },
  ] })
  assert.doesNotMatch(partial, /content: "!"/)
  assert.match(partial, /conic-gradient\(from 270deg/)
  assert.match(partial, /state-error-primary/)
  assert.match(partial, /circle at 12\.5% 50%/)
  assert.match(partial, /0 2\.5px, transparent 2\.8px/)
  assert.match(partial, /cx%3D%222%22%20cy%3D%228%22%20r%3D%221%22/)
  assert.doesNotMatch(partial, /circle at 87\.5% 50%/)
  const low = accountQuotaCss({ id: 'server-1' }, { windows: [
    { index: 0, remaining: 50 }, { index: 1, remaining: 5 },
  ] })
  assert.match(low, /M8%205\.4L10\.6%208L8%2010\.6L5\.4%208Z/)
  assert.match(low, /state-error-primary/)
  assert.match(low, /circle at 87\.5% 50%/)
  assert.doesNotMatch(low, /circle at 12\.5% 50%/)
  const both = accountQuotaCss({ id: 'server-1' }, { windows: [
    { index: 0, remaining: 5 }, { index: 1, remaining: 8 },
  ] })
  assert.match(both, /circle at 12\.5% 50%/)
  assert.match(both, /circle at 87\.5% 50%/)
})

test('account icon becomes a gray ring with an exclamation when all quota is used', () => {
  const { accountQuotaCss } = loadQuotaCss()
  const css = accountQuotaCss({ id: 'server-1' }, { windows: [
    { index: 0, remaining: 0 }, { index: 1, remaining: 0 },
  ] })
  assert.match(css, /content: "!"/)
  assert.match(css, /border: 1\.5px solid var\(--dsw-alias-border-l3\)/)
  assert.match(css, /background: transparent/)
  assert.match(css, /color: var\(--dsw-alias-label-tertiary\)/)
  assert.doesNotMatch(css, /conic-gradient\(from 270deg/)
})

test('account quota icon hit area sits on the right edge', () => {
  const { accountQuotaArea } = loadQuotaCss()
  const button = { getBoundingClientRect: () => ({ top: 0, bottom: 44, left: 0, right: 200 }) }
  assert.equal(accountQuotaArea({ clientX: 190, clientY: 10 }, button), true)
  assert.equal(accountQuotaArea({ clientX: 160, clientY: 10 }, button), true)
  assert.equal(accountQuotaArea({ clientX: 100, clientY: 10 }, button), false)
  assert.equal(accountQuotaArea({ clientX: 190, clientY: 60 }, button), false)
})

test('session readouts no longer render the quota pill', () => {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /QuotaPill/)
  assert.doesNotMatch(source, /data-composer-stat': 'quota'/)
})
