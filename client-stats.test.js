import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

function loadStats() {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const start = source.indexOf('    const remoteProjections =')
  const end = source.indexOf('    function RemoteTurnControls', start)
  const React = {
    // The old test fixture always rendered the open dialog; keep that shape
    // while the component now owns its own popover positioning.
    useState: () => [true],
    useRef: initial => ({ current: initial }),
    useEffect() {},
    useId: () => 'dsh-quota-test',
  }
  const window = { innerWidth: 1000, addEventListener() {}, removeEventListener() {} }
  return Function('React', 'window', 'document', 'h', 'runtimeT', 'createPortal',
    'useDismissOnOutsidePointer', source.slice(start, end) + '\nreturn { showRemoteProjections, QuotaPill }')(
    React, window, {}, (tag, props, ...children) => ({ tag, props, children }), key => key, panel => panel, () => {})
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

test('quota pill ignores expired windows, preserves zero and opens a separate dialog', () => {
  const { QuotaPill } = loadStats()
  const quota = { time: Date.now(), windows: [
    { minutes: 300, remaining: 0, reset: 1 }, { minutes: 10080, remaining: 44 },
  ] }
  const [button, panel] = QuotaPill({ quota }).children
  assert.equal(button.children.at(-1), 'stats.quota 44% *')
  assert.equal(panel.props.role, 'dialog')
  assert.match(JSON.stringify(panel), /5h.*stats.reset.*7d.*44%/)
  quota.windows[0].reset = null
  assert.equal(QuotaPill({ quota }).children[0].children.at(-1), 'stats.quota 0%')
  assert.match(JSON.stringify(QuotaPill({})), /stats.unavailable/)
})

test('quota pill does not depend on the removed useAnchoredPosition export', () => {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /useAnchoredPosition/)
})
