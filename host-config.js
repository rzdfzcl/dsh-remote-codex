// @local/dsh-remote-codex/host-config
// Host-side configuration helpers for the Remote Codex CLI plugin.
//
// - Non-secret connection settings (host, port, username, privateKeyPath,
//   timeoutMs, maxOutputChars) are stored in the plugin's Loader row config
//   through `ctx.configEditor.edit()`.
// - The SSH password is NEVER written to configuration. It lives in the Host's
//   credential store as a `grant` record under `dsh-remote-codex/ssh-password`,
//   so the browser never receives it and the profile patch stays clean.
// - Conversations in a remote workspace use remote Codex automatically; this
//   host configuration is the fallback for local-workspace tool calls and
//   command discovery.
//
// No external package is imported on purpose: a profile-installed bundle may
// not resolve `@deepseek-ai/*` from its own directory.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SCOPE = 'dsh-remote-codex'
const CREDENTIAL_ID = 'ssh-password'

/** `<scope>/<id>` credential record key; the seam treats it as a string. */
export const CREDENTIAL_KEY = `${SCOPE}/${CREDENTIAL_ID}`

/** Non-secret connection fields the settings page may write. */
export const EDITABLE_FIELDS = [
  'host',
  'port',
  'username',
  'privateKeyPath',
  'timeoutMs',
  'maxOutputChars',
]

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const port = Number(input.port)
  return {
    host: String(input.host ?? '').trim(),
    port: Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.trunc(port) : 22,
    username: String(input.username ?? '').trim(),
    privateKeyPath: String(input.privateKeyPath ?? '').trim(),
    timeoutMs: Number.isFinite(Number(input.timeoutMs)) && Number(input.timeoutMs) >= 1000
      ? Math.trunc(Number(input.timeoutMs))
      : 600000,
    maxOutputChars: Number.isFinite(Number(input.maxOutputChars)) && Number(input.maxOutputChars) >= 1000
      ? Math.trunc(Number(input.maxOutputChars))
      : 24000,
  }
}

function rawOptions(ctx, fallback) {
  const entry = ctx.fiber?.entry
  const fromEntry = entry?.options?.config && typeof entry.options.config === 'object'
    ? entry.options.config
    : undefined
  return { ...(fallback || {}), ...(fromEntry || {}) }
}

/**
 * Read the current connection config from the Loader row, falling back to the
 * config handed to apply() so a freshly edited row is visible immediately.
 */
export function readConfig(ctx, fallback) {
  return normalizeConfig(rawOptions(ctx, fallback))
}

/**
 * Read the legacy `command` / `remoteCwd` / `approvalMode` keys that earlier
 * versions stored in plugin config. They are only used as the initial defaults
 * for the per-conversation run options; they are no longer editable from the
 * settings page.
 */
export function legacyRunDefaults(ctx, fallback) {
  const raw = rawOptions(ctx, fallback)
  const result = {
    command: typeof raw.command === 'string' ? raw.command.trim() : '',
    remoteCwd: typeof raw.remoteCwd === 'string' ? raw.remoteCwd.trim() : '',
    approvalMode: typeof raw.approvalMode === 'string' ? raw.approvalMode : '',
  }
  // Earlier versions kept the run defaults in ~/.dsh/remote-codex/session-options.json.
  // They are now only a fallback for the explicit tool and for command discovery.
  if (!result.command || !result.remoteCwd) {
    try {
      const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'remote-codex', 'session-options.json')
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const defaults = parsed && typeof parsed === 'object' ? parsed.defaults : undefined
      if (!result.command && typeof defaults?.command === 'string') result.command = defaults.command.trim()
      if (!result.remoteCwd && typeof defaults?.remoteCwd === 'string') result.remoteCwd = defaults.remoteCwd.trim()
    } catch {
      // No legacy store or unreadable: keep the current values.
    }
  }
  return result
}

export async function saveConfig(ctx, next) {
  const entry = ctx.fiber?.entry
  const editor = ctx.get?.('configEditor')
  if (entry === undefined || editor === undefined) {
    throw new Error('Configuration cannot be saved in this profile (configEditor is unavailable).')
  }
  const normalized = normalizeConfig(next)
  await editor.edit(entry, (current) => ({ ...current, ...normalized }))
  return normalized
}

export function describePassword(ctx) {
  const credentials = ctx.get?.('credentials')
  if (!credentials) return Promise.resolve({ configured: false, writable: false })
  return credentials.describeRecord(CREDENTIAL_KEY).then(
    (info) => ({ configured: Boolean(info?.configured), writable: info?.writable !== false }),
    () => ({ configured: false, writable: false }),
  )
}

export async function readPassword(ctx) {
  const credentials = ctx.get?.('credentials')
  if (!credentials) return ''
  const record = await credentials.readRecord(CREDENTIAL_KEY).catch(() => undefined)
  return typeof record?.payload?.password === 'string' ? record.payload.password : ''
}

export async function storePassword(ctx, value) {
  const credentials = ctx.get?.('credentials')
  if (!credentials) throw new Error('Credential storage is unavailable in this profile.')
  const password = String(value ?? '')
  if (!password) {
    await credentials.deleteRecord(CREDENTIAL_KEY)
    return
  }
  await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({
    kind: 'grant',
    payload: { password },
  }))
}

