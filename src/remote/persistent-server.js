import { readFileSync } from 'node:fs'
import { windowsLineReader } from './windows-stdin.js'
import { posixQuote, runSshCollect } from './remote-ssh.js'

export const FIRST_PORT = 17890
const LAST_PORT = FIRST_PORT + 15
const psQuote = value => "'" + value.replaceAll("'", "''") + "'"

function powerShellPayload(script) {
  const loader = windowsLineReader(15000) + '\n' +
    '& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String((Read-DshLine)))))'
  return {
    input: Buffer.from(script, 'utf16le').toString('base64') + '\n',
    shell: 'powershell -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(loader, 'utf16le').toString('base64'),
  }
}

// The remote process can own offline Goals even with no TCP clients. Roll
// forward beside it. Never infer quiescence from a snapshot or kill by PID.
export async function inspectServers(target, command, skip = 0, run = runSshCollect, scanOnly = false) {
  try {
    // An inventory probe never launches a process or waits for startup.
    return await inspectOnce(target, command, skip, run, scanOnly, command ? 75000 : 15000)
  } catch (error) {
    if (error.code !== 'TIMEOUT' || scanOnly) throw error
    // The SSH channel may have expired after the detached process started.
    // Recheck ownership and version on a fresh channel without launching again.
    try {
      return await inspectOnce(target, command, skip, run, true, 20000)
    } catch (cause) {
      throw Object.assign(new Error('Remote Codex server inspection timed out. Follow-up check: ' + cause.message,
        { cause }), { code: 'TIMEOUT' })
    }
  }
}

async function inspectOnce(target, command, skip, run, scanOnly, timeoutMs) {
  const probe = !command
  const platform = target.isWindows ? 'ps1' : 'sh'
  const source = readFileSync(new URL('./persistent-server.' + platform, import.meta.url), 'utf8').replaceAll('\r', '')
  let input, shell
  if (target.isWindows) {
    const script = [
      '$first=' + FIRST_PORT, '$last=' + LAST_PORT, '$skip=' + skip, '$probe=$' + probe,
      '$scanOnly=$' + Boolean(scanOnly), '$command=' + psQuote(command || ''), '$workdir=' + psQuote(target.remotePath || 'C:\\'), source,
    ].join('\n')
    // Keep the SSH command line below cmd.exe's limit and preserve Unicode.
    ;({ input, shell } = powerShellPayload(script))
  } else {
    shell = 'sh -s'
    input = ['first=' + FIRST_PORT, 'last=' + LAST_PORT, 'skip=' + skip, 'probe=' + Number(probe),
      'scanOnly=' + Number(Boolean(scanOnly)), 'command=' + posixQuote(command || ''), source].join('\n') + '\n'
  }
  const { stdout, stderr, exitCode } = await run(target, shell, { input, timeoutMs, maxOutputChars: 16000 })
  const full = exitCode === 3 && /^DSH_FULL$/m.test(stdout)
  if (exitCode !== 0 && !full) throw new Error(stderr?.trim() || 'Cannot inspect remote Codex servers.')
  const version = stdout.match(/^DSH_VERSION (\S+)$/m)?.[1]
  const servers = new Map()
  for (const [, p, pid, current] of stdout.matchAll(/^DSH_SERVER (\d+) (\d+) ([01])$/gm)) {
    const port = Number(p)
    if (port >= FIRST_PORT && port <= LAST_PORT && Number(pid) > 0) {
      servers.set(port, { port, pid: Number(pid), current: current === '1', version })
    }
  }
  for (const [, port, pid, stamp] of stdout.matchAll(/^DSH_OWNED (\d+) (\d+) (\d+)$/gm)) {
    const server = servers.get(Number(port))
    if (server?.pid === Number(pid)) server.stamp = stamp
  }
  if (target.isWindows) {
    for (const [, port, pid, stamp] of stdout.matchAll(/^DSH_ADOPTED (\d+) (\d+) (\d+)$/gm)) {
      const server = servers.get(Number(port))
      if (server?.pid === Number(pid) && !server.stamp) Object.assign(server, { stamp, legacy: true })
    }
  }
  const inventory = [...servers.values()]
  if (probe) return inventory
  const retired = inventory.filter(s => s.stamp && !s.current)
  if (full) throw Object.assign(new Error('No free DSH app-server port.'), { code: 'DSH_FULL', retired })
  const selected = inventory.find(s => s.current && s.port !== skip)
  if (!selected || !version) throw new Error('No verified Codex app-server is available.')
  return { ...selected, retired }
}

