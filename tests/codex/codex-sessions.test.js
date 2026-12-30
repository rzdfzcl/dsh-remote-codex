import test from 'node:test'
import assert from 'node:assert/strict'
import { appendToExistingSession } from '../../src/codex/codex-sessions.js'

const ROUND = {
  userText: 'hello from the Codex app',
  assistantText: 'answer from the Codex app',
  synthetic: false,
  reason: { kind: 'completed' },
  startTime: 1000,
  endTime: 1100,
}

function appendedEvents() {
  const events = []
  return {
    events,
    append(type, data, opts) {
      const event = {
        type,
        seq: events.length,
        time: 2000 + events.length,
        data,
        ...(opts?.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}),
      }
      events.push(event)
      return event
    },
  }
}

function liveAgent(lastTurn = 5) {
  return {
    session: appendedEvents(),
    phase: { kind: 'idle', lastTurn },
  }
}

function liveContext(agent, boundary = { openTurnStartSeq: null, lastTurn: 5 }) {
  const flushes = []
  let resumes = 0
  return {
    flushes,
    resumes: () => resumes,
    ctx: {
      get(name) {
        if (name === 'agents') {
          return {
            get: id => (id === 's1' ? agent : undefined),
            turnBoundaryOf: session => (session === agent.session ? boundary : undefined),
            resume: async () => {
              resumes += 1
              throw new Error('a live session must not be resumed')
            },
          }
        }
        if (name === 'sessions') return { flush: async session => { flushes.push(session) } }
        return undefined
      },
    },
  }
}

test('importing history advances the live driver so the next turn does not repeat a number', async () => {
  const agent = liveAgent(5)
  const { ctx, flushes, resumes } = liveContext(agent)
  const result = await appendToExistingSession(
    ctx,
    's1',
    { maxTurn: 5, openTurn: false, live: true },
    [ROUND],
    'gpt-test',
  )
  assert.deepEqual(result, { appended: true })
  assert.equal(agent.phase.lastTurn, 6)
  assert.equal(agent.session.events[0].type, 'turn/start')
  assert.equal(agent.session.events[0].data.turn, 6)
  assert.equal(agent.session.events.at(-1).type, 'turn/end')
  assert.equal(agent.session.events.at(-1).data.turn, 6)
  assert.equal(flushes.length, 1)
  assert.equal(resumes(), 0)
  // The loop opens its next user turn from the driver baseline; it must
  // continue the log instead of reusing the imported turn 6.
  assert.equal(agent.phase.lastTurn + 1, 7)
})

test('a non-idle or unknown live driver defers instead of writing an unsynchronized turn', async () => {
  for (const agent of [
    { ...liveAgent(5), phase: { kind: 'running', turn: 5, step: 1 } },
    { session: appendedEvents() },
  ]) {
    const { ctx } = liveContext(agent)
    const before = agent.session.events.length
    const result = await appendToExistingSession(
      ctx,
      's1',
      { maxTurn: 5, openTurn: false, live: true },
      [ROUND],
      'gpt-test',
    )
    assert.deepEqual(result, { appended: false, deferred: true })
    assert.equal(agent.session.events.length, before)
  }
})

test('cold sessions append through the native persistence handle without publishing an agent', async () => {
  const existing = [
    { type: 'turn/start', seq: 0, time: 100, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 110, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  let appendCalls = 0
  let flushCalls = 0
  let closeCalls = 0
  let resumed = 0
  let appended
  const handle = {
    async read() {
      return { events: existing, eventState: 'owned' }
    },
    async append(events) {
      appendCalls += 1
      appended = events
    },
    async flush() { flushCalls += 1 },
    async close() { closeCalls += 1 },
  }
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          get: () => undefined,
          resume: async () => {
            resumed += 1
            throw new Error('cold import must not resume an agent')
          },
        }
      }
      if (name === 'sessionPersistence') {
        return {
          open: async (id, access) => {
            assert.equal(id, 's1')
            assert.equal(access, 'write')
            return handle
          },
        }
      }
      return undefined
    },
  }
  const result = await appendToExistingSession(
    ctx,
    's1',
    { maxTurn: 1, openTurn: false, live: false },
    [ROUND],
    'gpt-test',
  )
  assert.deepEqual(result, { appended: true })
  assert.equal(resumed, 0)
  assert.equal(appendCalls, 1)
  assert.equal(flushCalls, 1)
  assert.equal(closeCalls, 1)
  assert.equal(appended[0].type, 'turn/start')
  assert.equal(appended[0].data.turn, 2)
  assert.equal(appended[0].seq, 2)
  assert.equal(appended.at(-1).type, 'turn/end')
  assert.equal(appended.at(-1).data.turn, 2)
  assert.equal(appended.at(-1).seq, 7)
  assert.equal(appended.find(event => event.type === 'user/message').surfaceOp, 'append')
  assert.ok(appended.every((event, index) => index === 0 || event.seq === appended[index - 1].seq + 1))
  assert.ok(appended.every((event, index) => index === 0 || event.time >= appended[index - 1].time))
})

test('a writer owned by a live session defers instead of failing the refresh', async () => {
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessionPersistence') {
        return {
          open: async () => {
            const error = new Error('session "s1" is already owned by an active write handle')
            error.name = 'SessionAlreadyOwnedError'
            throw error
          },
        }
      }
      return undefined
    },
  }
  const result = await appendToExistingSession(
    ctx,
    's1',
    { maxTurn: 1, openTurn: false, live: false },
    [ROUND],
    'gpt-test',
  )
  assert.deepEqual(result, { appended: false, deferred: true })
})
