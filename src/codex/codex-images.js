// @local/dsh-remote-codex/codex-images
// Upload DSH image attachments to the remote host so Codex CLI can attach them
// to a turn with --image. Files live in a unique temporary directory that the
// bridge removes when the turn ends.

import { Buffer } from 'node:buffer'
import { windowsLineReader } from '../remote/windows-stdin.js'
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
  "$dir = Join-Path ([IO.Path]::GetTempPath()) ('dsh-codex-images-' + [Guid]::NewGuid().ToString('N'))",
  'New-Item -ItemType Directory -Path $dir | Out-Null',
  'try {',
  '  while (($header = Read-DshLine) -ne "END") {',
  "    if ($header -notmatch '^(image-[0-9]+[.](?:png|jpg|webp|gif))[|]([0-9]+)$') { throw 'invalid image header' }",
  '    $line = Read-DshLine',
  "    if ($null -eq $line -or $line.Length -ne [int]$Matches[2]) { throw 'incomplete image' }",
  '    [IO.File]::WriteAllBytes((Join-Path $dir $Matches[1]), [Convert]::FromBase64String($line))',
  '  }',
  '  [Console]::Out.Write($dir)',
  '} catch {',
  '  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue',
  '  throw',
  '}',
].join('\n')

const POSIX_UPLOAD_SCRIPT = [
  'set -eu',
  'dir=$(mktemp -d "${TMPDIR:-/tmp}/dsh-codex-images.XXXXXX")',
  'trap \'rm -rf -- "$dir"\' EXIT',
  // Shell read can issue a syscall per byte on pipes. Only read short
  // headers in the shell and stream the exact ASCII payload to the decoder.
  'while :; do',
  "  IFS='|' read -r name size || exit 1",
  '  [ "$name" != END ] || break',
  '  case "$name" in */*|..*|"") exit 1;; esac',
  '  case "$size" in *[!0-9]*|"") exit 1;; esac',
  '  head -c "$size" | base64 -d > "$dir/$name"',
  '  IFS= read -r tail && [ -z "$tail" ] || exit 1',
  'done',
  'printf \'%s\' "$dir"',
  'trap - 0',
].join('\n')

/**
 * Upload prepared images and return the remote directory and file paths.
 * @param {object} target - remote SSH target
 * @param {Array<{mediaType: string, data: Uint8Array}>} images
 * @param {{signal?: AbortSignal, timeoutMs?: number, run?: Function}} [options]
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
    .map((image, index) => {
      const data = Buffer.from(image.data).toString('base64')
      return `${names[index]}|${data.length}\n${data}\n`
    })
    .join('') + 'END\n'
  const timeoutMs = options.timeoutMs || target.timeoutMs || 120000
  const script = target.isWindows
    ? powershell(windowsLineReader(timeoutMs) + '\n' + WINDOWS_UPLOAD_SCRIPT)
    : `sh -lc ${posixQuote(POSIX_UPLOAD_SCRIPT)}`
  const run = options.run || runSshCollect
  const result = await run(target, script, {
    input: payload,
    timeoutMs,
    maxOutputChars: 4000,
    signal: options.signal,
  }).catch(error => {
    if (error.code !== 'TIMEOUT') throw error
    throw Object.assign(new Error(`Remote Codex image upload timed out (${images.length} images, ${payload.length} bytes). ${error.message}`, { cause: error }), { code: 'TIMEOUT' })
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
