// @local/dsh-remote-codex/agent-shell tests
// Pure Node tests: no real SSH connection, no DSH package, no third-party
// dependency. The local ssh client and askpass setup are faked through the
// documented spawn/createAuth injection seams.

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  buildRemoteShellCommand,
  createRemoteShellExecution,
  createDeniedShellExecution,
} from '../../src/remote/agent-shell.js'

const ENCODING_PREAMBLE = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
const EXIT_TRAILER = 'if (-not $?) { if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }; exit 0'
const SILENT_LOGGER = { warn() {}, info() {}, debug() {}, error() {}, log() {} }

const WINDOWS_TARGET = {
  host: 'example.com',
  port: 22,
  username: 'dev',
  isWindows: true,
  remotePath: 'C:\\work',
  password: 'super-secret-password',
}
const DEFAULT_SPEC = {
  command: 'Write-Output hi',
  workdir: 'C:\\work',
  timeoutMs: 1000,
  onExpiry: 'none',
  stdoutMaxBytes: 1024,
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function decodeEncodedCommands(remoteScript) {
  return [...String(remoteScript).matchAll(/-EncodedCommand\s+([A-Za-z0-9+/=]+)/g)]
    .map((match) => Buffer.from(match[1], 'base64').toString('utf16le'))
}

async function waitUntil(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function createFakeChild({ autoCloseOnKill = true } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  const stdin = Object.assign(new EventEmitter(), {
    written: [],
    ended: false,
    write(chunk) {
      stdin.written.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
      return true
    },
    end(chunk) {
      if (chunk !== undefined) stdin.written.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
      stdin.ended = true
    },
  })
  child.stdin = stdin
  child.kills = 0
  child.closed = false
  child.kill = () => {
    child.kills += 1
    if (autoCloseOnKill && !child.closed) {
      queueMicrotask(() => {
        if (child.closed) return
        child.closed = true
        child.emit('close', null, 'SIGTERM')
      })
    }
    return true
  }
  child.output = (text) => child.stdout.emit('data', Buffer.from(text, 'utf8'))
  child.errorOutput = (text) => child.stderr.emit('data', Buffer.from(text, 'utf8'))
  child.close = (code = 0, signal = null) => {
    if (child.closed) return
    child.closed = true
    child.emit('close', code, signal)
  }
  child.fail = (error) => child.emit('error', error)
  return child
}

function createFakeAuth(overrides = {}) {
  const state = {
    calls: 0,
    cleanupCalls: 0,
    env: overrides.env === undefined
      ? { SSH_ASKPASS: 'C:\\Temp\\dsh-askpass.cmd', SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'none' }
      : overrides.env,
  }
  const createAuth = async () => {
    state.calls += 1
    if (overrides.error) throw overrides.error
    return {
      env: state.env,
      cleanup: async () => {
        state.cleanupCalls += 1
        if (overrides.cleanupError) throw overrides.cleanupError
      },
    }
  }
  return { createAuth, state }
}

async function startHarness(specOverrides = {}, options = {}) {
  const child = options.child ?? createFakeChild()
  const auth = options.auth ?? createFakeAuth(options.authOverrides)
  const target = options.target ?? WINDOWS_TARGET
  const calls = []
  let spawnError = options.spawnError
  const spawn = options.spawn ?? ((spawnTarget, remoteScript, env) => {
    calls.push({ target: spawnTarget, remoteScript, env })
    if (spawnError) throw spawnError
    if (options.spawnResult !== undefined) return options.spawnResult
    return child
  })
  const spec = { ...DEFAULT_SPEC, ...specOverrides }
  const handle = createRemoteShellExecution({
    target,
    spec,
    spawn,
    createAuth: options.createAuth ?? auth.createAuth,
    logger: options.logger ?? SILENT_LOGGER,
  })
  return { handle, child, auth, calls, spec, target }
}

async function waitForSpawn(calls) {
  await waitUntil(() => calls.length > 0, 'spawn')
  return calls[0]
}

test('buildRemoteShellCommand builds a cmd-safe Windows pwsh launcher with Windows PowerShell fallback', () => {
  const command = 'Write-Output "quoted"; $x = \'it\'\'s\'; Get-ChildItem | Select-Object -First 1\nWrite-Output done'
  const workdir = "C:\\Users\\O'Brien\\My Project"
  const remote = buildRemoteShellCommand(WINDOWS_TARGET, { command, workdir })

  assert.ok(remote.startsWith('where pwsh >nul 2>nul & if errorlevel 1 (powershell '), remote)
  assert.ok(remote.includes(') else (pwsh '), remote)
  assert.ok(remote.includes('-NoLogo -NoProfile -NonInteractive -EncodedCommand '), remote)
  assert.equal(remote.includes('\n'), false)
  assert.equal(remote.includes('"'), false)
  // Only the fixed cmd tokens and base64 tokens travel on the command line.
  assert.equal(remote.includes(command), false)
  assert.equal(remote.includes('super-secret-password'), false)

  const decoded = decodeEncodedCommands(remote)
  assert.equal(decoded.length, 2, 'one EncodedCommand per PowerShell branch')
  assert.equal(decoded[0], decoded[1])

  const script = decoded[0]
  assert.ok(script.startsWith(ENCODING_PREAMBLE), script.slice(0, 80))
  assert.equal(script.endsWith(EXIT_TRAILER), true)
  assert.ok(script.includes("$ProgressPreference = 'SilentlyContinue'; "), script)
  assert.ok(script.includes("Set-Location -LiteralPath 'C:\\Users\\O''Brien\\My Project' -ErrorAction Stop; "), script)
  assert.ok(script.includes(command), script)
  assert.ok(script.indexOf('Set-Location') < script.indexOf(command), 'workdir is set before the command')
  assert.ok(script.indexOf(command) < script.indexOf(EXIT_TRAILER), 'exit trailer follows the command')
})

test('buildRemoteShellCommand builds a POSIX pwsh launcher that exits 127 when pwsh is missing', () => {
  const target = { host: 'linux.example', username: 'dev', isWindows: false }
  const command = 'Write-Output "hi"\nGet-Location'
  const workdir = "/srv/it's $here"
  const remote = buildRemoteShellCommand(target, { command, workdir })

  assert.ok(remote.startsWith('if command -v pwsh >/dev/null 2>&1; then exec pwsh -NoLogo -NoProfile -NonInteractive -EncodedCommand '), remote)
  assert.ok(remote.includes('; else printf '), remote)
  assert.ok(remote.includes('>&2'), remote)
  assert.ok(remote.includes('exit 127'), remote)
  assert.ok(remote.endsWith('; fi'), remote)
  assert.equal(remote.includes('where pwsh'), false)
  assert.equal(remote.includes('powershell '), false)

  const decoded = decodeEncodedCommands(remote)
  assert.equal(decoded.length, 1)
  const script = decoded[0]
  assert.ok(script.startsWith(ENCODING_PREAMBLE))
  assert.equal(script.endsWith(EXIT_TRAILER), true)
  assert.ok(script.includes("Set-Location -LiteralPath '/srv/it''s $here' -ErrorAction Stop; "), script)
  assert.ok(script.includes(command), script)
})

test('buildRemoteShellCommand treats an unspecified remote platform as POSIX and allows a missing workdir', () => {
  const remote = buildRemoteShellCommand({ host: 'linux.example', username: 'dev' }, { command: 'Get-Location' })
  assert.ok(remote.startsWith('if command -v pwsh >/dev/null 2>&1; then exec pwsh '), remote)
  const [script] = decodeEncodedCommands(remote)
  assert.equal(script.includes('Set-Location'), false)
  assert.ok(script.includes('Get-Location'), script)
  assert.equal(script.endsWith(EXIT_TRAILER), true)
})

test('remote shell handle buffers output, exposes consuming readOutput and non-consuming observed offsets, and projects result()', async () => {
  const specOverrides = {
    command: 'Write-Output "hi"',
    workdir: 'C:\\work',
    stdoutMaxBytes: 1024,
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: 'C:\\work' },
  }
  const { handle, child, auth, calls, spec, target } = await startHarness(specOverrides)

  assert.equal(handle.status, 'running')
  assert.equal(handle.exitCode, null)
  assert.equal(handle.signal, null)
  assert.deepEqual(handle.sandbox, { mode: 'workspace-write', denied: false })

  const spawned = await waitForSpawn(calls)
  assert.equal(spawned.target, target)
  assert.equal(spawned.env, auth.state.env, 'askpass env is handed to the ssh client')
  assert.equal(spawned.remoteScript, buildRemoteShellCommand(target, { command: spec.command, workdir: spec.workdir }))
  assert.equal(spawned.remoteScript.includes('super-secret-password'), false)

  child.output('hello')
  child.output(' world')
  child.errorOutput('warn\n')

  assert.deepEqual(handle.readOutput(), {
    delta: 'hello world\n[stderr]\nwarn\n',
    lossy: false,
  })
  // Consuming reads never redeliver.
  assert.deepEqual(handle.readOutput(), { delta: '', lossy: false })

  // observed reads are non-consuming byte-offset reads.
  const first = handle.observed.stdout.readFrom(0)
  assert.deepEqual(first, { text: 'hello world', nextOffset: 11, lossy: false })
  const middle = handle.observed.stdout.readFrom(6)
  assert.deepEqual(middle, { text: 'world', nextOffset: 11, lossy: false })
  assert.equal(handle.observed.stdout.readFrom(0).text, 'hello world', 'repeat read still sees the whole stream')
  assert.deepEqual(handle.observed.stderr.readFrom(0), { text: 'warn\n', nextOffset: 5, lossy: false })

  child.close(2, null)
  await handle.done
  assert.equal(handle.status, 'completed')
  assert.equal(handle.exitCode, 2)
  assert.equal(handle.signal, null)
  assert.equal(auth.state.cleanupCalls, 1, 'askpass helper is cleaned up')

  const result = await handle.result()
  assert.deepEqual(result, {
    exitCode: 2,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: 'hello world', truncated: false },
    stderr: { text: 'warn\n', truncated: false },
    sandbox: { mode: 'workspace-write', denied: false },
  })
  // The result stays exactly a ShellRunResult; status is a non-enumerable hedge.
  assert.equal(Object.keys(result).includes('status'), false)
  assert.equal(result.status, 'completed')
  // Buffered output remains readable after exit.
  assert.deepEqual(handle.readOutput(), { delta: '', lossy: false })
  assert.equal(handle.observed.stdout.readFrom(0).text, 'hello world')
  assert.equal(await handle.result(), result, 'result() is memoized on first demand')
})