export function verifyServerVersion(result, expected) {
  const actual = result?.userAgent?.match(/^[^/]+\/(\S+)/)?.[1]
  if (actual !== expected) {
    throw Object.assign(new Error('Codex app-server version mismatch. Expected ' + expected +
      ', received ' + (actual || 'unknown')), { code: 'CODEX_VERSION_MISMATCH' })
  }
}

// Retry only before returning a connection to the caller, never after a write.
export async function connectCurrentServer(target, command, connect, inspect = inspectServers) {
  let rejected
  for (;;) {
    const endpoint = await inspect(target, command, rejected?.port)
    // Only the exact generation which returned a different version is
    // eligible. A replacement may already have occupied the rejected port.
    if (rejected?.stamp && !endpoint.retired?.some(s => s.port === rejected.port)) {
      endpoint.retired = [...(endpoint.retired || []), rejected]
    }
    try {
      return await connect(endpoint)
    } catch (error) {
      if (rejected || error.code !== 'CODEX_VERSION_MISMATCH') throw error
      rejected = endpoint
    }
  }
}

// Keep the observer open until the OS confirms exit. The remote guard checks
// the same sole TCP peer, launch identity and process start time both times.
export async function retirementGuard(target, server, expected = 0, run = runSshCollect, codexHome, valid = () => true, reconcile) {
  const { port, pid, stamp } = server
  if (!Number.isInteger(port) || port < FIRST_PORT || port > LAST_PORT ||
      !Number.isSafeInteger(pid) || pid <= 1 || !/^[1-9]\d{0,19}$/.test(stamp) ||
      !Number.isInteger(expected) || expected < 0 || expected > 65535) return false
  if (!codexHome || typeof codexHome !== 'string') return false
  const home = Buffer.from(codexHome).toString('base64')
  // A saved receipt never substitutes for a live two-server check.
  const proof = target.isWindows && server.legacy && reconcile ? await reconcile() : null
  if (proof && (proof.source.pid !== pid || proof.source.port !== port || proof.source.stamp !== stamp ||
      proof.threads.some(t => t.writer) || !proof.threads.length ||
      !Number.isSafeInteger(proof.target.pid) || proof.target.pid <= 1 || proof.target.pid === pid ||
      !Number.isInteger(proof.target.port) || proof.target.port < FIRST_PORT || proof.target.port > LAST_PORT ||
      proof.target.port === port || !/^[1-9]\d{17}$/.test(proof.target.stamp))) return false
  const file = target.isWindows ? './retire-server.ps1' : './retire-server.py'
  const source = readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r', '')
  const { shell, input } = target.isWindows
    ? powerShellPayload(['$port=' + port, '$serverId=' + pid, '$stamp=' + stamp,
        '$newPid=' + (proof?.target.pid || 0), '$newPort=' + (proof?.target.port || 0),
        '$newStamp=' + (proof?.target.stamp || 0),
        '$legacy=$' + Boolean(server.legacy), '$expected=' + expected, source].join('\n'))
    : { shell: ['python3 -I -', port, pid, stamp, expected, home].join(' '), input: source }
  if (target.isWindows) {
    const evidence = readFileSync(new URL('./server-evidence.cjs', import.meta.url), 'utf8')
    const confirmed = proof?.threads.map(t => t.goal).filter(g => g && g.status !== 'complete')
    const check = evidence + '\n' + [
      "if (resolve(Buffer.from('" + home + "', 'base64').toString()) !== defaultHome()) process.exit(2)",
      confirmed ? "if (!goalsMatch(defaultHome()," + JSON.stringify(confirmed) + ")) process.exit(2)" :
        "if (goalSummary(defaultHome()," + pid + "," + Boolean(server.legacy) + ").protected !== 0) process.exit(2)",
      "console.log('DSH_GOALS_CLEAR')",
    ].join('\n')
    const goals = await run(target, 'node --input-type=commonjs -', { input: check, timeoutMs: 15000 })
    if (goals.exitCode !== 0 || goals.stdout.trim() !== 'DSH_GOALS_CLEAR') return false
  }
  if (!await valid()) return false
  const result = await run(target, shell, { input, timeoutMs: 20000 })
  if (result.exitCode !== 0) return false
  if (expected) return /^DSH_RETIRED$/m.test(result.stdout)
  return Number(result.stdout.match(/^DSH_PEER (\d+)$/m)?.[1]) || false
}

