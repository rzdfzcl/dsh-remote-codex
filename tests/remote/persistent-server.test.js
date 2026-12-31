import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { inspectServers, connectCurrentServer, verifyServerVersion } from '../../src/remote/persistent-server.js'

const output = stdout => async () => ({ stdout, exitCode: 0 })
const old = 'DSH_SERVER 17890 580 0\r\n'
const fresh = 'DSH_VERSION 1.2.3-alpha.4\r\nDSH_SERVER 17891 42 1\r\n'

test('selects only a current listener and keeps both generations discoverable for recovery', async () => {
  const run = output(old + fresh + 'DSH_SERVER 20000 100 1\n')
  const target = { isWindows: true }
  const server = await inspectServers(target, 'codex', 0, run)
  assert.equal(server.port, 17891)
  assert.equal(server.version, '1.2.3-alpha.4')
  assert.deepEqual((await inspectServers(target, undefined, 0, run)).map(s => s.pid), [580, 42])
  await assert.rejects(inspectServers(target, 'codex', 0, output(old)), /No verified/)
  await assert.rejects(inspectServers(target, 'codex', 17891, run), /No verified/)
})

test('same path upgrade requires a matching handshake before handing off the connection', async () => {
  const skips = []
  const inspect = async (_, command, skip) => {
    skips.push(skip)
    return { port: skip ? 17891 : 17890, version: '1.2.3' }
  }
  const selected = await connectCurrentServer({}, 'codex', async endpoint => {
    const userAgent = endpoint.port === 17890 ? 'Codex Desktop/1.2.2 (Windows)' : 'dsh/1.2.3 (linux)'
    verifyServerVersion({ userAgent }, endpoint.version)
    return endpoint.port
  }, inspect)
  assert.equal(selected, 17891)
  assert.deepEqual(skips, [undefined, 17890])
  assert.throws(() => verifyServerVersion({}, '1.2.3'), /mismatch/)
  skips.length = 0
  await assert.rejects(connectCurrentServer({}, 'codex', async () => { throw new Error('SSH offline') }, inspect), /offline/)
  assert.equal(skips.length, 1)
})

test('failed launch never falls back to a stale listener', async () => {
  await assert.rejects(inspectServers({}, 'codex', 0, async () => ({
    exitCode: 1, stdout: old + fresh, stderr: 'WMI failed',
  })), /WMI failed/)
})

// Run the actual Windows PowerShell payload with synthetic CIM records. A
// non-Codex listener occupies 17891. The old executable has disappeared.
const windows = process.platform === 'win32'
const mockCim = `
function Get-CimInstance($class, $Filter, $Namespace) {
  if ($class -eq 'MSFT_NetTCPConnection') {
    if ($Namespace -ne 'root/StandardCimv2' -or $Filter -ne 'State=2 AND LocalPort>=17890 AND LocalPort<=17905') {throw 'wrong listener query'}
  [pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=17890;OwningProcess=580}
  [pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=17891;OwningProcess=581}
  if ($script:started) { [pscustomobject]@{LocalAddress='127.0.0.1';LocalPort=17892;OwningProcess=582} }
    return
  }
  $id=[int]($Filter.Split('=')[1])
  $name=if ($id -eq 581) {'other.exe'} else {'codex.exe'}
  $path=if ($id -eq 580) {'C:\\old\\codex.exe'} else {$exe.FullName}
  [pscustomobject]@{ProcessId=$id;Name=$name;ExecutablePath=$path;CreationDate=(Get-Date)
    CommandLine=('"'+$path+'" app-server --listen ws://127.0.0.1:'+($id+17310))}
}
function Invoke-CimMethod($InputObject,$MethodName,$Arguments) {
  if ($MethodName -eq 'GetOwnerSid') {return @{Sid=$owner}}
  if ($MethodName -ne 'Create' -or !$Arguments.CommandLine.EndsWith(':17892') -or $script:started) {throw 'unsafe action'}
  $script:started=$true
  return @{ReturnValue=0}
}
`
function windowsFixture(prefix) {
  return (_, shell, {input}) => {
    let script = Buffer.from(input, 'base64').toString('utf16le')
    assert.doesNotMatch(script, /Stop-Process|taskkill|Terminate/i)
    script = script.replace('$version = & $exe.FullName --version', "$version = 'codex-cli 1.2.3'; $LASTEXITCODE=0")
      .replace(/\$exe = Get-Item .+/, "$exe = [pscustomobject]@{Name='codex.exe';FullName='C:\\WindowsApps\\OpenAI.Codex_2\\codex.exe';DirectoryName=$env:TEMP;LastWriteTime=(Get-Date).AddHours(-1)}")
      .replace(/\$helperPath = Join-Path .+/, '$helperPath = $fixtureHost')
    const result = spawnSync('powershell', shell.split(' ').slice(1), {
      input: Buffer.from(mockCim + prefix + '\n' + script, 'utf16le').toString('base64'), encoding: 'utf8',
    })
    return { ...result, exitCode: result.status }
  }
}

