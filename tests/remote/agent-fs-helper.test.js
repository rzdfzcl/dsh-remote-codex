import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve as resolvePath } from 'node:path'
import { gzipSync } from 'node:zlib'

// The helper is a standalone CommonJS script that runs as a normal remote Node
// process: it reads one base64-encoded JSON request from stdin and writes one
// JSON object to stdout. These tests exercise it exactly that way, with no
// @deepseek-ai packages, SSH or plugin profile involved.
const ROOT = resolvePath(import.meta.dirname, '..', '..')
const HELPER = join(ROOT, 'src', 'remote', 'agent-fs.cjs')
const IS_WINDOWS = process.platform === 'win32'

function callRaw(input, options = {}) {
  const result = spawnSync(process.execPath, [HELPER], {
    input,
    encoding: 'utf8',
    timeout: options.timeout ?? 30000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `helper exited with ${result.status}: ${result.stderr}`)
  try {
    return JSON.parse(result.stdout)
  } catch {
    assert.fail(`expected exactly one JSON object on stdout, got: ${result.stdout}`)
  }
}

const call = (request, options) => callRaw(Buffer.from(JSON.stringify(request), 'utf8').toString('base64'), options)

function ok(request, options) {
  const response = call(request, options)
  assert.equal(response.ok, true, `expected ok response: ${JSON.stringify(response)}`)
  return response.result
}

function fails(request, code, options) {
  const response = call(request, options)
  assert.equal(response.ok, false, `expected failure response: ${JSON.stringify(response)}`)
  assert.equal(response.error.code, code, JSON.stringify(response))
  assert.equal(typeof response.error.message, 'string')
  return response.error
}

function tempDir(t, prefix = 'dsh-agent-fs-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return dir
}

function versionFor(file) {
  const info = statSync(file, { bigint: true })
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

function writeFixture(dir, name, content) {
  const file = join(dir, name)
  writeFileSync(file, content)
  return file
}

function envWithPath(dir) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() !== 'path') env[key] = value
  }
  env.PATH = `${dir}${delimiter}${process.env.PATH ?? process.env.Path ?? ''}`
  return env
}