async function emptyServer(request, pid) {
  // Even idle loaded threads are protected. This covers Goals between
  // turns and approvals while their originating client is offline.
  const page = await request('thread/loaded/list', { limit: 1 })
  if (!Array.isArray(page?.data) || page.data.length || page.nextCursor !== null) return false
  const diagnostics = await request('server/diagnostics', {})
  if (diagnostics?.process?.id !== pid || !Array.isArray(diagnostics.gauges)) return false
  // Zero-valued counters can be absent until first use. The diagnostics
  // request itself must be the only operation in flight.
  let self = 0
  for (const gauge of diagnostics.gauges) {
    if (gauge.name === 'app.requests.in_flight' && gauge.value === 1) self++
    else if (gauge.value !== 0) return false
  }
  return self === 1
}

export async function retireIdleServer(target, server, open, {
  guard = retirementGuard, wait = () => new Promise(resolve => setTimeout(resolve, 15000)),
  cancelled = () => false,
} = {}) {
  if (!server.stamp || cancelled()) return false
  let activity = false, connection
  const changed = () => { activity = true }
  try {
    connection = await open(target, {
      endpoint: { port: server.port }, onClose: changed, onObservedRequest: changed,
      onNotification(message) {
        // Sent unconditionally by Codex during initialization.
        if (!['remoteControl/status/changed', 'account/updated', 'account/rateLimits/updated'].includes(message.method)) changed()
      },
      // No server-request handler: this observer must never answer approvals.
      clientName: 'dsh-retirement-observer',
    })
    if (!await emptyServer(connection.request, server.pid) || activity || cancelled()) return false
    const peer = await guard(target, server, undefined, runSshCollect, connection.codexHome)
    if (!peer || activity || cancelled()) return false
    await wait()
    if (activity || cancelled()) return false
    if (!await emptyServer(connection.request, server.pid) || activity || cancelled()) return false
    return await guard(target, server, peer, runSshCollect, connection.codexHome, async () =>
      !activity && !cancelled() && await emptyServer(connection.request, server.pid) && !activity && !cancelled())
  } catch {
    return false
  } finally {
    try { await connection?.close() } catch {}
  }
}

// One monitor per process generation, regardless of the number of turns.
// Rediscovery after a plugin restart needs no local persisted credentials.
export function createRetirementMonitor(open, {
  inspect = inspectServers, retire = retireIdleServer, retryMs = 60000,
} = {}) {
  const jobs = new Map()
  let epoch = 0
  const key = (target, s) => JSON.stringify([target.serverId, target.host, target.port,
    target.username, s.port, s.pid, s.stamp])

  function cancel(id) {
    const job = jobs.get(id)
    if (job) clearTimeout(job.timer)
    jobs.delete(id)
  }

  function watch(target, server) {
    const id = key(target, server)
    if (jobs.has(id)) return jobs.get(id).pending
    const job = {}
    jobs.set(id, job)
    const cancelled = () => jobs.get(id) !== job
    async function run(recheck) {
      try {
        if (recheck) {
          const inventory = await inspect(target)
          if (cancelled()) return false
          if (!inventory.some(s => key(target, s) === id)) {
            cancel(id)
            return false
          }
        }
        if (await retire(target, server, open, { cancelled })) {
          if (!cancelled()) cancel(id)
          return true
        }
      } catch {
        // A failed probe never invalidates the healthy replacement.
      }
      if (!cancelled()) {
        job.timer = setTimeout(() => { job.pending = run(true) }, retryMs + Math.random() * retryMs / 4)
        job.timer.unref?.()
      }
      return false
    }
    job.pending = run(false)
    return job.pending
  }

  return {
    close() {
      epoch++
      for (const id of jobs.keys()) cancel(id)
    },
    async connect(target, command, connect) {
      const generation = epoch
      const select = async (target, command, skip) => {
        try {
          return await inspect(target, command, skip)
        } catch (error) {
          if (generation !== epoch || error.code !== 'DSH_FULL' || !error.retired?.length) throw error
          // A saturated pool must not bypass the grace period or trigger
          // repeated launches. Retry once after a confirmed exit.
          const results = await Promise.all(error.retired.map(s => watch(target, s)))
          if (generation !== epoch || !results.some(Boolean)) throw error
          return inspect(target, command, skip)
        }
      }
      return connectCurrentServer(target, command, async endpoint => {
        cancel(key(target, endpoint))
        const result = await connect(endpoint)
        if (generation === epoch) {
          for (const server of endpoint.retired || []) void watch(target, server)
        }
        return result
      }, select)
    },
  }
}