test('readOutput flags lossy reads when output exceeds the cap and result() keeps the truncated tail', async () => {
  const { handle, child, calls } = await startHarness({ stdoutMaxBytes: 8 })
  await waitForSpawn(calls)

  child.output('12345')
  assert.deepEqual(handle.readOutput(), { delta: '12345', lossy: false })

  // 15 bytes total, cap 8: the retained window starts at byte 7 and bytes 5..7
  // were dropped before this read could consume them.
  child.output('ABCDEFGHIJ')
  assert.deepEqual(handle.readOutput(), { delta: 'CDEFGHIJ', lossy: true })
  assert.deepEqual(handle.readOutput(), { delta: '', lossy: false })

  const atZero = handle.observed.stdout.readFrom(0)
  assert.deepEqual(atZero, { text: 'CDEFGHIJ', nextOffset: 15, lossy: true })
  assert.deepEqual(handle.observed.stdout.readFrom(7), { text: 'CDEFGHIJ', nextOffset: 15, lossy: false })
  assert.deepEqual(handle.observed.stdout.readFrom(8), { text: 'DEFGHIJ', nextOffset: 15, lossy: false })
  assert.deepEqual(handle.observed.stdout.readFrom(15), { text: '', nextOffset: 15, lossy: false })
  assert.deepEqual(handle.observed.stdout.readFrom(999), { text: '', nextOffset: 15, lossy: false })

  child.close(0)
  await handle.done
  const result = await handle.result()
  assert.deepEqual(result.stdout, { text: 'CDEFGHIJ', truncated: true })
  assert.deepEqual(result.stderr, { text: '', truncated: false })
  const observed = handle.observed.stdout.readFrom(0)
  assert.equal(observed.lossy, true)
})

