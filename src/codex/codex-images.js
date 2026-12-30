// @local/dsh-remote-codex/codex-images
// Upload DSH image attachments to the remote host so Codex CLI can attach them
// to a turn with --image. Files live in a unique temporary directory that the
// bridge removes when the turn ends.

import { Buffer } from 'node:buffer'
import { runSshCollect, posixQuote } from '../remote/remote-ssh.js'

const IMAGE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

function powershell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`
}

const WINDOWS_UPLOAD_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$dir = Join-Path ([IO.Path]::GetTempPath()) ('dsh-codex-images-' + [Guid]::NewGuid().ToString('N'))",
  'New-Item -ItemType Directory -Path $dir | Out-Null',
  'try {',
  '  $raw = [Console]::In.ReadToEnd()',
  '  foreach ($line in ($raw -split "\\r?\\n")) {',
  '    if ([string]::IsNullOrWhiteSpace($line)) { continue }',
  "    $parts = $line.Split('|', 2)",
  "    if ($parts.Length -ne 2) { throw 'invalid image payload' }",
  '    [IO.File]::WriteAllBytes((Join-Path $dir $parts[0]), [Convert]::FromBase64String($parts[1]))',
  '  }',
  '  [Console]::Out.Write($dir)',
  '} catch {',
  '  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue',
  '  throw',
  '}',
].join('; ')

const POSIX_UPLOAD_SCRIPT = [
  'set -eu',
  'dir=$(mktemp -d "${TMPDIR:-/tmp}/dsh-codex-images.XXXXXX")',
  'trap \'rm -rf -- "$dir"\' EXIT',
  "while IFS='|' read -r name data; do",
  '  [ -n "$name" ] || continue',
  '  case "$name" in */*|..*) exit 1;; esac',
  '  printf \'%s\' "$data" | base64 -d > "$dir/$name"',
  'done',
  'printf \'%s\' "$dir"',
  'trap - 0',
].join('\n')

/**
 * Upload prepared images and return the remote directory and file paths.
 * @param {object} target - remote SSH target
 * @param {Array<{mediaType: string, data: Uint8Array}>} images
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
 * @returns {Promise<{dir: string, paths: string[]}>}
 */
export async function uploadRemoteImages(target, images, options = {}) {
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error('No images to upload.')
  }
  const names = images.map((image, index) => {
    const extension = IMAGE_EXTENSIONS[image.mediaType] || 'png'
    return `image-${index}.${extension}`
  })
  const payload = images
    .map((image, index) => `${names[index]}|${Buffer.from(image.data).toString('base64')}`)
    .join('\n') + '\n'
  const script = target.isWindows
    ? powershell(WINDOWS_UPLOAD_SCRIPT)
    : `sh -lc ${posixQuote(POSIX_UPLOAD_SCRIPT)}`
  const result = await runSshCollect(target, script, {
    input: payload,
    timeoutMs: options.timeoutMs || 120000,
    maxOutputChars: 4000,
    signal: options.signal,
  })
  const dir = String(result.stdout || '').trim()
  if (result.exitCode !== 0 || !dir) {
    const detail = String(result.stderr || result.stdout || '').trim().slice(-1000)
    throw new Error(`Cannot upload images to the remote Codex host${detail ? `: ${detail}` : '.'}`)
  }
  return {
    dir,
    paths: names.map((name) => target.isWindows ? `${dir}\\${name}` : `${dir}/${name}`),
  }
}

/** Best-effort removal of the temporary image directory. */
export async function removeRemoteImages(target, dir) {
  if (!dir) return
  const script = target.isWindows
    ? powershell([
      `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(dir, 'utf8').toString('base64')}'))`,
      'Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue',
    ].join('; '))
    : `rm -rf -- ${posixQuote(dir)}`
  await runSshCollect(target, script, { timeoutMs: 15000, maxOutputChars: 2000 }).catch(() => {})
}
