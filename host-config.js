// @local/dsh-remote-codex/host-config
// Host-side configuration service for the Remote Codex CLI plugin.
//
// - Non-secret fields (host, port, username, command, remoteCwd, ...) are stored
//   in the plugin's Loader row config through `ctx.configEditor.edit()`.
// - The SSH password is NEVER written to configuration. It lives in the Host's
//   credential store as a `grant` record under `dsh-remote-codex/ssh-password`,
//   so the browser never receives it and the profile patch stays clean.
//
// Both the Web settings page and the remote_codex tool go through this one
// service, so the UI and the agent always act on the same state.
//
// No external package is imported on purpose: a profile-installed bundle may
// not resolve `@deepseek-ai/*` from its own directory.

const SCOPE = 'dsh-remote-codex'
const CREDENTIAL_ID = 'ssh-password'

/** `<scope>/<id>` credential record key; the seam treats it as a string. */
export const CREDENTIAL_KEY = `${SCOPE}/${CREDENTIAL_ID}`

/** Non-secret configuration fields the page may write. */
export const EDITABLE_FIELDS = [
  'host',
  'port',
  'username',
  'privateKeyPath',
  'command',
  'remoteCwd',
  'approvalMode',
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
    command: String(input.command ?? 'codex').trim() || 'codex',
    remoteCwd: String(input.remoteCwd ?? '').trim(),
    approvalMode: String(input.approvalMode ?? ''),
    timeoutMs: Number.isFinite(Number(input.timeoutMs)) && Number(input.timeoutMs) >= 1000
      ? Math.trunc(Number(input.timeoutMs))
      : 600000,
    maxOutputChars: Number.isFinite(Number(input.maxOutputChars)) && Number(input.maxOutputChars) >= 1000
      ? Math.trunc(Number(input.maxOutputChars))
      : 24000,
  }
}

/**
 * Read the current non-secret config from the Loader row, falling back to the
 * config handed to apply() so a freshly edited row is visible immediately.
 */
export function readConfig(ctx, fallback) {
  const entry = ctx.fiber?.entry
  const fromEntry = entry?.options?.config && typeof entry.options.config === 'object'
    ? entry.options.config
    : undefined
  return normalizeConfig({ ...(fallback || {}), ...(fromEntry || {}) })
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