test('single stdout chunk over the cap keeps its tail and truncates on first read', async () => {
  const { handle, child, calls } = await startHarness({ stdoutMaxBytes: 6 })
  await waitForSpawn(calls)

  child.output('ab')
  child.errorOutput('err')
  child.output('cdefghij')
  // stdout: 10 bytes, retained 'efghij', unconsumed head dropped.
  const read = handle.readOutput()
  assert.equal(read.delta, 'efghij\n[stderr]\nerr')
  assert.equal(read.lossy, true)
  child.close(0)
  await handle.done
  const result = await handle.result()
  assert.deepEqual(result.stdout, { text: 'efghij', truncated: true })
})

test('readOutput marks stderr even when stdout produced nothing', async () => {
  const { handle, child, calls } = await startHarness()
  await waitForSpawn(calls)
  child.errorOutput('only-stderr')
  assert.deepEqual(handle.readOutput(), { delta: '[stderr]\nonly-stderr', lossy: false })
  child.close(0)
  await handle.done
  const result = await handle.result()
  assert.deepEqual(result.stdout, { text: '', truncated: false })
  assert.deepEqual(result.stderr, { text: 'only-stderr', truncated: false })
})

test('onExpiry kill enforces timeoutMs, terminates the ssh child, and marks timedOut', async () => {
  const { handle, child, calls } = await startHarness({ timeoutMs: 25, onExpiry: 'kill' })
  await waitForSpawn(calls)
  assert.equal(handle.status, 'running')

  await handle.done
  assert.equal(child.kills, 1, 'local ssh child is terminated on timeout')
  assert.equal(handle.status, 'killed')
  assert.equal(handle.kill(), false, 'kill is a no-op after settlement')

  const result = await handle.result()
  assert.equal(result.timedOut, true)
  assert.equal(result.aborted, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.signal, 'SIGTERM')
  assert.equal(result.status, 'killed')
})

