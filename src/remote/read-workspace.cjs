// Sent via SSH stdin. All path checks run on the machine owning the files.
const fs = require('node:fs')
const path = require('node:path')

function readPage(fd, { offset, limit, maxBytes }) {
  const chunk = Buffer.alloc(65536)
  const parts = []
  let line = 1, bytes = 0, eof = true
  for (;;) {
    const count = fs.readSync(fd, chunk)
    if (!count) break
    let start = 0
    while (start < count && line < offset) {
      const end = chunk.subarray(start, count).indexOf(10)
      if (end < 0) { start = count; break }
      start += end + 1
      line++
    }
    let end = start
    while (end < count && line - offset < limit) {
      if (chunk[end++] === 10) line++
    }
    bytes += end - start
    if (bytes > maxBytes + 1) throw new Error('Text page too large')
    if (end > start) parts.push(Buffer.from(chunk.subarray(start, end)))
    if (end < count) { eof = false; break }
  }
  const raw = Buffer.concat(parts)
  const terminated = raw.at(-1) === 10
  if (raw.length - Number(terminated) > maxBytes) throw new Error('Text page too large')
  if (raw.includes(0)) throw new Error('Not a text file')
  const text = new TextDecoder('utf8', { fatal: true }).decode(terminated ? raw.subarray(0, -1) : raw)
  return { offset, text, lines: Math.max(0, line - offset) + Number(bytes > 0 && !terminated), eof }
}

function inspect(req) {
  const root = path.resolve(req.root)
  const canonical = fs.realpathSync(root)
  function inside(base, file) {
    const rel = path.relative(base, file)
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
      throw new Error('Outside remote workspace')
    }
    return rel.split(path.sep).join('/')
  }
  function locate(name, dir = root) {
    const file = path.resolve(dir, name)
    inside(root, file)
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Cannot preview a symbolic link')
    inside(canonical, fs.realpathSync(file))
    return file
  }
  let dir = root
  if (req.baseFile !== undefined) {
    const base = locate(req.baseFile)
    if (!fs.statSync(base).isFile()) throw new Error('Invalid base file')
    dir = path.dirname(base)
  }
  const version = info => [info.ino, info.mtimeMs, info.size].join('-')
  if (req.op === 'observe') {
    const absolutePath = path.resolve(root, req.path)
    inside(root, absolutePath)
    try {
      const info = fs.statSync(locate(req.path))
      const change = { absolutePath, version: version(info) }
      if (req.initial && (info.isDirectory() || info.isFile())) {
        const op = info.isDirectory() ? 'list' : 'stat'
        // A failed preview must not prevent watching an existing path.
        try { change[op] = inspect({ ...req, op }) } catch { /* retry on demand */ }
      }
      return change
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return { absolutePath, absent: true }
    }
  }
  const file = locate(req.path, dir)
  if (req.op === 'list') {
    const entries = []
    const folder = fs.opendirSync(file)
    try {
      for (let child; (child = folder.readSync());) {
        if (entries.length >= req.maxEntries) return { path: inside(root, file), entries, truncated: true }
        entries.push({ name: child.name, type: child.isDirectory() ? 'directory' : child.isFile() ? 'file' : 'other' })
      }
      return { path: inside(root, file), entries, truncated: false }
    } finally { folder.closeSync() }
  }
  if (!fs.lstatSync(file).isFile()) throw new Error('Not a regular file')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile()) throw new Error('Not a regular file')
    const stat = { absolutePath: file, version: version(info), bytes: info.size }
    if (req.op === 'stat') return stat
    if (req.op === 'read') return { ...stat, ...readPage(fd, req) }
    if (req.length === undefined && info.size > req.maxFileBytes) throw new Error('File too large')
    const offset = req.offset ?? 0
    const data = Buffer.alloc(Math.min(req.length ?? info.size, Math.max(0, info.size - offset)))
    let used = 0
    while (used < data.length) {
      const n = fs.readSync(fd, data, used, data.length - used, offset + used)
      if (!n) break
      used += n
    }
    return { ...stat, offset, data: data.toString('base64', 0, used), eof: offset + used >= info.size }
  } finally { fs.closeSync(fd) }
}

function preview(req) {
  try { process.stdout.write(JSON.stringify(inspect(req))) }
  catch (error) { process.stdout.write(JSON.stringify({ error: error.message })) }
}
