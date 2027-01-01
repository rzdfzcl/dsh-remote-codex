// @local/dsh-remote-codex/agent-shell
// Remote PowerShell execution over the local OpenSSH client. The plugin bridge
// patches ctx.shell and hands every command whose workdir lives on a remote
// project to this module. Nothing here imports a DSH package or a third-party
// npm package: the ShellExecution contract is implemented with plain Node
// primitives so the adapter also runs in ordinary Node 24 tests.

import { spawn as nodeSpawn } from 'node:child_process'
import { createSshAuth, sshArguments } from './remote-ssh.js'

/**
 * Default per-stream in-memory output cap in bytes. Mirrors the
 * `maxOutputBytes` default of @deepseek-ai/dsh-pwsh-local; a spec's
 * `stdoutMaxBytes` overrides it for both streams.
 */
const DEFAULT_MAX_OUTPUT_BYTES = 64_000

/** Largest delay Node timers represent without overflowing. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * UTF-8 output pinning prepended to every remote PowerShell script. The bytes
 * that come back over SSH are decoded as UTF-8, while Windows PowerShell 5.1
 * (the fallback when PowerShell 7 is absent) writes the console/OEM code page
 * by default and would garble non-ASCII output. The statement text matches
 * `ENCODING_PREAMBLE` from @deepseek-ai/dsh-pwsh-local (MIT) so human output
 * and line numbers behave the same locally and remotely.
 */
const ENCODING_PREAMBLE = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); "

/**
 * Exit-status trailer appended after the user command. `-EncodedCommand` (like
 * `-Command`) reports 1 for a failed native executable instead of its exit
 * code, which would hide the real status from tool-pwsh's `[exit code: N]`
 * marker. Reading `$?` first keeps the `-Command` classification for cmdlets
 * (a trailing successful cmdlet still exits 0), while a failing native command
 * propagates `$LASTEXITCODE`.
 */
const EXIT_TRAILER = 'if (-not $?) { if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }; exit 0'

/**
 * Quote one PowerShell single-quoted literal. Backslashes are literal inside
 * single quotes, so Windows paths need no escaping; only an embedded quote is
 * doubled.
 * @param {unknown} value - literal text to quote.
 * @returns {string} the single-quoted PowerShell literal.
 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * Build the PowerShell script executed by `-EncodedCommand`: UTF-8 pinning,
 * quiet progress, the requested working directory, the user's command, and the
 * exit-status trailer. The script never contains an environment copy of the
 * local process or `spec.env`/`spec.dshEnv`; the remote PowerShell uses its own
 * environment.
 * @param {unknown} command - user PowerShell command.
 * @param {unknown} workdir - remote-native absolute working directory.
 * @returns {string} PowerShell script text.
 */
function buildPowerShellScript(command, workdir) {
  const parts = [`${ENCODING_PREAMBLE}$ProgressPreference = 'SilentlyContinue'; `]
  if (typeof workdir === 'string' && workdir.length > 0) {
    parts.push(`Set-Location -LiteralPath ${psQuote(workdir)} -ErrorAction Stop; `)
  }
  parts.push(String(command ?? ''))
  return `${parts.join('')}\n${EXIT_TRAILER}`
}

/**
 * Build the remote command line handed to the local OpenSSH client.
 *
 * Windows remotes run cmd.exe as the OpenSSH default shell, so the script is
 * carried as a base64 `-EncodedCommand` payload (only [A-Za-z0-9+/=] tokens on
 * the wire) and the launcher probes for PowerShell 7 before falling back to
 * Windows PowerShell. POSIX remotes run a small sh prologue that `exec`s pwsh
 * when present and otherwise writes an explicit stderr message and exits 127.
 *
 * @param {object} target - remote target; `target.isWindows` selects the launcher.
 * @param {{command?: unknown, workdir?: unknown}} spec - command and remote workdir.
 * @returns {string} the remote command string passed after the ssh destination.
 */
