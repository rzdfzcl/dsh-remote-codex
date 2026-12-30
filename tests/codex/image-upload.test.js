import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uploadRemoteImages } from '../../src/codex/codex-images.js'

const images = [
  { mediaType: 'image/png', data: Buffer.alloc(4 * 1024 * 1024, 255) },
  { mediaType: 'image/jpeg', data: Buffer.from([0, 10, 13, 127, 255]) },
]

const windows = process.platform === 'win32'
const sh = windows ? 'C:/Program Files/Git/bin/sh.exe' : '/bin/sh'
for (const isWindows of [false, true]) {
  test(`upload large and multiple images on ${isWindows ? 'Windows' : 'POSIX'} and reject interrupted input`, {
    skip: isWindows ? !windows : !existsSync(sh),
  }, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'image-upload-test-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    let truncate = false
    const run = async (_, script, { input, timeoutMs }) => {
      assert.equal(timeoutMs, 600000)
      const result = spawnSync(isWindows ? 'powershell' : sh,
        // Set TMPDIR inside the shell so Git Bash cannot rewrite it at startup.
        isWindows ? script.split(' ').slice(1) : ['-c', script.replace('set -eu', 'set -eu; TMPDIR=.')], {
          cwd, encoding: 'utf8', timeout: 20000,
          env: { ...process.env, TMPDIR: '.', TEMP: cwd, TMP: cwd },
          input: truncate ? input.slice(0, -9) : input,
        })
      if (result.error) throw result.error
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    const upload = () => uploadRemoteImages({ isWindows, timeoutMs: 600000 }, images, { run })
    truncate = true
    await assert.rejects(upload(), /Cannot upload images/)
    assert.deepEqual(readdirSync(cwd), [])
    truncate = false
    const { paths } = await upload()
    assert.equal(paths.length, images.length)
    paths.forEach((path, i) => assert.deepEqual(readFileSync(isWindows ? path : join(cwd, path)), images[i].data))
  })
}