test('onExpiry none leaves the local timeout unarmed so the caller owns termination', async () => {
  const { handle, child, calls } = await startHarness({ timeoutMs: 10, onExpiry: 'none' })
  await waitForSpawn(calls)
  await delay(60)
  assert.equal(child.kills, 0)
  assert.equal(handle.status, 'running')

  child.close(0)
  await handle.done
  const result = await handle.result()
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
  assert.equal(result.timeoutMs, 10)
})

test('abort signal terminates the child and is classified as the first cause', async () => {
  const controller = new AbortController()
  const { handle, child, calls } = await startHarness({
    signal: controller.signal,
    timeoutMs: 25,
    onExpiry: 'kill',
  })
  await waitForSpawn(calls)
  controller.abort()
  await handle.done

  assert.equal(child.kills, 1)
  assert.equal(handle.status, 'killed')
  const result = await handle.result()
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.signal, 'SIGTERM')

  // The deadline timer was cleared, so waiting does not flip the classification.
  await delay(40)
  const again = await handle.result()
  assert.equal(again.aborted, true)
  assert.equal(again.timedOut, false)
})

test('an already-aborted signal settles without creating askpass auth or spawning ssh', async () => {
  const controller = new AbortController()
  controller.abort()
  const auth = createFakeAuth()
  const child = createFakeChild()
  const { handle, calls } = await startHarness(
    { signal: controller.signal, timeoutMs: 1000, onExpiry: 'kill' },
    { auth, child },
  )

  await handle.done
  assert.equal(handle.status, 'killed')
  assert.equal(calls.length, 0)
  assert.equal(auth.state.calls, 0)
  assert.equal(auth.state.cleanupCalls, 0)
  assert.equal(child.kills, 0)
  const result = await handle.result()
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.signal, null)
})

test('abort listener is removed once the command closes naturally', async () => {
  const controller = new AbortController()
  const { handle, child, calls } = await startHarness({
    signal: controller.signal,
    timeoutMs: 1000,
    onExpiry: 'none',
  })
  await waitForSpawn(calls)
  child.close(0)
  await handle.done
  controller.abort()
  await delay(10)

  assert.equal(child.kills, 0)
  assert.equal(handle.status, 'completed')
  const result = await handle.result()
  assert.equal(result.aborted, false)
  assert.equal(result.timedOut, false)
})

test('kill() terminates the child once, marks killed, and returns false afterwards', async () => {
  const { handle, child, calls } = await startHarness()
  await waitForSpawn(calls)

  assert.equal(handle.kill(), true)
  assert.equal(handle.status, 'killed')
  assert.equal(child.kills, 1)
  assert.equal(handle.kill(), false)
  await handle.done

  assert.equal(handle.exitCode, null)
  assert.equal(handle.signal, 'SIGTERM')
  const result = await handle.result()
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.signal, 'SIGTERM')
  assert.equal(result.status, 'killed')

  // Killing an already completed command is a no-op.
  const second = await startHarness()
  await waitForSpawn(second.calls)
  second.child.close(0)
  await second.handle.done
  assert.equal(second.handle.kill(), false)
  assert.equal(second.child.kills, 0)
  assert.equal(second.handle.status, 'completed')
})