export function buildRemoteShellCommand(target, spec = {}) {
  const { command, workdir } = spec
  const script = buildPowerShellScript(command, workdir)
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  if (target?.isWindows) {
    const invocation = `-NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`
    // `where` runs once, then exactly one PowerShell process starts. `&&`/`||`
    // would re-run the user command as the fallback after a nonzero command
    // exit; the if/else keeps a failing command from running twice.
    return `where pwsh >nul 2>nul & if errorlevel 1 (powershell ${invocation}) else (pwsh ${invocation})`
  }
  return `if command -v pwsh >/dev/null 2>&1; then exec pwsh -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}; else printf '%s\\n' 'PowerShell 7 (pwsh) was not found on the remote host; install PowerShell 7 or add pwsh to PATH' >&2; exit 127; fi`
}

/**
 * Convert one stream chunk into bytes. Real child processes emit Buffers; a
 * fake or an encoded stream may hand over strings.
 * @param {unknown} chunk - stream chunk.
 * @returns {Buffer} UTF-8 bytes.
 */
function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (chunk === undefined || chunk === null) return Buffer.alloc(0)
  return Buffer.from(String(chunk), 'utf8')
}

/**
 * Tail-keeping collector with whole-stream byte offsets. The in-memory window
 * holds at most `maxBytes`; overflow drops bytes from the head and remembers
 * the total ever pushed so callers can read by absolute offset and detect lost
 * unread ranges.
 */
class TailCollector {
  /** @param {unknown} maxBytes - in-memory cap in bytes. */
  constructor(maxBytes) {
    const cap = Number(maxBytes)
    this.maxBytes = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_OUTPUT_BYTES
    this.chunks = []
    this.bytes = 0
    this.total = 0
  }

  /** @param {unknown} chunk - raw stream bytes. */
  push(chunk) {
    const buffer = toBuffer(chunk)
    if (buffer.length === 0) return
    this.total += buffer.length
    this.chunks.push(buffer)
    this.bytes += buffer.length
    while (this.bytes > this.maxBytes) {
      const head = this.chunks[0]
      const excess = this.bytes - this.maxBytes
      if (head.length <= excess) {
        this.chunks.shift()
        this.bytes -= head.length
      } else {
        this.chunks[0] = head.subarray(excess)
        this.bytes -= excess
      }
    }
  }

  /**
   * Non-consuming read from a whole-stream byte offset.
   * @param {unknown} fromByte - byte offset to resume from.
   * @returns {{text: string, nextOffset: number, lossy: boolean}} the delta and next offset.
   */
  readFrom(fromByte) {
    const numeric = Number(fromByte)
    const requested = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0
    const offset = Math.min(requested, this.total)
    const windowStart = this.total - this.bytes
    const lossy = offset < windowStart
    let text = ''
    if (this.bytes > 0) {
      const buffer = Buffer.concat(this.chunks)
      text = (lossy ? buffer : buffer.subarray(offset - windowStart)).toString('utf8')
    }
    return { text, nextOffset: this.total, lossy }
  }

  /**
   * Final projection of this stream: retained tail text plus whether any head
   * bytes were dropped.
   * @returns {{text: string, truncated: boolean}} collected output.
   */
  finalize() {
    const text = this.bytes > 0 ? Buffer.concat(this.chunks).toString('utf8') : ''
    return { text, truncated: this.total > this.bytes }
  }
}

/**
 * Build the consuming `readOutput()` and non-consuming `observed` readers over
 * one stdout/stderr collector pair. Formats match the DSH bash/pwsh local
 * executors: stdout first, then a `[stderr]` section when stderr has bytes.
 * @param {TailCollector} stdout - stdout collector.
 * @param {TailCollector} stderr - stderr collector.
 * @returns {{readOutput: () => {delta: string, lossy: boolean}, observed: {stdout: {readFrom: (fromByte: unknown) => object}, stderr: {readFrom: (fromByte: unknown) => object}}}}
 */
