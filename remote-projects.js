// @local/dsh-remote-codex/remote-projects
// Discover the project directories registered in the remote Codex config.
// The plugin turns each of them into one DSH workspace.

import { runSshCollect } from './remote-ssh.js'

function readConfigScript(target) {
  if (target.isWindows) {
    const ps = [
      '$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE ".codex" }',
      '$file = Join-Path $codexHome "config.toml"',
      'if (Test-Path -LiteralPath $file) { [Console]::Out.Write((Get-Content -Raw -LiteralPath $file)) }',
    ].join('; ')
    const encoded = Buffer.from(ps, 'utf16le').toString('base64')
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  }
  const inner = 'cat "${CODEX_HOME:-$HOME/.codex}/config.toml" 2>/dev/null || true'
  return `sh -lc '${inner.replace(/'/g, "'\\''")}'`
}

function normalizeRemotePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function projectName(path) {
  const trimmed = String(path || '').replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || trimmed || 'Codex'
}

function unescapeTomlBasic(value) {
  return String(value || '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
}

/**
 * Parse the top-level `[projects.'<directory>']` entries of a Codex config.
 * Other config sections and nested project tables are ignored.
 * @param {string} text - remote Codex config.toml
 * @returns {{ path: string, name: string }[]} unique projects in file order
 */
export function parseCodexProjects(text) {
  const projects = []
  const seen = new Set()
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('[')) continue
    const match = line.match(/^\[\s*projects\s*\.\s*(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*\]\s*(?:#.*)?$/)
    if (!match) continue
    const value = (match[1] !== undefined ? match[1] : unescapeTomlBasic(match[2])).trim()
    if (!value) continue
    const key = normalizeRemotePath(value)
    if (seen.has(key)) continue
    seen.add(key)
    projects.push({ path: value, name: projectName(value) })
  }
  return projects
}

/**
 * Read the remote Codex config and return its registered projects.
 * Failure to read the config is an error so the caller can keep existing
 * workspaces instead of mistaking an unreachable host for an empty list.
 * @param {object} target - remote SSH target
 * @returns {Promise<{ path: string, name: string }[]>}
 */
export async function discoverCodexProjects(target) {
  const result = await runSshCollect(target, readConfigScript(target), {
    timeoutMs: 15000,
    maxOutputChars: 200000,
  })
  if (result.exitCode !== 0) {
    const detail = String(result.stderr || result.output || '').trim().slice(0, 500)
    throw new Error(`remote Codex config read failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`)
  }
  return parseCodexProjects(result.stdout)
}