test('a child that closes without our cutoff reports status completed or killed by signal', async () => {
  const normal = await startHarness()
  await waitForSpawn(normal.calls)
  normal.child.close(0)
  await normal.handle.done
  assert.equal(normal.handle.status, 'completed')
  assert.equal(normal.handle.exitCode, 0)
  assert.equal(normal.handle.signal, null)

  const signaled = await startHarness()
  await waitForSpawn(signaled.calls)
  signaled.child.close(null, 'SIGKILL')
  await signaled.handle.done
  assert.equal(signaled.handle.status, 'killed')
  assert.equal(signaled.handle.exitCode, null)
  assert.equal(signaled.handle.signal, 'SIGKILL')
  const result = await signaled.handle.result()
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.signal, 'SIGKILL')
})

test('spec.stdin is written and ended; absent stdin is closed immediately', async () => {
  const withInput = await startHarness({ stdin: 'payload\nline 2\n' })
  await waitForSpawn(withInput.calls)
  assert.deepEqual(withInput.child.stdin.written, ['payload\nline 2\n'])
  assert.equal(withInput.child.stdin.ended, true)
  withInput.child.close(0)
  await withInput.handle.done

  const withoutInput = await startHarness()
  await waitForSpawn(withoutInput.calls)
  assert.deepEqual(withoutInput.child.stdin.written, [])
  assert.equal(withoutInput.child.stdin.ended, true)
  withoutInput.child.close(0)
  await withoutInput.handle.done
})

test('stdin write errors are swallowed and the handle still settles', async () => {
  const child = createFakeChild()
  child.stdin.write = () => { throw new Error('EPIPE') }
  const { handle, calls } = await startHarness({ stdin: 'x' }, { child, logger: SILENT_LOGGER })
  await waitForSpawn(calls)
  assert.equal(child.stdin.ended, true)
  child.close(0)
  await handle.done
  assert.equal(handle.status, 'completed')
  assert.equal((await handle.result()).exitCode, 0)
})

test('an ssh spawn failure resolves done, rejects result(), and surfaces the error on stderr', async () => {
  const auth = createFakeAuth()
  const error = new Error('ssh binary missing')
  const { handle, calls } = await startHarness({}, { spawnError: error, auth })

  await handle.done
  assert.equal(calls.length, 1)
  assert.equal(handle.status, 'killed')
  assert.equal(handle.exitCode, null)
  assert.equal(auth.state.cleanupCalls, 1, 'auth is still cleaned up after spawn failure')
  await assert.rejects(() => handle.result(), /Cannot start SSH client: ssh binary missing/)
  assert.match(handle.readOutput().delta, /\[stderr\]\nspawn failed: Cannot start SSH client: ssh binary missing/)
})

test('a child error event resolves done and rejects result()', async () => {
  const auth = createFakeAuth()
  const { handle, child, calls } = await startHarness({}, { auth })
  await waitForSpawn(calls)
  child.fail(new Error('spawn ssh ENOENT'))

  await handle.done
  assert.equal(handle.status, 'killed')
  assert.equal(auth.state.cleanupCalls, 1)
  await assert.rejects(() => handle.result(), /Cannot start SSH client: spawn ssh ENOENT/)
  const result = handle.result()
  await assert.rejects(result)
})

test('askpass setup failure rejects result() without spawning ssh', async () => {
  const calls = []
  let spawnCalls = 0
  const handle = createRemoteShellExecution({
    target: WINDOWS_TARGET,
    spec: { ...DEFAULT_SPEC },
    spawn: () => {
      spawnCalls += 1
      calls.push(1)
      return createFakeChild()
    },
    createAuth: async () => { throw new Error('askpass setup failed') },
    logger: SILENT_LOGGER,
  })

  await handle.done
  assert.equal(spawnCalls, 0)
  assert.equal(handle.status, 'killed')
  await assert.rejects(() => handle.result(), /Cannot prepare SSH authentication: askpass setup failed/)
  assert.match(handle.readOutput().delta, /ssh auth failed: Cannot prepare SSH authentication: askpass setup failed/)
})

test('a spawn that returns no child-like object is reported as startup failure', async () => {
  const { handle, calls } = await startHarness({}, { spawnResult: null })
  await handle.done
  assert.equal(calls.length, 1)
  await assert.rejects(() => handle.result(), /Cannot start SSH client: SSH spawn did not return a child process/)
})

test('a broken askpass cleanup is logged but does not break done or result()', async () => {
  const auth = createFakeAuth({ cleanupError: new Error('rm failed') })
  const warnings = []
  const logger = { warn: (...args) => { warnings.push(args.map(String).join(' ')) } }
  const { handle, child, calls } = await startHarness({}, { auth, logger })
  await waitForSpawn(calls)
  child.close(0)
  await handle.done

  assert.equal(auth.state.cleanupCalls, 1)
  assert.ok(warnings.some((line) => line.includes('SSH auth cleanup failed')), warnings.join('\n'))
  const result = await handle.result()
  assert.equal(result.exitCode, 0)
})