function createOutputAccess(stdout, stderr) {
  let stdoutOffset = 0
  let stderrOffset = 0
  return {
    readOutput() {
      const out = stdout.readFrom(stdoutOffset)
      const err = stderr.readFrom(stderrOffset)
      stdoutOffset = out.nextOffset
      stderrOffset = err.nextOffset
      const separator = out.text.length > 0 && !out.text.endsWith('\n') ? '\n' : ''
      return {
        delta: out.text + (err.text.length > 0 ? `${separator}[stderr]\n${err.text}` : ''),
        lossy: out.lossy || err.lossy,
      }
    },
    observed: {
      stdout: { readFrom: (fromByte) => stdout.readFrom(fromByte) },
      stderr: { readFrom: (fromByte) => stderr.readFrom(fromByte) },
    },
  }
}

/** Normalize a timeout in milliseconds; anything non-positive becomes 0. */
function normalizeTimeout(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0
}

/** Normalize a per-stream byte cap. */
function normalizeMaxBytes(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : DEFAULT_MAX_OUTPUT_BYTES
}

/**
 * Safe logger adapter: accepts a logger object (`warn`/`info`/`debug`/`error`),
 * a bare function, or nothing. Logging must never break a shell run.
 * @param {unknown} logger - injected logger.
 * @returns {(level: string, ...args: unknown[]) => void} safe log sink.
 */
function createLogger(logger) {
  if (!logger) return () => {}
  return (level, ...args) => {
    try {
      if (typeof logger === 'function') {
        logger(...args)
        return
      }
      if (typeof logger[level] === 'function') {
        logger[level](...args)
        return
      }
      if (typeof logger.log === 'function') logger.log(...args)
    } catch {
      // A broken logger must not break command settlement.
    }
  }
}

/**
 * Default SSH child spawn: the local OpenSSH client with the remote script as
 * its last argument. The askpass environment (when configured) travels through
 * `env`; the secret itself never appears on the command line.
 * @param {object} target - remote SSH target.
 * @param {string} remoteScript - remote command line.
 * @param {NodeJS.ProcessEnv | undefined} env - child environment.
 * @returns {import('node:child_process').ChildProcess} spawned ssh client.
 */
