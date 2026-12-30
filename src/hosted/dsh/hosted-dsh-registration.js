// Opt-in connection.fetch route. Unlike a generic web-server route, this
// requires the DSH host to supply its verified connection/session identity.
// The browser cannot supply an account id or remote binding in its body.
export function registerHostedDshConnection(connection, proxy, authenticateRequest) {
  if (typeof connection?.fetch?.register !== 'function' || typeof proxy?.request !== 'function' ||
      typeof authenticateRequest !== 'function') throw new Error('Authenticated DSH connection required')
  return connection.fetch.register({
    path: '/api/dsh-remote-codex/hosted-task', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const json = (body,status) => Response.json(body,{status,headers:{'cache-control':'no-store'}})
      if (request.method !== 'POST') return json({ok:false,error:'Method not allowed'},405)
      let identity
      try { identity = await authenticateRequest(request) } catch {}
      if (!identity) return json({ok:false,error:'Authentication required'},401)
      let body
      try {
        const text = await request.text()
        if (text.length > 2 * 1024 * 1024 + 4096) return json({ok:false,error:'Request too large'},413)
        body = JSON.parse(text)
      } catch { return json({ok:false,error:'Invalid request'},400) }
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(key=>!['workspaceId','action','args','expectedProjectId'].includes(key))) return json({ok:false,error:'Invalid request'},400)
      try {
        const result = await proxy.request(identity,body.workspaceId,body.action,body.args,
          ...(body.expectedProjectId===undefined?[]:[body.expectedProjectId]))
        return json({ok:true,result},200)
      } catch {
        return json({ok:false,error:'Hosted operation not confirmed'},400)
      }
    },
  })
}
