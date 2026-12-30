// @local/dsh-remote-codex/remote-home
// Resolve a server's home directory for server-level operations now that the
// server settings no longer ask for a remote root directory. This is an
// internal default for browsing and server-workspace sessions, not a saved
// server setting. Project workspaces keep using their Codex project folders.

import { runSshCollect } from './remote-ssh.js'
import { win32 } from 'node:path'

const CACHE_TTL_MS = 5 * 60 * 1000
const cache = new Map()

function cacheKey(target) {
  return JSON.stringify([
    target?.host || '',
    Number(target?.port) || 22,
    target?.username || '',
    target?.privateKeyPath || '',
    Array.isArray(target?.sshOptions) ? target.sshOptions : [],
  ])
}

function windowsHome(raw) {
  const path = raw.trim().replace(/^"(.*)"$/, '$1')
  if (!/^[A-Za-z]:[\\/]/.test(path) || /[<>"|?*\x00-\x1f\ufffd]/.test(path) || path.slice(2).includes(':')) return ''
  // Removing the final separator of D:\ would produce a drive-relative path.
  const normalized = win32.normalize(path)
  return normalized.length > 3 ? normalized.replace(/\\$/, '') : normalized
}

function firstAbsolutePath(stdout, windows) {
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (windows) {
      const path = windowsHome(line)
      if (path) return path
    } else if (/^\//.test(line) && !/["\x00-\x1f]/.test(line)) return line
  }
  return ''
}

/**
 * Ask the remote shell for its home directory. Windows OpenSSH usually runs
 * cmd.exe; POSIX shells answer the second probe. The result is cached briefly
 * so repeated discovery, browsing and server-workspace lookups do not probe
 * the same host repeatedly.
 * @param {object} target - remote SSH target
 * @param {Function} [run] - SSH command runner, injectable for tests
 * @returns {Promise<{ path: string, isWindows: boolean } | undefined>}
 */
export async function resolveRemoteHome(target, run = runSshCollect) {
  const key = cacheKey(target)
  const useCache = run === runSshCollect
  if (useCache) {
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value
  }
  const execute = (command) => run(
    { ...target, remotePath: '', isWindows: false },
    command,
    { timeoutMs: 12000, maxOutputChars: 2000 },
  )
  let value
  try {
    const windows = await execute('cmd /c echo %USERPROFILE%')
    const windowsPath = firstAbsolutePath(windows?.stdout, true)
    if (windows?.exitCode === 0 && windowsPath) {
      value = { path: windowsPath, isWindows: true }
    } else if (windows?.exitCode === 0 || target.isWindows) {
      // cmd may use a legacy code page. Return ASCII even for Unicode profiles.
      const script = "'DSH_HOME64='+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath('UserProfile')))"
      const result = await execute('powershell -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64'))
      const encoded = result?.stdout?.match(/^DSH_HOME64=([A-Za-z0-9+/]+=*)\r?$/m)?.[1]
      if (result?.exitCode === 0 && encoded) {
        const path = windowsHome(Buffer.from(encoded, 'base64').toString('utf8'))
        if (path) value = { path, isWindows: true }
      }
    }
    if (!value) {
      const posix = await execute('echo $HOME')
      const posixPath = firstAbsolutePath(posix?.stdout, false)
      if (posix?.exitCode === 0 && posixPath) {
        value = { path: posixPath.length > 1 ? posixPath.replace(/\/+$/, '') : '/', isWindows: false }
      } else if (posix?.exitCode === 0) {
        // PowerShell also expands $HOME when cmd.exe is unavailable.
        const path = firstAbsolutePath(posix.stdout, true)
        if (path) value = { path, isWindows: true }
      }
    }
  } catch {
    value = undefined
  }
  if (value && useCache) cache.set(key, { at: Date.now(), value })
  return value
}

/** Clear cached homes (for tests and explicit reconnection flows). */
export function clearRemoteHomeCache() {
  cache.clear()
}
