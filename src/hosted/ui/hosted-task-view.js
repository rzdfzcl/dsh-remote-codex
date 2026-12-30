// Client-side state for DSH's hosted-task panel. A reconnect is not a failed
// task. Cursor state advances only after the caller durably applies events.
const valid = v => typeof v === 'string' && v.trim()
const validSeq = v => Number.isSafeInteger(v) && v >= 0
const statuses = new Set(['queued','preparing','submitting','running','waitingApproval','unconfirmed','cancelling','completed','failed','cancelled'])

export const hostedStatusLabel = (status, connected, review) => {
  if (!connected && !['completed', 'failed', 'cancelled'].includes(status)) return '连接中断，状态待确认'
  if (review) return ({
    environment: '环境命令结果未知，请人工核查',
    thread: '远程线程准备结果未知，请人工核查',
    legacy: '旧任务缺少准备记录，请人工核查',
  })[review] || '准备结果未知，请人工核查'
  return ({
    queued: '排队中', preparing: '准备环境', submitting: '已提交，等待回执',
    running: '远端运行中', waitingApproval: '等待审批', unconfirmed: '状态待确认',
    cancelling: '已请求取消，等待远端确认', completed: '已完成', failed: '失败', cancelled: '已取消',
  })[status] || '状态待确认'
}

export function createHostedTaskView({
  client, readCursor = async () => 0, applyEvents, onChange = () => {}, pageLimit = 100, maxPages = 10,
}) {
  if (!client || typeof applyEvents !== 'function' || !Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1000 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new Error('Invalid hosted view config')
  let project = null, generation = 0, inFlight, connected = false, rows = []
  const cursors = new Map()
  const snapshot = () => ({ project, connected, tasks: rows.map(row => ({ ...row, displayStatus: hostedStatusLabel(row.status, connected, row.preparationReview) })) })
  const emit = () => { onChange(snapshot()); return snapshot() }
  const check = (epoch, id) => epoch === generation && project === id
  async function syncTask(id, task, epoch) {
    const key = JSON.stringify([id, task.id])
    let cursor = cursors.has(key) ? cursors.get(key) : await readCursor(id, task.id)
    if (!validSeq(cursor) || cursor > task.sequence) throw new Error('Invalid stored hosted event cursor')
    for (let i = 0; i < maxPages && cursor < task.sequence; i++) {
      const batch = await client.events(id, task.id, cursor, pageLimit)
      if (!check(epoch, id)) return
      if (!Array.isArray(batch) || !batch.length || batch.length > pageLimit ||
          batch.some((event, index) => !validSeq(event?.sequence) || event.sequence !== cursor + index + 1)) {
        throw new Error('Hosted event sequence gap')
      }
      const upto = batch.at(-1).sequence
      // applyEvents must atomically persist events AND cursor; a rejected write
      // does not advance in-memory state and is retryable. The callback receives
      // the explicit project/task identity, never the current visual selection.
      await applyEvents({ projectId: id, taskId: task.id, events: batch, previousCursor: cursor, cursor: upto })
      if (!check(epoch, id)) return
      cursor = upto
      cursors.set(key, cursor)
    }
  }
  const refresh = () => {
    if (!project) return Promise.resolve(snapshot())
    const id = project, epoch = generation
    if (inFlight?.epoch === epoch) return inFlight.promise
    const work = async () => {
      try {
        const tasks = await client.list(id)
        if (!check(epoch, id)) return snapshot()
        if (!Array.isArray(tasks) || tasks.some(task => !valid(task?.id) || task.projectId !== id ||
          !statuses.has(task.status) || !validSeq(task.sequence)) || new Set(tasks.map(t => t.id)).size !== tasks.length) {
          throw new Error('Malformed hosted task list')
        }
        rows = tasks.map(task => ({ ...task }))
        connected = true
        emit()
        for (const task of tasks) {
          if (!check(epoch, id)) return snapshot()
          await syncTask(id, task, epoch)
        }
        if (!check(epoch, id)) return snapshot()
        return emit()
      } catch {
        if (check(epoch, id)) { connected = false; return emit() }
        return snapshot()
      }
    }
    const promise = work().finally(() => { if (inFlight?.epoch === epoch) inFlight = undefined })
    inFlight = { epoch, promise }
    return promise
  }
  return {
    snapshot,
    selectProject(id) {
      if (id !== null && !valid(id)) throw new Error('Invalid project')
      if (project !== id) { project = id; generation++; rows = []; connected = false; emit() }
      return refresh()
    },
    refresh,
    async requestCancel(taskId) {
      const id = project, epoch = generation
      if (!id || !rows.some(row => row.id === taskId)) throw new Error('Task no longer selected')
      await client.cancel(id, taskId)
      // Never synthesize a cancelled status; only the next remote record can.
      if (check(epoch, id)) return refresh()
      return snapshot()
    },
  }
}
