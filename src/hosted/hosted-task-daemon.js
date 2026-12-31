// Optional host-side process entrypoint. No installation, public bind, real
// credential access or app-server launch happens unless the operator explicitly
// runs this file with a trusted configuration and an existing loopback server.
import { timingSafeEqual, createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { openHostedTaskHost } from './hosted-task-host.js'
import { startHostedTaskHttp } from './hosted-task-http.js'
import { ensureHostedWorkspace } from './hosted-workspace.js'
import { createHostedGitHubPublisher } from './hosted-github-publisher.js'
import { createDockerEnvironmentRunner } from './hosted-docker-runner.js'
import { normalizeHostedEnvironment,planHostedEnvironment,initializeHostedEnvironment } from './hosted-environment.js'

const actions = new Set(['read','enqueue','cancel','readApproval','decideApproval','deliverPreview','deliver'])
const name = value => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
const secretRef = ref => typeof ref === 'string' && /^[A-Z_][A-Z0-9_]{0,127}$/.test(ref)
function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new Error('Invalid hosted daemon configuration fields')
  }
}
function int(value, fallback, lower, upper) {
  value = value ?? fallback
  if (!Number.isSafeInteger(value) || value < lower || value > upper) throw new Error('Invalid daemon numeric setting')
  return value
}
export async function startHostedTaskDaemon(config, {
  readSecret = reference => process.env[reference], connect, prepareEnvironment, describeApproval, onError, runnerFactory=createDockerEnvironmentRunner,publisherFactory=createHostedGitHubPublisher,
} = {}) {
  exact(config, ['schemaVersion','serverId','stateRoot','port','appServerPort','concurrency','intervalMs','keyRef','projects'])
  if (config.schemaVersion !== 1 || !name(config.serverId) || !name(config.stateRoot) || !isAbsolute(config.stateRoot) ||
      !secretRef(config.keyRef) || !Array.isArray(config.projects) || !config.projects.length || config.projects.length > 100) {
    throw new Error('Invalid hosted daemon configuration')
  }
  const port = int(config.port, 17891, 0, 65535)
  const appServerPort = int(config.appServerPort, 17890, 1, 65535)
  const concurrency = int(config.concurrency, 2, 1, 128)
  const intervalMs = int(config.intervalMs, 1000, 100, 2147483647)
  const encodedKey = await readSecret(config.keyRef)
  if (typeof encodedKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encodedKey)) throw new Error('Host encryption key unavailable')
  const key = Buffer.from(encodedKey, 'base64')
  if (key.length !== 32) throw new Error('Host encryption key unavailable')
  const projects = new Map()
  const tokens = []
  let host, http
  try {
    for (const project of config.projects) {
      exact(project, ['id','sourceRoot','taskRoot','actor','tokenRef','actions','environmentVersion','environment','delivery'])
      if (!name(project.id) || projects.has(project.id) || !name(project.actor) ||
          !name(project.sourceRoot) || !isAbsolute(project.sourceRoot) || !name(project.taskRoot) || !isAbsolute(project.taskRoot) ||
          !secretRef(project.tokenRef) || !Array.isArray(project.actions) || !project.actions.length ||
          project.actions.some(action => !actions.has(action)) ||
          (project.environmentVersion != null && (!name(project.environmentVersion) || typeof prepareEnvironment !== 'function'))) {
        throw new Error('Invalid hosted project configuration')
      }
      if (project.environment != null) {
        exact(project.environment,['config','image','uid','gid','dockerHost'])
        normalizeHostedEnvironment(project.environment.config)
        if (!name(project.environment.image)||project.environmentVersion!=null) throw new Error('Invalid project environment configuration')
      }
      if(project.delivery!=null){
        exact(project.delivery,['repository','baseBranch','githubTokenRef'])
        if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(project.delivery.repository||'')||!name(project.delivery.baseBranch)||!secretRef(project.delivery.githubTokenRef))throw new Error('Invalid project delivery configuration')
      }
      const token = await readSecret(project.tokenRef)
      if (typeof token !== 'string' || token.length < 32 || token.length > 4096 || /\s/.test(token)) throw new Error('Project authentication token unavailable')
      const bytes = Buffer.from(token)
      if (tokens.some(entry => entry.bytes.length === bytes.length && timingSafeEqual(entry.bytes, bytes))) {
        bytes.fill(0)
        throw new Error('Each hosted project requires a distinct token')
      }
      projects.set(project.id, { ...project, actions: new Set(project.actions) })
      tokens.push({ bytes, projectId: project.id, actor: project.actor })
    }
    const identities = new WeakSet()
    const authenticate = token => {
      const bytes = Buffer.from(token)
      let match
      for (const entry of tokens) if (entry.bytes.length === bytes.length && timingSafeEqual(entry.bytes, bytes)) match = entry
      bytes.fill(0)
      if (!match) return null
      const identity = { projectId: match.projectId, actor: match.actor }
      identities.add(identity)
      return identity
    }
    const runners=new Map()
    const projectKey=id=>createHash('sha256').update(id).digest('hex')
    const runnerFor=async project=>{
      if(!runners.has(project.id)){
        const options={image:project.environment.image,uid:project.environment.uid,gid:project.environment.gid,
          dockerHost:project.environment.dockerHost,configDir:join(config.stateRoot,'docker-config',projectKey(project.id))}
        const pending=runnerFactory(options)
        runners.set(project.id,pending)
        try{await pending}catch(error){runners.delete(project.id);throw error}
      }
      return runners.get(project.id)
    }
    async function environmentVersionFor(project, workspace) {
      if (!project) throw new Error('Task project unavailable')
      if (!project.environment) return project.environmentVersion
      const { config } = project.environment
      const runtime = await (await runnerFor(project)).probeRuntime(config.runtime.name)
      const plan = await planHostedEnvironment(config, {
        workspace, platform: runtime.platform, arch: runtime.arch, runtimeVersion: runtime.version,
      })
      return plan.cacheKey
    }
    const prepareConfiguredEnvironment=async task=>{
      const project=projects.get(task.projectId)
      if(project?.environment){
        return initializeHostedEnvironment({config:project.environment.config,workspace:task.workspace,
          cacheRoot:join(config.stateRoot,'environment-cache',projectKey(project.id)),runner:await runnerFor(project),
          expectedCacheKey:task.environmentVersion})
      }
      if(typeof prepareEnvironment==='function')return prepareEnvironment(task)
      throw new Error('Configured task environment not available')
    }
    host = openHostedTaskHost({
      root: config.stateRoot, key, serverId: config.serverId, port: appServerPort,
      connect, prepareEnvironment:prepareConfiguredEnvironment, describeApproval, concurrency, intervalMs, onError,
      verifyPreparedEnvironment: async task =>
        await environmentVersionFor(projects.get(task.projectId), task.workspace) === task.environmentVersion,
      authorize(identity, capability) {
        const project = projects.get(capability.projectId)
        return identity && identities.has(identity) && identity.projectId === capability.projectId &&
          capability.serverId === config.serverId && project?.actions.has(capability.action) ? identity.actor : null
      },
      describeProject(projectId){
        const project=projects.get(projectId)
        return {environment:project?.environment?normalizeHostedEnvironment(project.environment.config):null,delivery:project?.delivery}
      },
      async deliveryForTask(task){
        const project=projects.get(task.projectId)
        if(!project?.delivery)return null
        return {destination:{repository:project.delivery.repository,baseBranch:project.delivery.baseBranch},
          publisher:publisherFactory({workspace:task.workspace,repo:project.delivery.repository,readToken:()=>readSecret(project.delivery.githubTokenRef)})}
      },
      async resolveWorkspace({ projectId, requestId }) {
        const project = projects.get(projectId)
        if (!project) throw new Error('Task project unavailable')
        const workspace=await ensureHostedWorkspace({projectId,requestId,sourceRoot:project.sourceRoot,taskRoot:project.taskRoot})
        const environmentVersion = await environmentVersionFor(project, workspace.cwd)
        return {...workspace,environmentVersion}
      },
    })
    http = await startHostedTaskHttp({ api: host.api, authenticate, port })
    host.start()
    let closed = false
    return {
      port: http.port,
      async close() {
        if (closed) return
        closed = true
        try { await http.close() }
        finally { try { await host.close() } finally { for (const entry of tokens) entry.bytes.fill(0) } }
      },
    }
  } catch (error) {
    try { await http?.close() } catch {}
    try { await host?.close() } catch {}
    for (const entry of tokens) entry.bytes.fill(0)
    throw error
  } finally {
    key.fill(0)
  }
}

// Run only when invoked explicitly, not on plugin import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node src/hosted/hosted-task-daemon.js /absolute/path/to/config.json')
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'))
    const service = await startHostedTaskDaemon(config, { onError: () => console.error('Hosted task polling failed; state retained.') })
    console.log('Hosted task service listening on 127.0.0.1:' + service.port)
    const stop = async () => { try { await service.close() } finally { process.exitCode = 0 } }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  } catch {
    console.error('Hosted task service could not start. Check trusted config, secret references and loopback port.')
    process.exitCode = 1
  }
}
