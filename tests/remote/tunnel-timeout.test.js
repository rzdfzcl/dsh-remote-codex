import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { waitForLocalPort } from '../../src/remote/remote-projects.js'

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const probes = []
  t.mock.method(net, 'connect', () => {
    const socket = new EventEmitter()
    socket.destroy = () => { socket.destroyed = true }
    socket.setTimeout = (_, fn) => socket.once('timeout', fn)
    probes.push(socket)
    return socket
  })
  return probes
}

test('tunnel deadline closes a hanging socket even below the retry interval', async t => {
  const probes = fixture(t)
  const result = waitForLocalPort(1234, 50)
  t.mock.timers.tick(50)
  await assert.rejects(result, /did not become ready/)
  assert.equal(probes[0].destroyed, true)
  probes[0].emit('error', new Error('late'))
  t.mock.timers.tick(1000)
  assert.equal(probes.length, 1)
})

test('SSH exit cancels both a pending connect and a scheduled retry', async t => {
  const probes = fixture(t)
  for (const failed of [true, false]) {
    const controller = new AbortController()
    const result = waitForLocalPort(1234, 20000, controller.signal)
    if (failed) probes.at(-1).emit('error', new Error('refused'))
    controller.abort(new Error('tunnel exited'))
    await assert.rejects(result, /tunnel exited/)
    assert.ok(probes.at(-1).destroyed)
    t.mock.timers.tick(1000)
  }
  assert.equal(probes.length, 2)
})

test('late events cannot complete the next probe or reopen a ready tunnel', async t => {
  const probes = fixture(t)
  const result = waitForLocalPort(1234, 20000)
  probes[0].emit('timeout')
  t.mock.timers.tick(300)
  probes[0].emit('connect')
  assert.ok(!probes[1].destroyed)
  probes[1].emit('connect')
  await result
  assert.ok(probes[1].destroyed)
  t.mock.timers.tick(20000)
  assert.equal(probes.length, 2)
})
