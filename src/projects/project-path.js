export function windowsDrivePath(value) {
  return value.replaceAll('\\', '/').replace(/^\/\/\?\/(?=[a-z]:\/)/i, '')
}

// Use the remote filesystem's syntax even when DSH runs on a different OS.
export function relativeProjectFile(root, file) {
  if (!root || typeof file !== 'string') return file
  const windows = /^[a-z]:[\\/]/i.test(root)
  if (!windows && !root.startsWith('/')) return file
  const prefix = (windows ? windowsDrivePath(root) : root).replace(/\/+$/, '') + '/'
  const path = windows ? windowsDrivePath(file) : file
  const start = path.slice(0, prefix.length)
  if (windows ? start.toLowerCase() !== prefix.toLowerCase() : start !== prefix) return file
  const relative = path.slice(prefix.length)
  if (!relative || relative.startsWith('/') || relative.split('/').includes('..') || /^[a-z]:/i.test(relative)) return file
  return relative
}

// Compare paths using the filesystem that owns the directory, not the DSH host.
export function projectPathKey(value) {
  const path = String(value || '')
  if (/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path)) {
    return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }
  return path.replace(/\/+$/, '') || (path ? '/' : '')
}

export function assertProjectDirectory(expected, actual) {
  if (expected && actual && projectPathKey(expected) !== projectPathKey(actual)) {
    throw new Error('Remote thread directory changed. Reopen the original project.')
  }
}