test('Windows rolls forward beside a busy old process and skips foreign listeners', {skip: !windows}, async () => {
  const target = {isWindows:true}
  const run = windowsFixture("$fixtureHost=Join-Path $PSHOME 'powershell.exe'")
  assert.equal((await inspectServers(target, 'codex', 0, run)).port, 17892)
  const reuse = windowsFixture("$script:started=$true; $fixtureHost=Join-Path $PSHOME 'powershell.exe'")
  assert.equal((await inspectServers(target, 'codex', 0, reuse)).pid, 582)
  assert.deepEqual((await inspectServers(target, undefined, 0, run)).map(s => s.pid), [580])
})

test('Windows fails closed when the bundled host is missing or corrupt', {skip: !windows}, async () => {
  for (const host of ["Join-Path $env:TEMP ([guid]::NewGuid().ToString())", "Join-Path $env:windir 'win.ini'"]) {
    await assert.rejects(inspectServers({isWindows:true}, 'codex', 0, windowsFixture('$fixtureHost='+host)),
      /Cannot find path|Invalid codex-code-mode-host|ItemNotFound/)
  }
})

const sh = windows ? 'C:/Program Files/Git/bin/sh.exe' : '/bin/sh'
test('Linux probes require matching uid, socket and live executable inode', {skip: !existsSync(sh)}, async () => {
  const run = (_, shell, {input}) => {
    assert.equal(shell, 'sh -s')
    assert.doesNotMatch(input, /\bkill\b/)
    const setup = `
set -eu
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir"
mkdir -p proc/net proc/123 proc/456
printf '0: 0100007F:45E2 x 0A x x x %s x 111\\n0: 0100007F:45E3 x 0A x x x %s x 222\\n' "$(id -u)" "$(id -u)" >proc/net/tcp
printf 'codex app-server --listen ws://127.0.0.1:17890 ' >proc/123/cmdline
printf 'codex app-server --listen ws://127.0.0.1:17891 ' >proc/456/cmdline
printf '#!/bin/sh\\necho codex-cli 1.2.3\\n' >codex
chmod +x codex
touch proc/123/exe
ln codex proc/456/exe
readlink() { echo "$PWD/codex"; }
ls() { case "$2" in *123*) echo 'socket:[111]' ;; *) echo 'socket:[222]' ;; esac; }
`
    const script = setup + input.replaceAll('/proc/', 'proc/').replace('nohup setsid', 'exit 90; nohup setsid').replace('nohup "$exe"', 'exit 91; nohup "$exe"')
    // Git Bash spawns separate Windows processes for the Linux socket tools.
    // Give the fixture the same deadline as the actual SSH inspection.
    const result = spawnSync(sh, ['-s'], {input:script, encoding:'utf8', timeout:45000})
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.match(result.stdout, /DSH_SERVER 17890 123 0/)
    return {...result,exitCode:result.status}
  }
  assert.equal((await inspectServers({}, './codex', 0, run)).port,17891)
})

test('timed out launches recover only via a verified scan without a second launch', async () => {
  for (const isWindows of [true, false]) {
    const calls = []
    const run = async (_, shell, {input, timeoutMs}) => {
      const script = isWindows ? Buffer.from(input, 'base64').toString('utf16le') : input
      calls.push(timeoutMs)
      if (calls.length === 1) throw Object.assign(new Error('timeout'), {code:'TIMEOUT'})
      assert.ok(script.includes(isWindows ? '$scanOnly=$true' : 'scanOnly=1'))
      return {exitCode:0, stdout:old + fresh}
    }
    assert.equal((await inspectServers({isWindows}, 'codex', 0, run)).port, 17891)
    assert.deepEqual(calls, [75000, 20000])
    calls.length = 0
    await assert.rejects(inspectServers({isWindows}, 'codex', 17891, run), /No verified/)
    assert.equal(calls.length, 2)
  }
})

test('a second timeout stops recovery and reports the failing phase', async () => {
  let attempts = 0
  const run = async () => {
    attempts++
    throw Object.assign(new Error('SSH timeout'), {code:'TIMEOUT'})
  }
  await assert.rejects(inspectServers({}, undefined, 0, run), {code:'TIMEOUT', message:/inspection timed out/})
  assert.equal(attempts, 2)
})
