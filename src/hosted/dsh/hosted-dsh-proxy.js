// DSH backend adapter: one authorized workspace maps to one explicit hosted
// project/SSH server. Token and SSH credentials never cross into the browser.
import { createHostedTaskClient } from '../hosted-task-client.js'
import { openHostedTaskHttpTunnel } from '../../remote/remote-projects.js'

const valid = v => typeof v === 'string' && v.trim() && v.length <= 512
const allowed = new Set(['settings','list','enqueue','read','events','rounds','continueTask','cancel','approvals','decideApproval','changes','previewDelivery','confirmDelivery'])
const maxArgs = { settings:0, list:0, enqueue:2, read:1, events:3, rounds:1, continueTask:3, cancel:1, approvals:1, decideApproval:3,changes:2,previewDelivery:3,confirmDelivery:2 }
export function createHostedDshProxy({ authorizeWorkspace, resolveBinding, openTunnel = openHostedTaskHttpTunnel, createClient = createHostedTaskClient }) {
  if (typeof authorizeWorkspace !== 'function' || typeof resolveBinding !== 'function') {
    throw new Error('Trusted DSH workspace authorization and binding required')
  }
  const connections = new Map()
  const opening = new Map()
  let closed = false
  async function closeLease(workspaceId, lease) {
    if (connections.get(workspaceId) === lease) connections.delete(workspaceId)
    await lease.tunnel.close()
  }
  async function clientFor(workspaceId, binding) {
    if (closed) throw new Error('Hosted proxy closed')
    if (!binding || !valid(binding.serverId) || !valid(binding.projectId) || binding.target?.serverId !== binding.serverId ||
        !Number.isSafeInteger(binding.remotePort) || binding.remotePort < 1 || binding.remotePort > 65535 ||
        typeof binding.token !== 'string' || !binding.token) throw new Error('Hosted workspace binding unavailable')
    // The credential value is held only in this private host-side binding.
    // Avoid stale reuse if the project/server/token changes.
    const same = lease => lease.tunnel.isOpen?.()!==false && lease.binding.serverId === binding.serverId &&
      lease.binding.projectId === binding.projectId && lease.binding.remotePort === binding.remotePort &&
      lease.binding.target.host === binding.target.host && lease.binding.target.port === binding.target.port &&
      lease.binding.target.username === binding.target.username && lease.binding.target.privateKeyPath === binding.target.privateKeyPath &&
      lease.binding.token === binding.token
    const cache = connections.get(workspaceId)
    if (cache && same(cache)) return cache
    if (opening.has(workspaceId)) {
      const lease = await opening.get(workspaceId)
      if (same(lease)) return lease
      return clientFor(workspaceId, binding)
    }
    const operation = (async () => {
      if (cache) await closeLease(workspaceId, cache)
      const tunnel = await openTunnel(binding.target,binding.remotePort)
      try {
        if (closed) throw new Error('Hosted proxy closed')
        const lease = { tunnel, binding, api:createClient({port:tunnel.port,token:binding.token}) }
        connections.set(workspaceId, lease)
        return lease
      } catch (error) { await tunnel.close(); throw error }
    })()
    opening.set(workspaceId,operation)
    try { return await operation }
    finally { if (opening.get(workspaceId)===operation) opening.delete(workspaceId) }
  }
  return {
    async request(context, workspaceId, action, args = [], expectedProjectId) {
      if (!valid(workspaceId) || !allowed.has(action) || !Array.isArray(args) || args.length > maxArgs[action]) {
        throw new Error('Invalid hosted workspace request')
      }
      // Require the host's own verified session/workspace permission on every
      // operation, including reads and approvals. No browser-supplied host,
      // remote project ID, token, port, or worktree path is accepted.
      if (await authorizeWorkspace(context,{workspaceId,action}) !== true) throw new Error('Hosted workspace access denied')
      const binding = await resolveBinding(context,workspaceId)
      // This is a stale-view guard only. The browser cannot select a destination.
      if (expectedProjectId!==undefined && (!valid(expectedProjectId) || binding?.projectId!==expectedProjectId)) {
        throw new Error('Hosted project changed')
      }
      const lease = await clientFor(workspaceId,binding)
      try { return await lease.api[action](binding.projectId,...args) }
      catch {
        // Do not retry a mutation whose outcome may be unknown. A subsequent
        // explicit read reconnects; request IDs handle safe enqueue retries.
        await closeLease(workspaceId,lease).catch(()=>{})
        throw new Error('Hosted request not confirmed; refresh remote state')
      }
    },
    async close() {
      closed = true
      await Promise.allSettled([...opening.values()])
      await Promise.allSettled([...connections].map(([id,lease]) => closeLease(id,lease)))
    },
  }
}

export { createHostedDshBrowserClient } from './hosted-dsh-browser-client.js'
