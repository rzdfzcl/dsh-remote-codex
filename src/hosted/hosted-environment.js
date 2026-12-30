// Versioned, deterministic environment planning for isolated task worktrees.
// The trusted host runner, not the repository configuration, enforces network
// and process isolation. No shell expansion, secret values or automatic install.
import { createHash } from 'node:crypto'
import { realpath, stat, readFile, mkdir } from 'node:fs/promises'
import { resolve, relative, isAbsolute, sep, posix, win32 } from 'node:path'

const digest = value => createHash('sha256').update(value).digest('hex')
function label(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid ' + name)
  return value
}
function relativePath(value) {
  value = label(value, 'relative path').replace(/\\/g, '/')
  if (posix.isAbsolute(value) || win32.isAbsolute(value) || value.includes(':') ||
      value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Path must stay inside project')
  return value
}
function fields(value, names, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !names.includes(k))) {
    throw new Error('Invalid ' + label + ' fields')
  }
}
function commandList(list = []) {
  if (!Array.isArray(list) || list.length > 50) throw new Error('Invalid command list')
  return list.map(command => {
    if (!Array.isArray(command) || !command.length || command.length > 100) throw new Error('Commands must be argv arrays')
    return command.map(arg => label(arg, 'command argument'))
  })
}

export function normalizeHostedEnvironment(config) {
  fields(config, ['schemaVersion', 'version', 'runtime', 'setup', 'test', 'lockfiles', 'cacheDirs', 'network'], 'environment')
  if (config.schemaVersion !== 1) throw new Error('Unsupported environment schema')
  const runtime = config.runtime || {}
  fields(runtime, ['name', 'version'], 'runtime')
  const array = (value = []) => {
    if (!Array.isArray(value) || value.length > 50) throw new Error('Invalid path list')
    const paths = value.map(relativePath)
    if (new Set(paths).size !== paths.length) throw new Error('Duplicate path')
    return paths.sort()
  }
  if (!['deny', 'setupOnly'].includes(config.network ?? 'deny')) throw new Error('Unsupported network policy')
  return {
    schemaVersion: 1, version: label(config.version, 'environment version'),
    runtime: { name: label(runtime.name, 'runtime name'), version: label(runtime.version, 'runtime version') },
    setup: commandList(config.setup), test: commandList(config.test),
    lockfiles: array(config.lockfiles), cacheDirs: array(config.cacheDirs),
    network: config.network ?? 'deny',
  }
}
function inside(root, target) {
  const path = relative(root, target)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}
async function hashLockfiles(root, paths) {
  const canonical = await realpath(root)
  const hashes = []
  for (const path of paths) {
    const filename = await realpath(resolve(canonical, path))
    if (!inside(canonical, filename)) throw new Error('Lockfile escapes workspace')
    const info = await stat(filename)
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error('Invalid lockfile')
    hashes.push([path, digest(await readFile(filename))])
  }
  return hashes
}
export async function planHostedEnvironment(config, { workspace, platform, arch, runtimeVersion }) {
  const normalized = normalizeHostedEnvironment(config)
  if (runtimeVersion !== normalized.runtime.version) throw new Error('Runtime version mismatch')
  platform = label(platform, 'platform')
  arch = label(arch, 'architecture')
  const lockfiles = await hashLockfiles(workspace, normalized.lockfiles)
  const configurationHash = digest(JSON.stringify(normalized))
  const cacheKey = digest(JSON.stringify({ platform, arch, runtimeVersion, configurationHash, lockfiles }))
  return { config: normalized, configurationHash, cacheKey, lockfiles, platform, arch }
}

// Config must come from the authorized host-side project environment setting.
// A runner with enforceable isolation is mandatory, even when no setup command
// needs network. Cache directories are identified under a per-fingerprint root;
// the trusted runner maps them into its sandbox and validates cache contents.
export async function initializeHostedEnvironment({ config, workspace, cacheRoot, runner, expectedCacheKey }) {
  if (!runner || typeof runner.probeRuntime !== 'function' || typeof runner.run !== 'function' ||
      runner.networkIsolation !== true || runner.workspaceIsolation !== true) {
    throw new Error('An isolated host environment runner is required')
  }
  const normalized = normalizeHostedEnvironment(config)
  const runtime = await runner.probeRuntime(normalized.runtime.name)
  const plan = await planHostedEnvironment(normalized, {
    workspace, platform: runtime?.platform, arch: runtime?.arch, runtimeVersion: runtime?.version,
  })
  if (expectedCacheKey && expectedCacheKey !== plan.cacheKey) throw new Error('Environment snapshot changed')
  const root = await realpath(workspace)
  if (inside(root, resolve(cacheRoot))) throw new Error('Cache must be outside the task workspace')
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 })
  const base = await realpath(cacheRoot)
  const cache = resolve(base, plan.cacheKey)
  if (inside(root, cache)) throw new Error('Cache must be outside the task workspace')
  await mkdir(cache, { recursive: true, mode: 0o700 })
  if (await realpath(cache) !== cache) throw new Error('Cache path is redirected')
  const caches = []
  for (const path of plan.config.cacheDirs) {
    const destination = resolve(cache, digest(path))
    await mkdir(destination, { recursive: true, mode: 0o700 })
    if (await realpath(destination) !== destination) throw new Error('Cache directory is redirected')
    caches.push({ path, directory: destination })
  }
  // Never skip per-worktree setup just because the shared cache exists.
  // The runner is responsible for ensuring commands cannot mutate outside
  // the task sandbox or see arbitrary credentials.
  const execute = async (commands, phase, network) => {
    for (const argv of commands) {
      const result = await runner.run({ argv: [...argv], cwd: root, network, caches, phase })
      if (result?.exitCode !== 0) throw new Error('Environment ' + phase + ' command failed')
    }
  }
  await execute(plan.config.setup, 'setup', plan.config.network === 'setupOnly' ? 'allow' : 'deny')
  await execute(plan.config.test, 'test', 'deny')
  return { cacheKey: plan.cacheKey, configurationHash: plan.configurationHash, version: plan.config.version }
}
