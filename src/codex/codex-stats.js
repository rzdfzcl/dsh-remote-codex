import { posixQuote, runSshCollect } from '../remote/remote-ssh.js'
import { readAccountLimits } from '../remote/remote-projects.js'

const sessions = new Map()
const accounts = new Map()

function cached(map, key) {
  if (!map.has(key)) {
    if (map.size >= 128) map.delete(map.keys().next().value)
    map.set(key, {})
  }
  return map.get(key)
}

export function quotaWindows(limits) {
  const id = limits?.limitId ?? limits?.limit_id
  if (id && id !== 'codex') return []
  return [limits?.primary, limits?.secondary].flatMap((w, index) => {
    const used = w?.usedPercent ?? w?.used_percent
    const minutes = w?.windowDurationMins ?? w?.window_minutes
    const reset = w?.resetsAt ?? w?.resets_at
    if (!Number.isFinite(used)) return []
    return [{
      index, remaining: Math.max(0, Math.min(100, Math.round((100 - used) * 10) / 10)),
      minutes: Number.isFinite(minutes) ? minutes : null,
      reset: Number.isFinite(reset) ? reset * 1000 : null,
    }]
  })
}

export function newestQuota(...quotas) {
  let latest
  for (const quota of quotas) {
    if (!quota || !Array.isArray(quota.windows) || !Number.isFinite(quota.time)) continue
    if (!latest || quota.time > latest.time) latest = quota
  }
  return latest
}

// Rollout totals are cumulative. A rate-limit notification can repeat the
// preceding token_count, even with no new model call.
export function reduceStats(state, line) {
  let event
  try { event = JSON.parse(line) } catch { return }
  if (event.type !== 'event_msg') return
  const p = event.payload
  const time = Date.parse(event.timestamp)
  if (p?.type === 'task_started') {
    state.turns++
    state.started = time
    state.active = true
  } else if (p?.type === 'task_complete' || p?.type === 'turn_aborted') {
    if (state.started && time > state.started) state.elapsed += time - state.started
    state.started = null
    state.active = false
  } else if (p?.type === 'token_count') {
    const windows = quotaWindows(p.rate_limits)
    if (windows.length && Number.isFinite(time)) state.quota = { windows, time }
    const total = p.info?.total_token_usage
    if (!Number.isFinite(total?.total_tokens)) return
    if (total.total_tokens > (state.tokens ?? 0)) state.steps++
    state.tokens = total.total_tokens
    state.output = total.output_tokens
    state.input = total.input_tokens
    state.cached = total.cached_input_tokens
    state.cache = total.input_tokens > 0 && Number.isFinite(total.cached_input_tokens)
      ? Math.min(100, Math.round(100 * total.cached_input_tokens / total.input_tokens)) : null
    const last = p.info.last_token_usage?.total_tokens
    const limit = p.info.model_context_window
    state.context = Number.isFinite(last) && limit > 0 ? { last, limit } : null
    state.time = time
  }
}

