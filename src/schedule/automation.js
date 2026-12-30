// @local/dsh-remote-codex/schedule-automation
// DSH's built-in Automation tasks (schedule) create and reuse Sessions inside
// registered Workspaces. A remote Codex project is one of those Workspaces, so
// selecting it as a task's run location is enough to configure a remote task.
// This hook makes the delivery safe: it runs after the target Session is
// resolved and before the reminder is enqueued, enters Remote Codex mode for a
// remote workspace, and refuses to deliver when that preparation fails.

/**
 * Register the Automation task (schedule) delivery hook.
 * @param {object} ctx - plugin Host context
 * @param {(agent: object, options: { strict: boolean }) => Promise<void>} configureAgent
 *   prepares the resolved Agent; strict mode must reject when a remote target
 *   cannot enter Remote Codex mode. Non-remote sessions stay on local models.
 * @returns {() => void} disposer returned by the event registration
 */
export function registerScheduleAutomation(ctx, configureAgent) {
  if (!ctx || typeof ctx.on !== 'function') throw new TypeError('DSH Host context with events is required')
  if (typeof configureAgent !== 'function') throw new TypeError('Agent configurator is required')
  // Prepend so this wrapper stays outermost even when another Host integration
  // (for example the SDK JSON-RPC server) provides the session controller.
  return ctx.on('schedule/resolve-agent', async (sessionId, next) => {
    const agent = await next()
    try {
      await configureAgent(agent, { strict: true })
    } catch (error) {
      throw new Error(`remote-codex: automation task target ${sessionId} is unavailable: ${error?.message || error}`)
    }
    return agent
  }, { prepend: true })
}
