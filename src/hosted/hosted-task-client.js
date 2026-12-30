// DSH backend client for a loopback SSH forward, not a browser/public API.
export function createHostedTaskClient({ port, token, fetchImpl = fetch }) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 ||
      typeof token !== 'string' || !token || /\s/.test(token) || token.length > 4096) throw new Error('Invalid hosted connection')
  const segment = value => {
    if (typeof value !== 'string' || !value || value === '.' || value === '..' || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid identifier')
    return encodeURIComponent(value)
  }
  const root = project => `http://127.0.0.1:${port}/v1/projects/${segment(project)}/tasks`
  async function request(url, body) {
    const headers = { authorization: 'Bearer ' + token, accept: 'application/json' }
    const options = { headers, redirect: 'error', signal: AbortSignal.timeout(30000) }
    if (body !== undefined) {
      options.method = 'POST'
      headers['content-type'] = 'application/json'
      options.body = JSON.stringify(body)
    }
    const response = await fetchImpl(url, options)
    const data = await response.json()
    if (!response.ok || data?.ok !== true) throw new Error('Hosted task request failed (' + response.status + ')')
    return data.result
  }
  const task = (project, id) => root(project) + '/' + segment(id)
  return {
    settings: project => request(root(project).replace(/\/tasks$/,'/settings')),
    list: project => request(root(project)),
    enqueue: (project, requestId, payload) => request(root(project), { requestId, payload }),
    read: (project, id) => request(task(project, id)),
    events: (project, id, cursor = 0, limit = 100) => request(task(project, id) + '/events?' + new URLSearchParams({ cursor, limit })),
    rounds: (project, id) => request(task(project, id) + '/rounds'),
    continueTask: (project, id, requestId, payload) => request(task(project,id) + '/continue', { requestId, payload }),
    changes:(project,id,path)=>request(task(project,id)+'/changes',{path}),
    previewDelivery:(project,id,paths,message)=>request(task(project,id)+'/delivery-preview',{paths,message}),
    confirmDelivery:(project,id,approval)=>request(task(project,id)+'/delivery-confirm',approval),
    cancel: (project, id) => request(task(project, id) + '/cancel', {}),
    approvals: (project, id) => request(task(project, id) + '/approvals'),
    decideApproval: (project, id, requestId, decision) => request(task(project, id) + '/approvals/' + segment(requestId) + '/decision', { decision }),
  }
}
