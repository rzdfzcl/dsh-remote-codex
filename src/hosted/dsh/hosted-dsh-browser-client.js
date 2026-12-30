const valid = v => typeof v === 'string' && v.trim() && v.length <= 512
const allowed = ['settings','list','enqueue','read','events','rounds','continueTask','cancel','approvals','decideApproval','changes','previewDelivery','confirmDelivery']
// Browser-side component adapter. invoke is the DSH authenticated connection
// method; only the selected local workspace and a named operation are sent.
export function createHostedDshBrowserClient(invoke, workspaceId) {
  if (typeof invoke !== 'function' || !valid(workspaceId)) throw new Error('Invalid authenticated DSH client')
  const action = name => (_projectId,...args) => invoke({workspaceId,action:name,args})
  return Object.fromEntries([...allowed].map(name=>[name,action(name)]))
}
