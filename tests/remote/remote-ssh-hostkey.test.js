import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import {
  canRebuildHostKey,
  ensureHostKey,
  isHostKeyFailure,
  recoverHostKey,
  runSshCollect,
  runSshLines,
} from '../../src/remote/remote-ssh.js'

let ssh2
try { ssh2 = createRequire(import.meta.url)('ssh2') } catch {}

const hasCommand = (command) => !spawnSync(command, ['-?'], { windowsHide: true }).error

function makeKey(dir, name) {
  const path = join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path], { windowsHide: true })
  return path
}

function publicParts(path) {
  return readFileSync(`${path}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')
}

function targetFor(port, known, extra = {}) {
  return {
    host: '127.0.0.1',
    port,
    username: 'fixture',
    password: 'secret',
    privateKeyPath: '',
    passphrase: '',
    sshBinary: '',
    sshOptions: [
      '-F', 'none',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'IdentityAgent=none',
      '-o', 'PreferredAuthentications=password',
      '-o', 'PubkeyAuthentication=no',
      '-o', `UserKnownHostsFile="${known.replaceAll('\\', '/')}"`,
    ],
    remotePath: '',
    isWindows: false,
    ...extra,
  }
}

async function startServer(dir) {
  const { Server } = ssh2
  const hostKey = makeKey(dir, 'host-new')
  const oldKey = makeKey(dir, 'host-old')
  const server = new Server({ hostKeys: [readFileSync(hostKey)] }, (client) => {
    client.on('error', () => {})
    client.on('authentication', (auth) => {
      if (auth.method === 'password' && auth.username === 'fixture' && auth.password === 'secret') auth.accept()
      else auth.reject()
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec) => {
          const stream = acceptExec()
          stream.write('DSH_REMOTE_CODEX_OK\n')
          stream.exit(0)
          stream.end()
        })
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, port: server.address().port, hostKey, oldKey }
}

function staleKnownHosts(dir, port, oldKey) {
  const known = join(dir, 'known_hosts')
  writeFileSync(known, `[127.0.0.1]:${port} ${readFileSync(`${oldKey}.pub`, 'utf8').trim()}\n`)
  return known
}

test('host key failure detection requires a non-zero exit and a verification error', () => {
  const banner = 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.'
  assert.equal(isHostKeyFailure({ exitCode: 255, stderr: banner }), true)
  assert.equal(isHostKeyFailure({ exitCode: 0, stderr: banner }), false)
  assert.equal(isHostKeyFailure({ exitCode: 255, stderr: 'Permission denied (publickey,password).' }), false)
  assert.equal(isHostKeyFailure({ exitCode: 255, stderr: '' }), false)
  assert.equal(canRebuildHostKey({ password: 'secret' }), true)
  assert.equal(canRebuildHostKey({ password: '' }), false)
  assert.equal(canRebuildHostKey({ passphrase: 'secret' }), false)
})

test('recoverHostKey removes only the changed host entry and keeps a backup', async (t) => {
  if (!hasCommand('ssh-keygen') || !hasCommand('ssh')) {
    t.skip('OpenSSH tools are unavailable')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hostkey-recover-'))
  try {
    const oldKey = makeKey(dir, 'old-host')
    const keepKey = makeKey(dir, 'other-host')
    const known = join(dir, 'known_hosts')
    const oldLine = `[127.0.0.1]:2222 ${readFileSync(`${oldKey}.pub`, 'utf8').trim()}`
    const keepLine = `other.example ${readFileSync(`${keepKey}.pub`, 'utf8').trim()}`
    writeFileSync(known, `${oldLine}\n${keepLine}\n`)

    const recovery = await recoverHostKey(targetFor(2222, known))
    assert.equal(recovery.recovered, true)
    assert.equal(recovery.entry, '[127.0.0.1]:2222')
    assert.equal(existsSync(recovery.knownHosts), true)
    assert.equal(recovery.knownHosts.endsWith('known_hosts'), true)
    const text = readFileSync(known, 'utf8')
    assert.doesNotMatch(text, /\[127\.0\.0\.1\]:2222/)
    assert.match(text, /other\.example/)
    assert.ok(existsSync(`${known}.old`))
    assert.match(readFileSync(`${known}.old`, 'utf8'), /\[127\.0\.0\.1\]:2222/)

    const again = await recoverHostKey(targetFor(2222, known))
    assert.equal(again.recovered, false)

    const noPassword = await recoverHostKey(targetFor(2222, known, { password: '' }))
    assert.equal(noPassword.recovered, false)
    assert.match(readFileSync(known, 'utf8'), /other\.example/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a configured password replaces a changed host key and retries the command', {
  skip: process.env.DSH_TEST_SSH !== '1' || !ssh2,
  timeout: 40000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hostkey-retry-'))
  let server
  try {
    const started = await startServer(dir)
    server = started.server
    const known = staleKnownHosts(dir, started.port, started.oldKey)
    const target = targetFor(started.port, known)
    const result = await runSshCollect(target, 'echo DSH_REMOTE_CODEX_OK', { timeoutMs: 30000 })
    assert.equal(result.exitCode, 0, result.output)
    assert.match(result.stdout, /DSH_REMOTE_CODEX_OK/)
    assert.ok(result.hostKeyRebuilt)
    assert.match(result.stderr, /SSH host key .* changed/)
    const text = readFileSync(known, 'utf8')
    assert.match(text, new RegExp(`\\[127\\.0\\.0\\.1\\]:${started.port}`))
    assert.ok(text.includes(publicParts(started.hostKey)))
    assert.ok(!text.includes(publicParts(started.oldKey)))
    assert.ok(existsSync(`${known}.old`))
    assert.ok(readFileSync(`${known}.old`, 'utf8').includes(publicParts(started.oldKey)))
  } finally {
    server?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('without a configured password a changed host key stays rejected', {
  skip: process.env.DSH_TEST_SSH !== '1' || !ssh2,
  timeout: 40000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hostkey-reject-'))
  let server
  try {
    const started = await startServer(dir)
    server = started.server
    const known = staleKnownHosts(dir, started.port, started.oldKey)
    const before = readFileSync(known, 'utf8')
    const result = await runSshCollect(
      targetFor(started.port, known, { password: '' }),
      'echo DSH_REMOTE_CODEX_OK',
      { timeoutMs: 30000 },
    )
    assert.notEqual(result.exitCode, 0)
    assert.equal(result.hostKeyRebuilt, undefined)
    assert.match(result.stderr, /REMOTE HOST IDENTIFICATION HAS CHANGED/)
    assert.equal(readFileSync(known, 'utf8'), before)
    assert.equal((await ensureHostKey(targetFor(started.port, known, { password: '' }))), undefined)
    assert.equal(readFileSync(known, 'utf8'), before)
  } finally {
    server?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('streaming commands recover from a changed host key once', {
  skip: process.env.DSH_TEST_SSH !== '1' || !ssh2,
  timeout: 40000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hostkey-lines-'))
  let server
  try {
    const started = await startServer(dir)
    server = started.server
    const known = staleKnownHosts(dir, started.port, started.oldKey)
    const target = targetFor(started.port, known)
    const state = { exitCode: null, stderr: '', aborted: false, timedOut: false }
    const lines = []
    for await (const line of runSshLines(target, 'echo DSH_REMOTE_CODEX_OK', { timeoutMs: 30000, state })) {
      lines.push(line)
    }
    assert.deepEqual(lines, ['DSH_REMOTE_CODEX_OK'])
    assert.equal(state.exitCode, 0)
    assert.ok(state.hostKeyRebuilt)
    assert.match(state.stderr, /SSH host key .* changed/)
  } finally {
    server?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureHostKey pre-flight replaces a stale entry before a long-lived child spawns', {
  skip: process.env.DSH_TEST_SSH !== '1' || !ssh2,
  timeout: 40000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hostkey-ensure-'))
  let server
  try {
    const started = await startServer(dir)
    server = started.server
    const known = staleKnownHosts(dir, started.port, started.oldKey)
    const recovery = await ensureHostKey(targetFor(started.port, known))
    assert.ok(recovery?.recovered)
    const text = readFileSync(known, 'utf8')
    assert.doesNotMatch(text, new RegExp(`\\[127\\.0\\.0\\.1\\]:${started.port}`))
    assert.ok(readFileSync(`${known}.old`, 'utf8').includes(publicParts(started.oldKey)))
  } finally {
    server?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