// Read only appended bytes. Emit event names without message bodies, and
// only token_count JSON. Retry incomplete writes on the next poll.
export function statsScript(windows, id, offset) {
  if (!/^[a-f0-9-]{32,36}$/i.test(id) || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid rollout cursor')
  const pattern = '^\\{"timestamp":"[^"]+",("ordinal":[0-9]+,)?"type":"event_msg","payload":\\{"type":"(task_started|task_complete|turn_aborted|token_count)"'
  if (windows) {
    const ps = `
$root = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }
$file = Get-ChildItem -Path "$root/sessions/*/*/*/rollout-*-${id}.jsonl" -File | Select-Object -First 1
if (!$file) { exit 1 }
$f = [IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite')
try {
  $end = $f.Length
  if ($end -le ${offset}) { Write-Output $end; exit }
  $f.Position = $end - 1
  if ($f.ReadByte() -ne 10) { exit 1 }
  Write-Output $end
  $f.Position = ${offset}
  $r = [IO.StreamReader]::new($f)
  while ($null -ne ($line = $r.ReadLine())) {
    if ($f.Length -ne $end) { exit 1 }
    if ($line -match '${pattern}') {
      if ($Matches[2] -eq 'token_count') { $line } else { $Matches[0] + '}}' }
    }
  }
} finally { $f.Dispose() }`
    return 'powershell -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(ps, 'utf16le').toString('base64')
  }
  const script = `
set -- "\${CODEX_HOME:-$HOME/.codex}"/sessions/*/*/*/rollout-*-${id}.jsonl
[ -f "$1" ] || exit 1
size=$(wc -c < "$1")
echo "$size"
[ "$size" -gt ${offset} ] || exit 0
[ "$(tail -c 1 "$1" | wc -l)" -eq 1 ] || exit 1
tail -c +${offset + 1} "$1" | head -c "$((size - ${offset}))" | LC_ALL=C awk '
match($0, /${pattern}/) {
  if (substr($0,1,RLENGTH) ~ /"token_count"$/) print
  else print substr($0,1,RLENGTH) "}}"
}'`
  return 'sh -lc ' + posixQuote(script)
}

async function update(entry, target, id) {
  const offset = entry.offset || 0
  const result = await runSshCollect(target, statsScript(target.isWindows, id, offset), { timeoutMs: 12000 })
  if (result.exitCode !== 0) throw new Error('Rollout unavailable')
  const [size, ...events] = result.stdout.trim().split(/\r?\n/)
  const end = Number(size)
  if (!size || !Number.isSafeInteger(end) || end < offset) {
    entry.offset = 0
    throw new Error('Rollout changed')
  }
  const state = offset ? { ...entry.stats } : { steps: 0, turns: 0, elapsed: 0 }
  for (const line of events) reduceStats(state, line)
  entry.stats = state
  entry.offset = end
  entry.checked = Date.now()
}

function accountKey(target) {
  return JSON.stringify([target.serverId, target.host, target.port, target.username])
}

function beginAccountRefresh(target, key) {
  const account = cached(accounts, key)
  const now = Date.now()
  if (!account.pending && (!account.checked || now - account.checked >= 60000)) {
    account.checked = now
    account.pending = readAccountLimits(target).then(limits => {
      const windows = quotaWindows(limits)
      if (windows.length) account.quota = { windows, time: Date.now() }
    }).catch(() => {}).finally(() => { account.pending = null })
  }
  return account
}

// Quota is account-wide, while each rollout records the value at its own time.
// Use the newest value seen for this server so every Session and the server
// row show the same remaining quota.
function latestServerQuota(key, account) {
  const quotas = [account.quota]
  for (const [sessionKey, entry] of sessions) {
    if (sessionKey.startsWith(key)) quotas.push(entry.stats?.quota)
  }
  return newestQuota(...quotas)
}

export async function serverQuota(target) {
  const key = accountKey(target)
  const account = beginAccountRefresh(target, key)
  if (account.pending && !account.quota && !latestServerQuota(key, account)) {
    await account.pending.catch(() => {})
  }
  return latestServerQuota(key, account)
}

export async function sessionStats(target, id) {
  const key = accountKey(target)
  const entry = cached(sessions, key + id)
  const account = beginAccountRefresh(target, key)
  const now = Date.now()
  if (!id) return { quota: latestServerQuota(key, account) }
  if (!entry.checked || now - entry.checked >= 1500) {
    entry.pending ??= update(entry, target, id).finally(() => { entry.pending = null })
    await entry.pending.catch(() => { entry.checked = 0 })
  }
  const s = entry.stats || {}
  const quota = latestServerQuota(key, account)
  const elapsed = s.elapsed + (s.started ? Math.max(0, s.time - s.started) : 0)
  return {
    ...s, quota, elapsed, stale: !entry.checked || Date.now() - entry.checked > 15000,
    speed: elapsed > 0 && s.output > 0 ? Math.round(s.output * 10000 / elapsed) / 10 : null,
  }
}
