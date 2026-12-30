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
