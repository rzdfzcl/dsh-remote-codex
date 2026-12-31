import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { inspectServers } from '../../src/remote/persistent-server.js'
import { uploadRemoteImages } from '../../src/codex/codex-images.js'

const windows = process.platform === 'win32'
const execute = promisify(execFile)

// Deliberately leave stdin open, as can happen on a disconnected SSH channel.
test('Windows probe runs after one complete line without EOF', { skip: !windows }, async () => {
  await inspectServers({ isWindows: true }, undefined, 0, async (_, shell, { input }) => {
    assert.ok(input.endsWith('\n'))
    const result = execute('powershell', shell.split(' ').slice(1), { timeout: 8000 })
    result.child.stdin.write(Buffer.from("Write-Output 'ready'", 'utf16le').toString('base64') + '\n')
    const { stdout } = await result
    assert.equal(stdout.trim(), 'ready')
    return { stdout, exitCode: 0 }
  })
})

test('Windows upload exits on a stalled image line without EOF', { skip: !windows }, async () => {
  const run = async (_, shell) => {
    const result = execute('powershell', shell.split(' ').slice(1), { timeout: 8000 })
    result.child.stdin.write('image-0.png|4\nAA')
    await assert.rejects(result, error => !error.killed && error.stderr.includes('SSH input timed out'))
    return { exitCode: 1 }
  }
  await assert.rejects(uploadRemoteImages({ isWindows: true }, [{ data: Buffer.from('x') }],
    { run, timeoutMs: 250 }), /Cannot upload images/)
})