test('kill before askpass setup finishes settles immediately and releases auth when it arrives', async () => {
  let resolveAuth
  const authPromise = new Promise((resolve) => { resolveAuth = resolve })
  let spawnCalls = 0
  let cleanupCalls = 0
  const handle = createRemoteShellExecution({
    target: WINDOWS_TARGET,
    spec: { ...DEFAULT_SPEC },
    spawn: () => {
      spawnCalls += 1
      return createFakeChild()
    },
    createAuth: () => authPromise,
    logger: SILENT_LOGGER,
  })

  assert.equal(handle.kill(), true)
  assert.equal(handle.status, 'killed')
  await handle.done
  assert.equal(handle.kill(), false)
  const result = await handle.result()
  assert.equal(result.exitCode, null)
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)

  resolveAuth({
    env: { SSH_ASKPASS: 'C:\\Temp\\askpass.cmd' },
    cleanup: async () => { cleanupCalls += 1 },
  })
  await waitUntil(() => cleanupCalls === 1, 'late auth cleanup')
  assert.equal(spawnCalls, 0, 'no ssh child is spawned after an early kill')
})

test('a remote execution without sandboxPolicy omits sandbox from the handle and result', async () => {
  const { handle, child, calls } = await startHarness()
  await waitForSpawn(calls)
  assert.equal('sandbox' in handle, false)
  child.close(0)
  await handle.done
  const result = await handle.result()
  assert.equal('sandbox' in result, false)
  assert.deepEqual(result, {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
  })
})

test('createDeniedShellExecution returns a settled fail-closed handle with sandbox denial facts', async () => {
  const message = 'Remote project commands are not confined on the server under workspace-write mode. Switch this session to Full access to run commands on the remote project.'
  const spec = {
    command: 'Get-ChildItem',
    workdir: 'C:\\work',
    timeoutMs: 2500,
    onExpiry: 'kill',
    stdoutMaxBytes: 1000,
    sandboxPolicy: { mode: 'workspace-write', workspaceRoot: 'C:\\work' },
  }
  const handle = createDeniedShellExecution(spec, message)

  assert.equal(handle.status, 'completed')
  assert.equal(handle.exitCode, 126)
  assert.equal(handle.signal, null)
  assert.equal(handle.kill(), false)
  assert.deepEqual(handle.sandbox, { mode: 'workspace-write', denied: true, enforcement: 'partial' })

  await handle.done
  const result = await handle.result()
  assert.deepEqual(result, {
    exitCode: 126,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 2500,
    stdout: { text: '', truncated: false },
    stderr: { text: message, truncated: false },
    sandbox: { mode: 'workspace-write', denied: true, enforcement: 'partial' },
  })
  assert.equal(Object.keys(result).includes('status'), false)
  assert.equal(result.status, 'completed')

  // The facts tool-pwsh consumes to render the sandbox denial marker.
  assert.equal(result.sandbox.denied, true)
  assert.equal(result.sandbox.enforcement, 'partial')
  assert.notEqual(result.exitCode, 0)

  // Background jobs read the message through readOutput and the denial through handle.sandbox.
  assert.deepEqual(handle.readOutput(), { delta: `[stderr]\n${message}`, lossy: false })
  assert.deepEqual(handle.readOutput(), { delta: '', lossy: false })
  assert.equal(handle.observed.stderr.readFrom(0).text, message)
  assert.equal(handle.observed.stderr.readFrom(0).text, message, 'observed reads are non-consuming')
  assert.equal(handle.observed.stderr.readFrom(Buffer.byteLength(message, 'utf8')).text, '')
  assert.equal(handle.observed.stdout.readFrom(0).text, '')
})

test('createDeniedShellExecution falls back to danger-full-access without a policy and memoizes result()', async () => {
  const handle = createDeniedShellExecution({ command: 'Get-Location', workdir: '/srv/work', timeoutMs: 500 }, 'denied for test')
  const first = await handle.result()
  const second = await handle.result()
  assert.equal(first.sandbox.mode, 'danger-full-access')
  assert.equal(first.sandbox.denied, true)
  assert.equal(first.sandbox.enforcement, 'partial')
  assert.equal(first.timeoutMs, 500)
  assert.equal(first.stderr.text, 'denied for test')
  assert.equal(first, second)
  assert.equal(second.exitCode, 126)
})