test('helper is standalone CommonJS that only requires Node built-ins', () => {
  const source = readFileSync(HELPER, 'utf8')
  const required = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((match) => match[1])
  assert.ok(required.length > 0)
  for (const name of required) assert.match(name, /^node:/, `unexpected dependency: ${name}`)
  // The only @deepseek-ai mention is the attribution comment, never an import.
  assert.doesNotMatch(source, /require\(['"]@deepseek-ai\//u)
  assert.doesNotMatch(source, /from ['"]@deepseek-ai\//u)
})

test('protocol: info reports platform, arch and node version', () => {
  const info = ok({ op: 'info' })
  assert.equal(info.platform, process.platform)
  assert.equal(info.arch, process.arch)
  assert.match(info.node, /^v?\d+\.\d+\.\d+/u)
})

test('protocol: one JSON object on stdout and exit 0 for errors', () => {
  const raw = spawnSync(process.execPath, [HELPER], {
    input: Buffer.from(JSON.stringify({ op: 'no-such-op' }), 'utf8').toString('base64'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  })
  assert.equal(raw.status, 0)
  assert.equal(raw.stderr, '')
  assert.equal(raw.stdout.trim().split('\n').length, 1)
  const parsed = JSON.parse(raw.stdout)
  assert.deepEqual(parsed, { ok: false, error: { code: 'FS_IO_ERROR', message: 'unknown op "no-such-op"' } })

  // Garbage stdin, non-object JSON and invalid operation parameters stay JSON errors.
  assert.equal(callRaw(Buffer.from('not json').toString('base64')).error.code, 'FS_IO_ERROR')
  assert.equal(callRaw('').error.code, 'FS_IO_ERROR')
  assert.equal(fails([], 'FS_IO_ERROR').code, 'FS_IO_ERROR')
  assert.equal(fails({ op: 'readText' }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
  assert.equal(fails({ op: 'writeText', path: 'x', content: 5 }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
  assert.equal(fails({ op: 'exec', file: '', args: [] }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
})

test('which finds executables through PATH/PATHEXT and returns null when absent', (t) => {
  const bin = tempDir(t, 'dsh-agent-which-')
  const tool = join(bin, IS_WINDOWS ? 'probe-tool.exe' : 'probe-tool')
  writeFileSync(tool, IS_WINDOWS ? 'binary' : '#!/bin/sh\nexit 0\n')
  if (!IS_WINDOWS) chmodSync(tool, 0o755)

  const env = envWithPath(bin)
  const found = ok({ op: 'which', command: 'probe-tool' }, { env })
  // PATHEXT extensions are returned as spelled in the environment (e.g. .EXE).
  assert.equal(resolvePath(found).toLowerCase(), resolvePath(tool).toLowerCase())
  assert.equal(existsSync(found), true)
  assert.equal(ok({ op: 'which', command: tool }, { env }), resolvePath(tool))

  // Absolute path lookup works without PATH as well.
  assert.equal(ok({ op: 'which', command: process.execPath }, { env }), resolvePath(process.execPath))
  const nodeOnPath = ok({ op: 'which', command: 'node' }, { env })
  assert.ok(nodeOnPath === null || (typeof nodeOnPath === 'string' && resolvePath(nodeOnPath) === nodeOnPath))

  assert.equal(ok({ op: 'which', command: 'dsh-definitely-missing-command-xyz' }, { env }), null)
  assert.equal(ok({ op: 'which', command: '' }, { env }), null)
  assert.equal(ok({ op: 'which', command: join(bin, 'missing-tool') }, { env }), null)

  // POSIX which must reject a file without execute permission.
  if (!IS_WINDOWS) {
    const plain = join(bin, 'plain-file')
    writeFileSync(plain, 'data')
    assert.equal(ok({ op: 'which', command: plain }, { env }), null)
  }
})

test('cacheWrite gunzips and atomically writes a nested cache file', (t) => {
  const dir = tempDir(t)
  const target = join(dir, 'cache', 'nested', 'payload.bin')
  const payload = Buffer.concat([Buffer.from('cached-rg-binary'), Buffer.from([0, 1, 2, 255])])
  const result = ok({ op: 'cacheWrite', path: target, gzipBase64: gzipSync(payload).toString('base64') })
  assert.equal(result.path, resolvePath(target))
  assert.equal(result.bytes, payload.length)
  assert.deepEqual(readFileSync(target), payload)
  assert.deepEqual(readdirSync(join(dir, 'cache', 'nested')), ['payload.bin'])

  const second = Buffer.from('replacement-content')
  const rewritten = ok({ op: 'cacheWrite', path: target, gzipBase64: gzipSync(second).toString('base64') })
  assert.equal(rewritten.bytes, second.length)
  assert.deepEqual(readFileSync(target), second)
  assert.equal(fails({ op: 'cacheWrite', path: target, gzipBase64: 'bm90LWd6aXA=' }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
})

test('exec runs without a shell, captures output and reports exit codes', (t) => {
  const dir = tempDir(t)
  const cwd = realpathSync(dir)
  const script = (source) => [process.execPath, ['-e', source]]

  let [file, args] = script('process.stdout.write(process.cwd()+"|"+process.argv[1])')
  const result = ok({ op: 'exec', file, args: [...args, 'a b'], cwd: dir })
  assert.equal(result.exitCode, 0)
  assert.equal(result.signal, null)
  assert.equal(result.stderr, '')
  assert.ok(realpathSync(result.stdout.split('|')[0]) === cwd)
  assert.equal(result.stdout.split('|')[1], 'a b')
  assert.equal('stdoutTruncated' in result, false)
  assert.equal('stderrTruncated' in result, false)

  // Shell metacharacters stay literal arguments, because there is no shell.
  const [literalFile, literalArgs] = script('process.stdout.write(process.argv.slice(1).join("|"))')
  const literal = ok({
    op: 'exec',
    file: literalFile,
    args: [...literalArgs, '$(echo hi)', 'a && b', '"quoted"'],
    cwd: dir,
  })
  assert.equal(literal.stdout, '$(echo hi)|a && b|"quoted"')

  const [exitFile, exitArgs] = script('process.stderr.write("err-text"); process.stdout.write("out-text"); process.exit(7)')
  const failed = ok({ op: 'exec', file: exitFile, args: exitArgs, cwd: dir })
  assert.equal(failed.exitCode, 7)
  assert.equal(failed.signal, null)
  assert.equal(failed.stdout, 'out-text')
  assert.equal(failed.stderr, 'err-text')

  // A missing binary and a missing working directory are reported as errors.
  assert.equal(fails({ op: 'exec', file: join(dir, 'no-such-binary'), args: [], cwd: dir }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')
  assert.equal(fails({ op: 'exec', file: 'echo hi', args: [], cwd: dir }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')
  assert.equal(fails({ op: 'exec', file: process.execPath, args: ['-e', ''], cwd: join(dir, 'missing') }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')
})

test('exec truncates each stream to maxOutputBytes and marks it', (t) => {
  const dir = tempDir(t)
  const [file, args] = [process.execPath, ['-e', 'process.stdout.write("a".repeat(5000)); process.stderr.write("b".repeat(5000))']]
  const capped = ok({ op: 'exec', file, args, cwd: dir, maxOutputBytes: 64 })
  assert.equal(capped.stdout, 'a'.repeat(64))
  assert.equal(capped.stderr, 'b'.repeat(64))
  assert.equal(capped.stdoutTruncated, true)
  assert.equal(capped.stderrTruncated, true)
  assert.equal(capped.exitCode, 0)

  const small = ok({ op: 'exec', file, args: ['-e', 'process.stdout.write("abc")'], cwd: dir, maxOutputBytes: 64 })
  assert.equal(small.stdout, 'abc')
  assert.equal('stdoutTruncated' in small, false)
  assert.equal('stderrTruncated' in small, false)
})

test('exec kills the child on timeout and marks the result', (t) => {
  const dir = tempDir(t)
  const started = Date.now()
  const result = ok(
    { op: 'exec', file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: dir, timeoutMs: 250 },
    { timeout: 20000 },
  )
  assert.equal(result.timedOut, true)
  assert.notEqual(result.exitCode, 0)
  assert.ok(Date.now() - started < 15000, 'timed-out child should not keep the helper alive')
})

test('resolve handles existing, relative and missing paths', (t) => {
  const dir = tempDir(t)
  mkdirSync(join(dir, 'sub'))
  const file = writeFixture(dir, 'sub/file.txt', 'hello\n')

  const existing = ok({ op: 'resolve', path: file })
  assert.deepEqual(existing, { display: resolvePath(file), real: realpathSync(file) })

  const relative = ok({ op: 'resolve', path: join('sub', 'file.txt'), cwd: dir })
  assert.equal(relative.display, resolvePath(dir, 'sub', 'file.txt'))
  assert.equal(relative.real, realpathSync(file))

  const missingNested = ok({ op: 'resolve', path: join(dir, 'sub', 'missing', 'deep.txt') })
  assert.equal(missingNested.display, resolvePath(dir, 'sub', 'missing', 'deep.txt'))
  assert.equal(missingNested.real, join(realpathSync(join(dir, 'sub')), 'missing', 'deep.txt'))

  const missingChain = ok({ op: 'resolve', path: join(dir, 'newA', 'newB', 'f.txt') })
  assert.equal(missingChain.real, join(realpathSync(dir), 'newA', 'newB', 'f.txt'))

  const empty = fails({ op: 'resolve', path: '   ' }, 'FS_NOT_FOUND')
  assert.match(empty.message, /non-empty string/u)
  // A path that traverses through a regular file cannot be resolved.
  assert.equal(fails({ op: 'resolve', path: join(file, 'child.txt') }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')
})

test('stat and lstat report versions and types or null', (t) => {
  const dir = tempDir(t)
  const file = writeFixture(dir, 'data.txt', '0123456789')
  mkdirSync(join(dir, 'sub'))

  const stat = ok({ op: 'stat', path: file })
  assert.equal(stat.version, versionFor(file))
  assert.equal(stat.type, 'file')
  assert.equal(stat.size, 10)
  assert.deepEqual(Object.keys(stat).sort(), ['size', 'type', 'version'])

  const dirStat = ok({ op: 'stat', path: join(dir, 'sub') })
  assert.equal(dirStat.type, 'directory')
  assert.equal(ok({ op: 'stat', path: join(dir, 'missing') }), null)

  const lstat = ok({ op: 'lstat', path: 'data.txt', cwd: dir })
  assert.equal(lstat.version, stat.version)
  assert.equal(lstat.type, 'file')
  assert.equal(ok({ op: 'lstat', path: join(dir, 'sub') }).type, 'directory')
  assert.equal(ok({ op: 'lstat', path: join(dir, 'missing'), cwd: dir }), null)
  assert.equal(fails({ op: 'lstat', path: '' }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')

  // lstat reports a symlink, while stat follows it. Creating symlinks may need
  // privileges on Windows; skip only that assertion when the host refuses.
  const link = join(dir, 'link.txt')
  let linked = false
  try {
    symlinkSync(file, link, 'file')
    linked = true
  } catch {}
  if (linked) {
    assert.equal(ok({ op: 'lstat', path: link }).type, 'symlink')
    assert.equal(ok({ op: 'stat', path: link }).type, 'file')
  }
})

test('list returns sorted children with display, real and info', (t) => {
  const dir = tempDir(t)
  writeFixture(dir, 'b.txt', 'bb')
  writeFixture(dir, 'a.txt', 'a')
  mkdirSync(join(dir, 'sub'))
  writeFixture(join(dir, 'sub'), 'inner.txt', 'inner')

  const entries = ok({ op: 'list', path: dir, display: dir })
  const names = entries.map((entry) => entry.name)
  assert.deepEqual(names, ['a.txt', 'b.txt', 'sub'])
  assert.deepEqual(names, [...names].sort((left, right) => left.localeCompare(right)))

  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry]))
  assert.equal(byName['a.txt'].display, join(dir, 'a.txt'))
  assert.equal(byName['a.txt'].real, realpathSync(join(dir, 'a.txt')))
  assert.equal(byName['a.txt'].info.type, 'file')
  assert.equal(byName['a.txt'].info.size, 1)
  assert.equal(byName['a.txt'].info.version, versionFor(join(dir, 'a.txt')))
  assert.equal(byName['sub'].info.type, 'directory')
  assert.equal(byName['sub'].real, realpathSync(join(dir, 'sub')))

  assert.equal(fails({ op: 'list', path: join(dir, 'a.txt'), display: join(dir, 'a.txt') }, 'FS_NOT_DIRECTORY').code, 'FS_NOT_DIRECTORY')
  const missing = fails({ op: 'list', path: join(dir, 'nope'), display: join(dir, 'nope') }, 'FS_NOT_FOUND')
  assert.match(missing.message, /not found/u)
})

test('readText decodes UTF-8, samples NUL and rejects binary or invalid text', (t) => {
  const dir = tempDir(t)
  const unicode = writeFixture(dir, 'unicode.txt', 'héllo 世界\n🚀\n')
  assert.equal(ok({ op: 'readText', path: unicode, display: unicode }), 'héllo 世界\n🚀\n')

  // TextDecoder drops a leading BOM, matching DSH's read semantics.
  const bom = writeFixture(dir, 'bom.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello')]))
  assert.equal(ok({ op: 'readText', path: bom, display: bom }), 'hello')

  const nulEarly = writeFixture(dir, 'nul-early.bin', Buffer.from('abc\0def'))
  const binary = fails({ op: 'readText', path: nulEarly, display: nulEarly }, 'FS_NOT_TEXT')
  assert.match(binary.message, /binary file/u)

  // A read only samples the first 8192 bytes for NUL; later NULs are text.
  const nulLate = writeFixture(dir, 'nul-late.txt', Buffer.concat([Buffer.from('a'.repeat(9000)), Buffer.from([0]), Buffer.from('b')]))
  const lateText = ok({ op: 'readText', path: nulLate, display: nulLate })
  assert.equal(lateText.length, 9002)
  assert.equal(lateText.charCodeAt(9000), 0)

  const invalid = writeFixture(dir, 'invalid.bin', Buffer.from([0xc3, 0x28]))
  const invalidText = fails({ op: 'readText', path: invalid, display: invalid }, 'FS_NOT_TEXT')
  assert.match(invalidText.message, /invalid UTF-8/u)

  assert.equal(fails({ op: 'readText', path: join(dir, 'missing'), display: join(dir, 'missing') }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')
  assert.equal(fails({ op: 'readText', path: dir, display: dir }, 'FS_NOT_REGULAR_FILE').code, 'FS_NOT_REGULAR_FILE')
})

test('readBytes returns base64 bytes and enforces maxBytes', (t) => {
  const dir = tempDir(t)
  const payload = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255])
  const file = writeFixture(dir, 'bytes.bin', payload)

  const read = ok({ op: 'readBytes', path: file, display: file, maxBytes: 100 })
  assert.equal(read.bytes, payload.length)
  assert.equal(read.dataBase64, payload.toString('base64'))
  assert.deepEqual(Buffer.from(read.dataBase64, 'base64'), payload)

  const exact = ok({ op: 'readBytes', path: file, display: file, maxBytes: payload.length })
  assert.equal(exact.bytes, payload.length)

  const tooLarge = fails({ op: 'readBytes', path: file, display: file, maxBytes: payload.length - 1 }, 'FS_TOO_LARGE')
  assert.match(tooLarge.message, /exceeds the \d+-byte limit/u)
  assert.equal(fails({ op: 'readBytes', path: join(dir, 'missing'), display: join(dir, 'missing'), maxBytes: 10 }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')
  assert.equal(fails({ op: 'readBytes', path: file, display: file, maxBytes: -1 }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
})

test('readByteRange reads bounded windows and clamps at EOF', (t) => {
  const dir = tempDir(t)
  const payload = Buffer.from('0123456789abcdef')
  const file = writeFixture(dir, 'range.bin', payload)

  const middle = ok({ op: 'readByteRange', path: file, display: file, offset: 3, length: 5 })
  assert.equal(Buffer.from(middle.dataBase64, 'base64').toString(), '34567')

  const tail = ok({ op: 'readByteRange', path: file, display: file, offset: 12, length: 50 })
  assert.equal(Buffer.from(tail.dataBase64, 'base64').toString(), 'cdef')

  assert.equal(ok({ op: 'readByteRange', path: file, display: file, offset: 4, length: 0 }).dataBase64, '')
  assert.equal(ok({ op: 'readByteRange', path: file, display: file, offset: 99, length: 5 }).dataBase64, '')
  assert.equal(fails({ op: 'readByteRange', path: file, display: file, offset: -1, length: 2 }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
  assert.equal(fails({ op: 'readByteRange', path: join(dir, 'missing'), display: join(dir, 'missing'), offset: 0, length: 1 }, 'FS_NOT_FOUND').code, 'FS_NOT_FOUND')
})

test('writeText creates and updates, returning an LF-normalized basis', (t) => {
  const dir = tempDir(t)
  const target = join(dir, 'note.txt')

  const created = ok({
    op: 'writeText',
    path: target,
    display: target,
    content: 'one\ntwo\n',
    expected: { kind: 'createIfAbsent' },
  })
  assert.equal(created.operation, 'create')
  assert.equal(created.before, null)
  assert.equal(created.version, versionFor(target))
  assert.equal(readFileSync(target, 'utf8'), 'one\ntwo\n')
  assert.deepEqual(readdirSync(dir), ['note.txt'])

  // Updating an existing CRLF file returns the LF-normalized previous text,
  // while the new content is written exactly as passed (raw CRLF included).
  writeFileSync(target, 'old\r\nline\r\n')
  const updated = ok({
    op: 'writeText',
    path: target,
    display: target,
    content: 'A\r\nB\r\n',
    expected: { kind: 'replaceIfVersion', version: versionFor(target) },
  })
  assert.equal(updated.operation, 'update')
  assert.equal(updated.before, 'old\nline\n')
  assert.equal(updated.version, versionFor(target))
  assert.equal(readFileSync(target, 'utf8'), 'A\r\nB\r\n')
  assert.deepEqual(readdirSync(dir), ['note.txt'])

  // Unconditional overwrite (no expected) writes LF text verbatim.
  const plain = ok({ op: 'writeText', path: target, display: target, content: 'new\nline\n' })
  assert.equal(plain.operation, 'update')
  assert.equal(plain.before, 'A\nB\n')
  assert.equal(readFileSync(target, 'utf8'), 'new\nline\n')
})

test('writeText enforces write intents and the basis bound', (t) => {
  const dir = tempDir(t)
  const target = join(dir, 'guarded.txt')

  assert.equal(
    fails({ op: 'writeText', path: target, display: target, content: 'x', expected: { kind: 'replaceIfVersion', version: '0:0:0:0:0' } }, 'FS_STALE_VERSION').code,
    'FS_STALE_VERSION',
  )
  assert.equal(existsSync(target), false)

  writeFileSync(target, 'keep\n')
  const existing = fails({ op: 'writeText', path: target, display: target, content: 'x', expected: { kind: 'createIfAbsent' } }, 'FS_NOT_OBSERVED')
  assert.match(existing.message, /cannot overwrite existing/u)
  assert.equal(readFileSync(target, 'utf8'), 'keep\n')

  const stale = fails({ op: 'writeText', path: target, display: target, content: 'x', expected: { kind: 'replaceIfVersion', version: '0:0:0:0:0' } }, 'FS_STALE_VERSION')
  assert.match(stale.message, /file changed since it was read/u)
  assert.equal(readFileSync(target, 'utf8'), 'keep\n')

  // A basis bound excludes the previous text when either side reaches it.
  const big = 'x'.repeat(100)
  writeFileSync(target, big)
  const bounded = ok({ op: 'writeText', path: target, display: target, content: 'y', basisMaxBytes: 10 })
  assert.equal(bounded.before, null)
  assert.equal(readFileSync(target, 'utf8'), 'y')

  // A binary previous file costs only the optional basis, not the write.
  writeFileSync(target, Buffer.from([0, 1, 2, 3]))
  const binaryBasis = ok({ op: 'writeText', path: target, display: target, content: 'text\n' })
  assert.equal(binaryBasis.before, null)
  assert.equal(readFileSync(target, 'utf8'), 'text\n')

  // Missing or non-regular targets keep the DSH error codes.
  const dirTarget = join(dir, 'a-directory')
  mkdirSync(dirTarget)
  assert.equal(fails({ op: 'writeText', path: dirTarget, display: dirTarget, content: 'x' }, 'FS_NOT_REGULAR_FILE').code, 'FS_NOT_REGULAR_FILE')
})

test('writeBytes writes binary content and guards expectations', (t) => {
  const dir = tempDir(t)
  const target = join(dir, 'blob.bin')
  const first = Buffer.from([0, 1, 2, 250, 255])
  const second = Buffer.from([9, 8, 7])

  const created = ok({
    op: 'writeBytes',
    path: target,
    display: target,
    contentBase64: first.toString('base64'),
    expected: { kind: 'createIfAbsent' },
  })
  assert.equal(created.operation, 'create')
  assert.equal(created.version, versionFor(target))
  assert.equal('before' in created, false)
  assert.deepEqual(readFileSync(target), first)

  const updated = ok({
    op: 'writeBytes',
    path: target,
    display: target,
    contentBase64: second.toString('base64'),
    expected: { kind: 'replaceIfVersion', version: created.version },
  })
  assert.equal(updated.operation, 'update')
  assert.deepEqual(readFileSync(target), second)

  const stale = fails({
    op: 'writeBytes',
    path: target,
    display: target,
    contentBase64: first.toString('base64'),
    expected: { kind: 'replaceIfVersion', version: created.version },
  }, 'FS_STALE_VERSION')
  assert.match(stale.message, /file changed since it was read/u)
  assert.deepEqual(readFileSync(target), second)

  assert.equal(fails({
    op: 'writeBytes',
    path: target,
    display: target,
    contentBase64: first.toString('base64'),
    expected: { kind: 'createIfAbsent' },
  }, 'FS_NOT_OBSERVED').code, 'FS_NOT_OBSERVED')
  assert.equal(fails({ op: 'writeBytes', path: target, display: target, contentBase64: 5 }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
})

test('editText matches literal text on LF and preserves the CRLF style', (t) => {
  const dir = tempDir(t)
  const lf = writeFixture(dir, 'lf.txt', 'alpha\nbeta\ngamma\n')
  const lfBefore = versionFor(lf)
  const edited = ok({
    op: 'editText',
    path: lf,
    display: lf,
    expected: lfBefore,
    edit: { oldString: 'beta', newString: 'BETA', replaceAll: false },
  })
  assert.equal(edited.before, 'alpha\nbeta\ngamma\n')
  assert.equal(edited.after, 'alpha\nBETA\ngamma\n')
  assert.equal(edited.version, versionFor(lf))
  assert.equal(readFileSync(lf, 'utf8'), 'alpha\nBETA\ngamma\n')

  const crlf = writeFixture(dir, 'crlf.txt', 'alpha\r\nbeta\r\ngamma\r\n')
  const crlfEdit = ok({
    op: 'editText',
    path: crlf,
    display: crlf,
    expected: versionFor(crlf),
    edit: { oldString: 'beta\ngamma', newString: 'BETA\nGAMMA', replaceAll: false },
  })
  assert.equal(crlfEdit.before, 'alpha\nbeta\ngamma\n')
  assert.equal(crlfEdit.after, 'alpha\nBETA\nGAMMA\n')
  assert.equal(readFileSync(crlf, 'utf8'), 'alpha\r\nBETA\r\nGAMMA\r\n')

  // A CRLF newString is normalized onto the file's LF style.
  const lfMixed = writeFixture(dir, 'mixed.txt', 'one\ntwo\n')
  const mixed = ok({
    op: 'editText',
    path: lfMixed,
    display: lfMixed,
    edit: { oldString: 'one', newString: 'ONE\r\n1', replaceAll: false },
  })
  assert.equal(mixed.after, 'ONE\n1\ntwo\n')
  assert.equal(readFileSync(lfMixed, 'utf8'), 'ONE\n1\ntwo\n')

  // Unicode content round-trips through the literal edit.
  const unicode = writeFixture(dir, 'unicode.txt', 'α β γ\n')
  const unicodeEdit = ok({
    op: 'editText',
    path: unicode,
    display: unicode,
    edit: { oldString: 'β', newString: '🚀', replaceAll: false },
  })
  assert.equal(unicodeEdit.after, 'α 🚀 γ\n')
  assert.equal(readFileSync(unicode, 'utf8'), 'α 🚀 γ\n')
})

test('editText applies replaceAll and the DSH match diagnostics', (t) => {
  const dir = tempDir(t)
  const file = writeFixture(dir, 'repeat.txt', 'x x x\n')

  const ambiguous = fails({
    op: 'editText',
    path: file,
    display: file,
    edit: { oldString: 'x', newString: 'y', replaceAll: false },
  }, 'FS_AMBIGUOUS_EDIT')
  assert.match(ambiguous.message, /matched 3 times/u)
  assert.equal(readFileSync(file, 'utf8'), 'x x x\n')

  const all = ok({
    op: 'editText',
    path: file,
    display: file,
    edit: { oldString: 'x', newString: 'y', replaceAll: true },
  })
  assert.equal(all.after, 'y y y\n')
  assert.equal(readFileSync(file, 'utf8'), 'y y y\n')

  const notFound = fails({
    op: 'editText',
    path: file,
    display: file,
    edit: { oldString: 'absent', newString: 'z', replaceAll: false },
  }, 'FS_EDIT_NOT_FOUND')
  assert.match(notFound.message, /was not found/u)

  assert.equal(fails({
    op: 'editText',
    path: file,
    display: file,
    edit: { oldString: '', newString: 'z', replaceAll: false },
  }, 'FS_EDIT_NOT_FOUND').code, 'FS_EDIT_NOT_FOUND')
})

test('editText rejects stale versions, missing, binary and invalid files', (t) => {
  const dir = tempDir(t)
  const file = writeFixture(dir, 'target.txt', 'hello world\n')
  const before = versionFor(file)

  const stale = fails({
    op: 'editText',
    path: file,
    display: file,
    expected: '0:0:0:0:0',
    edit: { oldString: 'hello', newString: 'bye', replaceAll: false },
  }, 'FS_STALE_VERSION')
  assert.match(stale.message, /file changed since it was read/u)
  assert.equal(readFileSync(file, 'utf8'), 'hello world\n')

  assert.equal(fails({
    op: 'editText',
    path: join(dir, 'missing.txt'),
    display: join(dir, 'missing.txt'),
    edit: { oldString: 'a', newString: 'b', replaceAll: false },
  }, 'FS_STALE_VERSION').code, 'FS_STALE_VERSION')

  assert.equal(fails({
    op: 'editText',
    path: dir,
    display: dir,
    edit: { oldString: 'a', newString: 'b', replaceAll: false },
  }, 'FS_NOT_REGULAR_FILE').code, 'FS_NOT_REGULAR_FILE')

  const binary = writeFixture(dir, 'binary.bin', Buffer.from('abc\0def'))
  const binaryFailure = fails({
    op: 'editText',
    path: binary,
    display: binary,
    edit: { oldString: 'a', newString: 'b', replaceAll: false },
  }, 'FS_NOT_TEXT')
  assert.match(binaryFailure.message, /binary file/u)

  // Edits reject any NUL, even past the 8192-byte read sample.
  const lateNul = writeFixture(dir, 'late-nul.txt', Buffer.concat([Buffer.from('a'.repeat(9000)), Buffer.from([0])]))
  assert.equal(fails({
    op: 'editText',
    path: lateNul,
    display: lateNul,
    edit: { oldString: 'aaa', newString: 'bbb', replaceAll: false },
  }, 'FS_NOT_TEXT').code, 'FS_NOT_TEXT')

  const invalid = writeFixture(dir, 'invalid.bin', Buffer.from([0xc3, 0x28]))
  assert.equal(fails({
    op: 'editText',
    path: invalid,
    display: invalid,
    edit: { oldString: 'a', newString: 'b', replaceAll: false },
  }, 'FS_NOT_TEXT').code, 'FS_NOT_TEXT')

  // A successful edit re-checks the loaded version right before publication.
  const edited = ok({
    op: 'editText',
    path: file,
    display: file,
    expected: before,
    edit: { oldString: 'hello', newString: 'HELLO', replaceAll: false },
  })
  assert.equal(edited.after, 'HELLO world\n')
})

test('patchText applies hunks with context, insertion and EOF semantics', (t) => {
  const dir = tempDir(t)

  // Basic replacement on LF text.
  const basic = writeFixture(dir, 'basic.txt', 'a\nb\nc\n')
  const basicPatch = ok({
    op: 'patchText',
    path: basic,
    display: basic,
    hunks: [{ lineNumber: 1, oldLines: ['b'], newLines: ['B'], isEndOfFile: false }],
  })
  assert.equal(basicPatch.before, 'a\nb\nc\n')
  assert.equal(basicPatch.after, 'a\nB\nc\n')
  assert.equal(basicPatch.version, versionFor(basic))
  assert.equal(readFileSync(basic, 'utf8'), 'a\nB\nc\n')

  // CRLF files match on LF-normalized text and are written back as CRLF.
  const crlf = writeFixture(dir, 'crlf.txt', 'a\r\nb\r\nc\r\n')
  const crlfPatch = ok({
    op: 'patchText',
    path: crlf,
    display: crlf,
    hunks: [{ lineNumber: 1, oldLines: ['b'], newLines: ['B'], isEndOfFile: false }],
  })
  assert.equal(crlfPatch.before, 'a\nb\nc\n')
  assert.equal(crlfPatch.after, 'a\nB\nc\n')
  assert.equal(readFileSync(crlf, 'utf8'), 'a\r\nB\r\nc\r\n')

  // `@@ context` anchors the search before oldLines.
  const anchored = writeFixture(dir, 'anchored.txt', 'one\ntwo\nthree\n')
  const anchoredPatch = ok({
    op: 'patchText',
    path: anchored,
    display: anchored,
    hunks: [{ lineNumber: 2, context: 'one', oldLines: ['two'], newLines: ['TWO'], isEndOfFile: false }],
  })
  assert.equal(anchoredPatch.after, 'one\nTWO\nthree\n')

  // An empty oldLines insertion appends at the end of the text.
  const inserted = writeFixture(dir, 'insert.txt', 'a\nb\n')
  const insertPatch = ok({
    op: 'patchText',
    path: inserted,
    display: inserted,
    hunks: [{ lineNumber: 1, oldLines: [], newLines: ['tail'], isEndOfFile: false }],
  })
  assert.equal(insertPatch.after, 'a\nb\ntail\n')
  assert.equal(readFileSync(inserted, 'utf8'), 'a\nb\ntail\n')

  // Multiple hunks search sequentially, and unmatched whitespace is tolerated
  // by the later match passes.
  const multi = writeFixture(dir, 'multi.txt', 'a\n  b  \nc\nd\n')
  const multiPatch = ok({
    op: 'patchText',
    path: multi,
    display: multi,
    hunks: [
      { lineNumber: 1, oldLines: ['b'], newLines: ['B'], isEndOfFile: false },
      { lineNumber: 4, oldLines: ['d'], newLines: ['D'], isEndOfFile: false },
    ],
  })
  assert.equal(multiPatch.after, 'a\nB\nc\nD\n')
  assert.equal(readFileSync(multi, 'utf8'), 'a\nB\nc\nD\n')

  // EOF hunks only match the tail, and an unterminated file gains a final LF.
  const eofFile = writeFixture(dir, 'eof.txt', 'a\nb')
  const eofPatch = ok({
    op: 'patchText',
    path: eofFile,
    display: eofFile,
    hunks: [{ lineNumber: 1, oldLines: ['b', ''], newLines: ['B', ''], isEndOfFile: true }],
  })
  assert.equal(eofPatch.after, 'a\nB\n')
  assert.equal(readFileSync(eofFile, 'utf8'), 'a\nB\n')

  // Without an EOF marker, the trailing-empty-line sentinel is retried once.
  const sentinel = writeFixture(dir, 'sentinel.txt', 'a\nb')
  const sentinelPatch = ok({
    op: 'patchText',
    path: sentinel,
    display: sentinel,
    hunks: [{ lineNumber: 1, oldLines: ['b', ''], newLines: ['B', ''], isEndOfFile: false }],
  })
  assert.equal(sentinelPatch.after, 'a\nB\n')
  assert.equal(readFileSync(sentinel, 'utf8'), 'a\nB\n')
})

test('patchText reports mismatch locations and enforces guards', (t) => {
  const dir = tempDir(t)
  const file = writeFixture(dir, 'guard.txt', 'a\nb\n')

  const mismatch = fails({
    op: 'patchText',
    path: file,
    display: file,
    hunks: [{ lineNumber: 7, oldLines: ['zzz'], newLines: ['Z'], isEndOfFile: false }],
  }, 'FS_PATCH_MISMATCH')
  assert.match(mismatch.message, /hunk at patch line 7 \(oldLines\) does not match/u)
  assert.match(mismatch.message, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')))
  assert.equal(readFileSync(file, 'utf8'), 'a\nb\n')

  const contextMismatch = fails({
    op: 'patchText',
    path: file,
    display: file,
    hunks: [{ lineNumber: 3, context: 'nope', oldLines: ['a'], newLines: ['A'], isEndOfFile: false }],
  }, 'FS_PATCH_MISMATCH')
  assert.match(contextMismatch.message, /hunk at patch line 3 \(context\)/u)

  const stale = fails({
    op: 'patchText',
    path: file,
    display: file,
    expected: '0:0:0:0:0',
    hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['A'], isEndOfFile: false }],
  }, 'FS_STALE_VERSION')
  assert.match(stale.message, /file changed since it was read/u)

  const expected = versionFor(file)
  const applied = ok({
    op: 'patchText',
    path: file,
    display: file,
    expected,
    hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['A'], isEndOfFile: false }],
  })
  assert.equal(applied.before, 'a\nb\n')
  assert.equal(applied.after, 'A\nb\n')

  assert.equal(fails({
    op: 'patchText',
    path: join(dir, 'missing.txt'),
    display: join(dir, 'missing.txt'),
    hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['A'], isEndOfFile: false }],
  }, 'FS_STALE_VERSION').code, 'FS_STALE_VERSION')

  const binary = writeFixture(dir, 'binary.bin', Buffer.from('a\0b'))
  assert.equal(fails({
    op: 'patchText',
    path: binary,
    display: binary,
    hunks: [{ lineNumber: 1, oldLines: ['a'], newLines: ['A'], isEndOfFile: false }],
  }, 'FS_NOT_TEXT').code, 'FS_NOT_TEXT')

  // A hunk placed after an unterminated trailing line only matches at EOF.
  assert.equal(fails({
    op: 'patchText',
    path: file,
    display: file,
    hunks: [{ lineNumber: 1, oldLines: ['A'], newLines: ['X'], isEndOfFile: true }],
  }, 'FS_PATCH_MISMATCH').code, 'FS_PATCH_MISMATCH')

  assert.equal(fails({
    op: 'patchText',
    path: file,
    display: file,
    hunks: 'not-an-array',
  }, 'FS_IO_ERROR').code, 'FS_IO_ERROR')
})

test('deleteFile removes a regular file and returns its basis', (t) => {
  const dir = tempDir(t)
  const file = writeFixture(dir, 'delete-me.txt', 'a\r\nb\r\n')

  const deleted = ok({ op: 'deleteFile', path: file, display: file, expected: versionFor(file) })
  assert.equal(deleted.before, 'a\nb\n')
  assert.equal(existsSync(file), false)
  assert.deepEqual(readdirSync(dir), [])

  const write = writeFixture(dir, 'stale.txt', 'keep\n')
  const stale = fails({ op: 'deleteFile', path: write, display: write, expected: '0:0:0:0:0' }, 'FS_STALE_VERSION')
  assert.match(stale.message, /cannot delete/u)
  assert.equal(readFileSync(write, 'utf8'), 'keep\n')

  const missing = fails({ op: 'deleteFile', path: join(dir, 'missing.txt'), display: join(dir, 'missing.txt') }, 'FS_STALE_VERSION')
  assert.match(missing.message, /file changed since it was read/u)

  const dirPath = join(dir, 'folder')
  mkdirSync(dirPath)
  assert.equal(fails({ op: 'deleteFile', path: dirPath, display: dirPath }, 'FS_NOT_REGULAR_FILE').code, 'FS_NOT_REGULAR_FILE')

  // Binary and over-bound files delete with a null basis.
  const binary = writeFixture(dir, 'binary.bin', Buffer.from([0, 1, 2, 3]))
  assert.equal(ok({ op: 'deleteFile', path: binary, display: binary }).before, null)
  assert.equal(existsSync(binary), false)

  const bounded = writeFixture(dir, 'bounded.txt', '0123456789\n')
  assert.equal(ok({ op: 'deleteFile', path: bounded, display: bounded, basisMaxBytes: 5 }).before, null)
  assert.equal(existsSync(bounded), false)
})

test('moveFile moves a file, applies hunks and preserves CRLF style', (t) => {
  const dir = tempDir(t)
  const source = writeFixture(dir, 'source.txt', 'a\nb\n')
  const destination = join(dir, 'destination.txt')

  const plain = ok({ op: 'moveFile', source: { path: source, display: source }, destination: { path: destination, display: destination } })
  assert.equal(plain.sourceBefore, 'a\nb\n')
  assert.equal(plain.sourceDeleted, true)
  assert.equal('sourceFailure' in plain, false)
  assert.equal(plain.destination.operation, 'create')
  assert.equal(plain.destination.before, null)
  assert.equal(plain.destination.after, 'a\nb\n')
  assert.equal(plain.destination.version, versionFor(destination))
  assert.equal(readFileSync(destination, 'utf8'), 'a\nb\n')
  assert.equal(existsSync(source), false)

  // Move with hunks: CRLF source style, existing destination update guarded by
  // expectedSource/expectedDestination.
  const crlfSource = writeFixture(dir, 'crlf-source.txt', 'a\r\nb\r\n')
  const existingDest = writeFixture(dir, 'existing-dest.txt', 'old\r\n')
  const moved = ok({
    op: 'moveFile',
    source: { path: crlfSource, display: crlfSource },
    destination: { path: existingDest, display: existingDest },
    expectedSource: versionFor(crlfSource),
    expectedDestination: { kind: 'replaceIfVersion', version: versionFor(existingDest) },
    hunks: [{ lineNumber: 1, oldLines: ['b'], newLines: ['B'], isEndOfFile: false }],
  })
  assert.equal(moved.sourceBefore, 'a\nb\n')
  assert.equal(moved.sourceDeleted, true)
  assert.equal('sourceFailure' in moved, false)
  assert.equal(moved.destination.operation, 'update')
  assert.equal(moved.destination.before, 'old\n')
  assert.equal(moved.destination.after, 'a\nB\n')
  assert.equal(moved.destination.version, versionFor(existingDest))
  assert.equal(readFileSync(existingDest, 'utf8'), 'a\r\nB\r\n')
  assert.equal(existsSync(crlfSource), false)

  // Create destination with a createIfAbsent intent.
  const freshSource = writeFixture(dir, 'fresh-source.txt', 'fresh\n')
  const freshDest = join(dir, 'fresh-dest.txt')
  const created = ok({
    op: 'moveFile',
    source: { path: freshSource, display: freshSource },
    destination: { path: freshDest, display: freshDest },
    expectedSource: versionFor(freshSource),
    expectedDestination: { kind: 'createIfAbsent' },
  })
  assert.equal(created.destination.operation, 'create')
  assert.equal(created.destination.before, null)
  assert.equal(created.destination.after, 'fresh\n')
  assert.equal(readFileSync(freshDest, 'utf8'), 'fresh\n')
  assert.equal(existsSync(freshSource), false)
})

test('moveFile enforces same-target, destination and bound guards', (t) => {
  const dir = tempDir(t)
  mkdirSync(join(dir, 'sub'))
  const source = writeFixture(dir, 'same.txt', 'content\n')

  const same = fails({
    op: 'moveFile',
    source: { path: source, display: source },
    destination: { path: source, display: source },
  }, 'FS_SAME_TARGET')
  assert.match(same.message, /cannot move .* to itself/u)
  assert.equal(existsSync(source), true)

  // An alias through `..` resolves to the same target.
  const alias = fails({
    op: 'moveFile',
    source: { path: source, display: source },
    destination: { path: join(dir, 'sub', '..', 'same.txt'), display: join(dir, 'sub', '..', 'same.txt') },
  }, 'FS_SAME_TARGET')
  assert.match(alias.message, /to itself/u)

  if (IS_WINDOWS) {
    const caseAlias = fails({
      op: 'moveFile',
      source: { path: source, display: source },
      destination: { path: join(dir.toUpperCase(), 'SAME.TXT'), display: join(dir.toUpperCase(), 'SAME.TXT') },
    }, 'FS_SAME_TARGET')
    assert.match(caseAlias.message, /to itself/u)
  }

  // Existing destination directory is not a regular file.
  const destDir = join(dir, 'dest-dir')
  mkdirSync(destDir)
  assert.equal(fails({
    op: 'moveFile',
    source: { path: source, display: source },
    destination: { path: destDir, display: destDir },
  }, 'FS_NOT_REGULAR_FILE').code, 'FS_NOT_REGULAR_FILE')
  assert.equal(existsSync(source), true)

  // Guarded creation refuses an existing destination and leaves both sides alone.
  const existingDest = writeFixture(dir, 'occupied.txt', 'occupied\n')
  assert.equal(fails({
    op: 'moveFile',
    source: { path: source, display: source },
    destination: { path: existingDest, display: existingDest },
    expectedDestination: { kind: 'createIfAbsent' },
  }, 'FS_NOT_OBSERVED').code, 'FS_NOT_OBSERVED')
  assert.equal(readFileSync(source, 'utf8'), 'content\n')
  assert.equal(readFileSync(existingDest, 'utf8'), 'occupied\n')

  // Stale destination version and stale source version both fail before moving.
  assert.equal(fails({
    op: 'moveFile',
    source: { path: source, display: source },
    destination: { path: existingDest, display: existingDest },
    expectedDestination: { kind: 'replaceIfVersion', version: '0:0:0:0:0' },
  }, 'FS_STALE_VERSION').code, 'FS_STALE_VERSION')
  const staleSource = fails({
    op: 'moveFile',
    source: { path: source, display: source },
    destination: { path: join(dir, 'new-place.txt'), display: join(dir, 'new-place.txt') },
    expectedSource: '0:0:0:0:0',
  }, 'FS_STALE_VERSION')
  assert.match(staleSource.message, /cannot move .*file changed since it was read/u)
  assert.equal(existsSync(source), true)
  assert.equal(existsSync(join(dir, 'new-place.txt')), false)

  // Binary source text fails the text load, keeping both sides untouched.
  const binary = writeFixture(dir, 'binary-source.bin', Buffer.from([0, 1, 2]))
  assert.equal(fails({
    op: 'moveFile',
    source: { path: binary, display: binary },
    destination: { path: join(dir, 'binary-dest.bin'), display: join(dir, 'binary-dest.bin') },
  }, 'FS_NOT_TEXT').code, 'FS_NOT_TEXT')
  assert.equal(existsSync(binary), true)
  assert.equal(existsSync(join(dir, 'binary-dest.bin')), false)

  // The basis bound applies to both the sourceBefore and the destination before.
  const bigSource = writeFixture(dir, 'big-source.txt', '0123456789\n')
  const bigDest = writeFixture(dir, 'big-dest.txt', 'aaaaaaaaaa\n')
  const bounded = ok({
    op: 'moveFile',
    source: { path: bigSource, display: bigSource },
    destination: { path: bigDest, display: bigDest },
    basisMaxBytes: 10,
  })
  assert.equal(bounded.sourceBefore, null)
  assert.equal(bounded.destination.before, null)
  assert.equal(bounded.destination.after, '0123456789\n')
  assert.equal(readFileSync(bigDest, 'utf8'), '0123456789\n')
  assert.equal(existsSync(bigSource), false)
})

test('sandbox policy: workspace-write allows roots and denies everything else', (t) => {
  const root = tempDir(t, 'dsh-agent-root-')
  const extra = tempDir(t, 'dsh-agent-extra-')
  const outside = tempDir(t, 'dsh-agent-outside-')
  const policy = { mode: 'workspace-write', workspaceRoot: root, additionalWritableRoots: [extra] }

  const inside = join(root, 'inside.txt')
  const insideResult = ok({ op: 'writeText', path: inside, display: inside, content: 'ok\n', policy })
  assert.equal(insideResult.operation, 'create')
  assert.equal(readFileSync(inside, 'utf8'), 'ok\n')

  const extraFile = join(extra, 'extra.txt')
  assert.equal(ok({ op: 'writeText', path: extraFile, display: extraFile, content: 'extra\n', policy }).operation, 'create')

  const outsideFile = join(outside, 'outside.txt')
  const deniedWrite = fails({ op: 'writeText', path: outsideFile, display: outsideFile, content: 'no\n', policy }, 'FS_SANDBOX_DENIED')
  assert.equal(deniedWrite.message, `cannot write "${outsideFile}": file access denied under workspace-write mode`)
  assert.equal(existsSync(outsideFile), false)

  // Every mutation verb is fenced with its own verb in the message.
  writeFileSync(outsideFile, 'keep\n')
  assert.equal(
    fails({ op: 'editText', path: outsideFile, display: outsideFile, edit: { oldString: 'keep', newString: 'changed', replaceAll: false }, policy }, 'FS_SANDBOX_DENIED').message,
    `cannot edit "${outsideFile}": file access denied under workspace-write mode`,
  )
  assert.equal(
    fails({ op: 'patchText', path: outsideFile, display: outsideFile, hunks: [{ lineNumber: 1, oldLines: ['keep'], newLines: ['x'], isEndOfFile: false }], policy }, 'FS_SANDBOX_DENIED').message,
    `cannot patch "${outsideFile}": file access denied under workspace-write mode`,
  )
  assert.equal(
    fails({ op: 'deleteFile', path: outsideFile, display: outsideFile, policy }, 'FS_SANDBOX_DENIED').message,
    `cannot delete "${outsideFile}": file access denied under workspace-write mode`,
  )
  assert.equal(
    fails({ op: 'writeBytes', path: outsideFile, display: outsideFile, contentBase64: 'eA==', policy }, 'FS_SANDBOX_DENIED').message,
    `cannot write "${outsideFile}": file access denied under workspace-write mode`,
  )
  assert.equal(readFileSync(outsideFile, 'utf8'), 'keep\n')

  // Moves check both source and destination before touching either side.
  const outsideSource = join(outside, 'move-source.txt')
  writeFileSync(outsideSource, 'move\n')
  const deniedSource = fails({
    op: 'moveFile',
    source: { path: outsideSource, display: outsideSource },
    destination: { path: join(root, 'moved-in.txt'), display: join(root, 'moved-in.txt') },
    policy,
  }, 'FS_SANDBOX_DENIED')
  assert.equal(deniedSource.message, `cannot move "${outsideSource}": file access denied under workspace-write mode`)
  assert.equal(existsSync(outsideSource), true)
  assert.equal(existsSync(join(root, 'moved-in.txt')), false)

  const insideSource = join(root, 'move-out-source.txt')
  writeFileSync(insideSource, 'move\n')
  const deniedDest = fails({
    op: 'moveFile',
    source: { path: insideSource, display: insideSource },
    destination: { path: join(outside, 'moved-out.txt'), display: join(outside, 'moved-out.txt') },
    policy,
  }, 'FS_SANDBOX_DENIED')
  assert.equal(deniedDest.message, `cannot move "${join(outside, 'moved-out.txt')}": file access denied under workspace-write mode`)
  assert.equal(existsSync(insideSource), true)
  assert.equal(existsSync(join(outside, 'moved-out.txt')), false)

  // Reads stay available outside the writable roots.
  assert.equal(ok({ op: 'readText', path: outsideFile, display: outsideFile }), 'keep\n')
  assert.equal(ok({ op: 'stat', path: outsideFile }).type, 'file')

  // A move fully inside the writable roots succeeds.
  const allowedDest = join(root, 'moved-in-ok.txt')
  const moved = ok({
    op: 'moveFile',
    source: { path: insideSource, display: insideSource },
    destination: { path: allowedDest, display: allowedDest },
    policy,
  })
  assert.equal(moved.sourceDeleted, true)
  assert.equal(existsSync(allowedDest), true)
})

test('sandbox policy: read-only denies all changes; danger-full-access and unset allow them', (t) => {
  const root = tempDir(t, 'dsh-agent-ro-root-')
  const outside = tempDir(t, 'dsh-agent-ro-outside-')
  const file = writeFixture(root, 'guarded.txt', 'stay\n')
  const outsideFile = writeFixture(outside, 'free.txt', 'free\n')
  const readOnly = { mode: 'read-only', workspaceRoot: root }

  const denied = fails({
    op: 'writeText',
    path: join(root, 'new.txt'),
    display: join(root, 'new.txt'),
    content: 'x',
    policy: readOnly,
  }, 'FS_SANDBOX_DENIED')
  assert.equal(denied.message, `cannot write "${join(root, 'new.txt')}": file access denied under read-only mode`)
  assert.equal(fails({ op: 'writeBytes', path: join(root, 'new.bin'), display: join(root, 'new.bin'), contentBase64: 'eA==', policy: readOnly }, 'FS_SANDBOX_DENIED').code, 'FS_SANDBOX_DENIED')
  assert.equal(fails({ op: 'editText', path: file, display: file, edit: { oldString: 'stay', newString: 'gone', replaceAll: false }, policy: readOnly }, 'FS_SANDBOX_DENIED').code, 'FS_SANDBOX_DENIED')
  assert.equal(fails({ op: 'patchText', path: file, display: file, hunks: [{ lineNumber: 1, oldLines: ['stay'], newLines: ['x'], isEndOfFile: false }], policy: readOnly }, 'FS_SANDBOX_DENIED').code, 'FS_SANDBOX_DENIED')
  assert.equal(fails({ op: 'deleteFile', path: file, display: file, policy: readOnly }, 'FS_SANDBOX_DENIED').code, 'FS_SANDBOX_DENIED')
  assert.equal(fails({
    op: 'moveFile',
    source: { path: file, display: file },
    destination: { path: join(root, 'moved.txt'), display: join(root, 'moved.txt') },
    policy: readOnly,
  }, 'FS_SANDBOX_DENIED').code, 'FS_SANDBOX_DENIED')
  assert.equal(readFileSync(file, 'utf8'), 'stay\n')
  assert.equal(existsSync(join(root, 'moved.txt')), false)
  assert.equal(ok({ op: 'readText', path: file, display: file }, { env: process.env }), 'stay\n')

  // danger-full-access and an omitted policy both allow writes anywhere.
  const full = { mode: 'danger-full-access', workspaceRoot: root }
  assert.equal(ok({ op: 'writeText', path: join(outside, 'full.txt'), display: join(outside, 'full.txt'), content: 'ok\n', policy: full }).operation, 'create')
  assert.equal(ok({ op: 'writeText', path: join(outside, 'nopolicy.txt'), display: join(outside, 'nopolicy.txt'), content: 'ok\n' }).operation, 'create')
  assert.equal(ok({ op: 'editText', path: outsideFile, display: outsideFile, edit: { oldString: 'free', newString: 'FREE', replaceAll: false } }).after, 'FREE\n')

  // An unknown mode fails closed instead of granting access.
  assert.equal(fails({
    op: 'writeText',
    path: join(root, 'unknown.txt'),
    display: join(root, 'unknown.txt'),
    content: 'x',
    policy: { mode: 'mystery-mode', workspaceRoot: root },
  }, 'FS_SANDBOX_DENIED').code, 'FS_SANDBOX_DENIED')
})

test('sandbox policy: Windows path comparison is case-insensitive', (t) => {
  if (!IS_WINDOWS) return
  const root = tempDir(t, 'dsh-agent-case-')
  const policy = { mode: 'workspace-write', workspaceRoot: root }
  const upperDir = root.toUpperCase()
  const target = join(upperDir, 'CaseFile.txt')
  const result = ok({ op: 'writeText', path: target, display: target, content: 'case\n', policy })
  assert.equal(result.operation, 'create')
  assert.equal(readFileSync(join(root, 'CaseFile.txt'), 'utf8'), 'case\n')
  // Editing through a differently cased path still resolves inside the root.
  const edited = ok({
    op: 'editText',
    path: target,
    display: target,
    edit: { oldString: 'case', newString: 'CASE', replaceAll: false },
    policy,
  })
  assert.equal(edited.after, 'CASE\n')
  assert.equal(readFileSync(join(root, 'CaseFile.txt'), 'utf8'), 'CASE\n')
})

test('mutations leave no temporary staging files behind', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'file.txt')
  ok({ op: 'writeText', path: file, display: file, content: 'one\ntwo\n' })
  ok({ op: 'editText', path: file, display: file, edit: { oldString: 'one', newString: 'ONE', replaceAll: false } })
  ok({ op: 'patchText', path: file, display: file, hunks: [{ lineNumber: 2, oldLines: ['two'], newLines: ['TWO'], isEndOfFile: false }] })
  ok({ op: 'cacheWrite', path: join(dir, 'cache.bin'), gzipBase64: gzipSync(Buffer.from('cache')).toString('base64') })
  assert.deepEqual(readdirSync(dir).sort(), ['cache.bin', 'file.txt'])
  assert.equal(readFileSync(file, 'utf8'), 'ONE\nTWO\n')
})