function defaultSpawn(target, remoteScript, env) {
  return nodeSpawn(target?.sshBinary || 'ssh', sshArguments(target, remoteScript), {
    windowsHide: true,
    env: env || process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

/**
 * Start one remote PowerShell command and return its shell execution handle.
 * The handle implements the DSH ShellExecution seam: live `status`/`exitCode`/
 * `signal` fields, a never-rejecting `done`, incremental `readOutput`,
 * offset-based `observed.{stdout,stderr}.readFrom`, `kill()`, and `result()`.
 * Startup infrastructure failures (askpass setup or spawning the local ssh
 * client) still settle `done`; only `result()` rejects with that failure.
 *
 * @param {{
 *   target?: object,
 *   spec?: {
 *     command?: string,
 *     workdir?: string,
 *     timeoutMs?: number,
 *     onExpiry?: 'kill' | 'none',
 *     stdoutMaxBytes?: number,
 *     signal?: AbortSignal,
 *     stdin?: string,
 *     sandboxPolicy?: {mode?: string},
 *   },
 *   spawn?: (target: object, remoteScript: string, env: NodeJS.ProcessEnv | undefined) => object,
 *   createAuth?: (target: object) => {env?: NodeJS.ProcessEnv, cleanup?: () => unknown},
 *   logger?: unknown,
 * }} options - execution inputs and test injections.
 * @returns {object} shell execution handle.
 */
export function createRemoteShellExecution({ target, spec, spawn, createAuth, logger } = {}) {
  const execSpec = spec ?? {}
  const timeoutMs = normalizeTimeout(execSpec.timeoutMs)
  const maxBytes = normalizeMaxBytes(execSpec.stdoutMaxBytes)
  const stdout = new TailCollector(maxBytes)
  const stderr = new TailCollector(maxBytes)
  const outputs = createOutputAccess(stdout, stderr)
  const remoteScript = buildRemoteShellCommand(target, { command: execSpec.command, workdir: execSpec.workdir })
  const sandboxInfo = execSpec.sandboxPolicy ? { mode: execSpec.sandboxPolicy.mode, denied: false } : undefined
  const spawnChild = typeof spawn === 'function' ? spawn : defaultSpawn
  const prepareAuth = typeof createAuth === 'function' ? createAuth : createSshAuth
  const log = createLogger(logger)
  const signal = execSpec.signal

  let cutCause = null
  let settled = false
  let startupError = null
  let child = null
  let timer = null
  let abortListener = null
  let auth = null
  let authReleased = false
  let resultPromise = null
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })

  /**
   * Release the askpass helper exactly once. Failures are logged and swallowed:
   * cleanup runs after the command outcome is already decided.
   * @returns {Promise<void>} resolves after cleanup settles.
   */
  function releaseAuth() {
    if (!auth || authReleased) return Promise.resolve()
    authReleased = true
    try {
      if (typeof auth.cleanup !== 'function') return Promise.resolve()
      return Promise.resolve(auth.cleanup()).catch((error) => {
        log('warn', 'remote-shell: SSH auth cleanup failed', error)
      })
    } catch (error) {
      log('warn', 'remote-shell: SSH auth cleanup failed', error)
      return Promise.resolve()
    }
  }

  /**
   * Settle the handle once: clear timers/listeners, release auth when it has
   * already been created, and resolve `done`. Never rejects.
   * @returns {Promise<void>} resolves once settlement is complete.
   */
  async function settle() {
    if (settled) return
    settled = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (abortListener && signal && typeof signal.removeEventListener === 'function') {
      try { signal.removeEventListener('abort', abortListener) } catch {}
      abortListener = null
    }
    if (auth) await releaseAuth()
    resolveDone()
  }

  /**
   * Wrap a startup failure with context while preserving the cause.
   * @param {unknown} cause - thrown error or child 'error' event value.
   * @param {'auth' | 'spawn'} kind - failing stage.
   * @returns {Error} contextual startup error.
   */
  function wrapStartupError(cause, kind) {
    const detail = cause instanceof Error ? cause.message : String(cause ?? 'unknown error')
    const error = new Error(kind === 'auth'
      ? `Cannot prepare SSH authentication: ${detail}`
      : `Cannot start SSH client: ${detail}`)
    error.code = kind === 'auth' ? 'SSH_AUTH_ERROR' : 'SSH_SPAWN_ERROR'
    if (cause !== undefined) error.cause = cause
    return error
  }

  /**
   * Record an infrastructure failure: `done` still resolves, `result()` rejects,
   * and the failure text is readable through the background output path.
   * @param {unknown} cause - failure cause.
   * @param {'auth' | 'spawn'} kind - failing stage.
   */
  function failStartup(cause, kind) {
    if (settled) return
    const error = wrapStartupError(cause, kind)
    startupError = error
    handle.status = 'killed'
    handle.exitCode = null
    handle.signal = null
    const note = kind === 'auth' ? `ssh auth failed: ${error.message}` : `spawn failed: ${error.message}`
    stderr.push(Buffer.from(note, 'utf8'))
    void settle()
  }

  /** Best-effort termination of the local ssh child. */
  function terminateChild() {
    if (!child) return
    try { child.kill?.() } catch (error) {
      log('debug', 'remote-shell: failed to terminate SSH child', error)
    }
  }

  /**
   * First-cause cutoff: timeout, abort, or an explicit kill. Once a cause is
   * recorded later causes are no-ops, mirroring DSH's first-abort
   * classification (timedOut and aborted stay mutually exclusive).
   * @param {'timeout' | 'abort' | 'kill'} cause - first cutoff cause.
   */
  function cutoff(cause) {
    if (settled || cutCause !== null) return
    cutCause = cause
    handle.status = 'killed'
    if (child) terminateChild()
    else void settle()
  }

  /** Abort-signal listener. */
  function onAbort() {
    cutoff('abort')
  }

  /**
   * Handle the child's close event (exit code and terminating signal).
   * @param {number | null} code - exit code, null when signal-killed.
   * @param {string | null} sig - terminating signal name.
   */
  function handleClose(code, sig) {
    if (settled) return
    handle.exitCode = typeof code === 'number' ? code : null
    handle.signal = typeof sig === 'string' && sig.length > 0 ? sig : null
    if (handle.status === 'running') {
      handle.status = cutCause !== null || handle.signal !== null ? 'killed' : 'completed'
    }
    void settle()
  }

  /**
   * Handle the child's 'error' event. A spawn-stage error is infrastructure
   * failure (result() rejects); an error after we already cut the command short
   * settles as a kill without rejecting.
   * @param {unknown} error - child error event value.
   */
  function handleChildError(error) {
    if (settled) return
    const spawnFailure = cutCause === null
      || error?.syscall === 'spawn'
      || error?.code === 'ENOENT'
      || error?.code === 'EACCES'
    if (spawnFailure) {
      failStartup(error, 'spawn')
      return
    }
    log('warn', 'remote-shell: SSH client error after termination', error)
    handle.status = 'killed'
    void settle()
  }

  /**
   * Feed `spec.stdin` (or just close stdin) so the remote pwsh never waits for
   * input. Stdin errors are expected when the remote side exits early.
   * @param {object} proc - live child process-like object.
   */
  function writeStdin(proc) {
    const input = proc.stdin
    if (!input) return
    if (execSpec.stdin !== undefined && execSpec.stdin !== null) {
      const data = Buffer.isBuffer(execSpec.stdin) ? execSpec.stdin : String(execSpec.stdin)
      try {
        if (typeof input.write === 'function') input.write(data)
        else if (typeof input.end === 'function') {
          input.end(data)
          return
        }
      } catch (error) {
        log('debug', 'remote-shell: stdin write failed', error)
      }
    }
    try {
      if (typeof input.end === 'function') input.end()
    } catch (error) {
      log('debug', 'remote-shell: stdin close failed', error)
    }
  }

  /**
   * Attach stream and lifecycle listeners and hand the child its stdin.
   * @param {object} proc - child process-like object returned by spawn.
   */
  function attachChild(proc) {
    if (proc.stdout && typeof proc.stdout.on === 'function') {
      proc.stdout.on('data', (chunk) => stdout.push(chunk))
      proc.stdout.on('error', (error) => log('debug', 'remote-shell: stdout stream error', error))
    }
    if (proc.stderr && typeof proc.stderr.on === 'function') {
      proc.stderr.on('data', (chunk) => stderr.push(chunk))
      proc.stderr.on('error', (error) => log('debug', 'remote-shell: stderr stream error', error))
    }
    if (proc.stdin && typeof proc.stdin.on === 'function') {
      proc.stdin.on('error', () => {})
    }
    proc.on('error', (error) => handleChildError(error))
    proc.on('close', (code, sig) => handleClose(code, sig))
    writeStdin(proc)
  }

  /** Obtain askpass setup, spawn the local ssh client, and attach it. */
  function beginInit() {
    let pending
    try {
      pending = Promise.resolve(prepareAuth(target))
    } catch (error) {
      failStartup(error, 'auth')
      return
    }
    const init = pending.then((resolved) => {
      auth = resolved ?? null
      if (settled || handle.status !== 'running') {
        // The command was cut short (timeout/abort/kill) before ssh started.
        void releaseAuth()
        return
      }
      let started
      try {
        started = spawnChild(target, remoteScript, auth?.env || process.env)
      } catch (error) {
        failStartup(error, 'spawn')
        return
      }
      if (!started || typeof started.on !== 'function') {
        failStartup(new Error('SSH spawn did not return a child process'), 'spawn')
        return
      }
      child = started
      try {
        attachChild(started)
      } catch (error) {
        try { started.kill?.() } catch {}
        failStartup(error, 'spawn')
      }
    }, (error) => {
      failStartup(error, 'auth')
    })
    // The handlers above contain their own failure paths; this guard keeps an
    // unexpected throw from becoming an unhandled rejection.
    init.catch((error) => { failStartup(error, 'spawn') })
  }

  /**
   * Kill the local ssh child and mark the handle killed. Idempotent: returns
   * false once the command already settled (or was already cut short).
   * @returns {boolean} true when this call initiated termination.
   */
  function kill() {
    if (handle.status !== 'running') return false
    cutoff('kill')
    return true
  }

  /**
   * Build the final ShellRunResult projection after settlement. The handle's
   * status is also exposed as a non-enumerable `status` field so the result
   * shape stays exactly the DSH ShellRunResult contract.
   * @returns {object} shell run result.
   */
  function buildResult() {
    const out = stdout.finalize()
    const err = stderr.finalize()
    const result = {
      exitCode: handle.exitCode,
      signal: handle.signal,
      timedOut: cutCause === 'timeout',
      aborted: cutCause === 'abort',
      timeoutMs,
      stdout: { text: out.text, truncated: out.truncated },
      stderr: { text: err.text, truncated: err.truncated },
      ...(sandboxInfo ? { sandbox: { ...sandboxInfo } } : {}),
    }
    Object.defineProperty(result, 'status', { value: handle.status, enumerable: false })
    return result
  }

  /**
   * Resolve with the final projection, memoized on first demand as the DSH
   * ShellExecution contract requires. Startup infrastructure failures reject
   * here (while `done` already settled normally).
   * @returns {Promise<object>} ShellRunResult.
   */
  function result() {
    if (resultPromise === null) {
      resultPromise = done.then(() => {
        if (startupError) throw startupError
        return buildResult()
      })
    }
    return resultPromise
  }

  const handle = {
    status: 'running',
    exitCode: null,
    signal: null,
    ...(sandboxInfo ? { sandbox: sandboxInfo } : {}),
    done,
    readOutput: outputs.readOutput,
    observed: outputs.observed,
    kill,
    result,
  }

  if (signal) {
    if (signal.aborted) {
      cutoff('abort')
    } else if (typeof signal.addEventListener === 'function') {
      abortListener = onAbort
      try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
    }
  }

  // Only `none` disables the local deadline; a missing onExpiry keeps the
  // protective timeout so an unclassified spec can never run unbounded.
  if (!settled && execSpec.onExpiry !== 'none' && timeoutMs > 0) {
    timer = setTimeout(() => { cutoff('timeout') }, Math.min(timeoutMs, MAX_TIMER_DELAY_MS))
  }

  if (!settled) beginInit()

  return handle
}

/**
 * Build an already-settled handle that fails an unconfined remote shell closed.
 * Outside Full access the local sandbox cannot confine processes on the server,
 * so the bridge refuses the command before spawning anything. The result carries
 * `sandbox: {denied: true, enforcement: 'partial'}` and a non-zero exit code so
 * tool-pwsh renders the standard sandbox-denial marker (`[sandbox: file access
 * denied under <mode> mode]`) instead of treating it as a normal command error.
 *
 * @param {object} spec - resolved shell spec; `sandboxPolicy.mode` selects the mode.
 * @param {unknown} message - denial explanation placed on stderr.
 * @returns {object} settled shell execution handle.
 */
export function createDeniedShellExecution(spec, message) {
  const execSpec = spec ?? {}
  const mode = execSpec.sandboxPolicy?.mode ?? 'danger-full-access'
  const text = message === undefined || message === null
    ? `Remote project commands are not confined on the server under ${mode} mode.`
    : String(message)
  const timeoutMs = normalizeTimeout(execSpec.timeoutMs)
  const stdout = new TailCollector(1)
  const stderr = new TailCollector(Math.max(1, Buffer.byteLength(text, 'utf8')))
  stderr.push(Buffer.from(text, 'utf8'))
  const outputs = createOutputAccess(stdout, stderr)
  const sandbox = { mode, denied: true, enforcement: 'partial' }
  const exitCode = 126

  const buildDeniedResult = () => {
    const result = {
      exitCode,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs,
      stdout: { text: '', truncated: false },
      stderr: { text, truncated: false },
      sandbox: { ...sandbox },
    }
    Object.defineProperty(result, 'status', { value: 'completed', enumerable: false })
    return result
  }
  const settledResult = buildDeniedResult()

  return {
    status: 'completed',
    exitCode,
    signal: null,
    sandbox,
    done: Promise.resolve(),
    readOutput: outputs.readOutput,
    observed: outputs.observed,
    kill: () => false,
    result: async () => settledResult,
  }
}
