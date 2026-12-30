// Concrete publisher for an explicitly approved hosted delivery. The trusted
// project config fixes one origin repository. No force push, no token logging,
// no redirects, no arbitrary API host. The outer delivery flow performs the
// human confirmation; this adapter must not be exposed as an unguarded action.
import { canonicalGitUrl } from '../projects/git-sync.js'
import { runLocalTaskGit } from './hosted-delivery.js'
const sha=value=>/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value||'')
const repository=value=>/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value||'')&&!value.includes('..')
const branch=value=>typeof value==='string'&&value.length>0&&value.length<=200&&!value.startsWith('-')&&!value.includes('..')&&!/[\x00-\x20~^:?*\[\\]/.test(value)

export function createHostedGitHubPublisher({workspace,repo,readToken,run=runLocalTaskGit,fetchImpl=fetch}){
 if(!repository(repo)||typeof workspace!=='string'||!workspace||typeof readToken!=='function')throw new Error('Trusted GitHub delivery binding required')
 const repoLower=repo.toLowerCase(),owner=repo.split('/')[0],root='https://api.github.com/repos/'+repo.split('/').map(encodeURIComponent).join('/')
 async function git(args){
  const result=await run(workspace,args)
  if(result?.code!==0)throw new Error('Hosted GitHub Git operation failed')
  return result.stdout||''
 }
 async function validate(target){
  if(target?.repository?.toLowerCase()!==repoLower||!branch(target.branch)||!branch(target.baseBranch)||!sha(target.head))throw new Error('Hosted delivery destination mismatch')
  const remote=(await git(['remote','get-url','--push','origin'])).trim()
  if(canonicalGitUrl(remote)!=='github.com/'+repoLower)throw new Error('Task Git origin does not match approved GitHub repository')
 }
 async function lookup(target){
  await validate(target)
  const ref='refs/heads/'+target.branch
  const rows=(await git(['ls-remote','--heads','origin',ref])).trim().split(/\r?\n/).filter(Boolean)
  if(!rows.length)return null
  const [oid,returned]=rows[0].split('\t')
  if(rows.length!==1||returned!==ref||!sha(oid))throw new Error('Remote branch identity unavailable')
  return oid
 }
 async function request(path,method='GET',body){
  const token=await readToken()
  if(typeof token!=='string'||!token||/[\s\x00-\x1f]/.test(token))throw new Error('GitHub publisher credential unavailable')
  const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}
  const options={method,headers,redirect:'error',signal:AbortSignal.timeout(30000)}
  if(body!==undefined){headers['Content-Type']='application/json';options.body=JSON.stringify(body)}
  const r=await fetchImpl(root+path,options)
  if(!r?.ok)throw new Error('GitHub delivery request failed ('+r?.status+')')
  return r.json()
 }
 function verifyPr(pr,target){
  if(pr?.head?.repo?.full_name?.toLowerCase()!==repoLower||pr.base?.repo?.full_name?.toLowerCase()!==repoLower||
     pr.head.ref!==target.branch||pr.base.ref!==target.baseBranch||!sha(pr.head.sha)||!Number.isSafeInteger(pr.number)||
     pr.html_url?.toLowerCase()!==('https://github.com/'+repo+'/pull/'+pr.number).toLowerCase())throw new Error('Pull request identity mismatch')
  return {branch:pr.head.ref,baseBranch:pr.base.ref,head:pr.head.sha,url:pr.html_url}
 }
 async function find(target){
  await validate(target)
  const query=new URLSearchParams({state:'open',head:owner+':'+target.branch,base:target.baseBranch,per_page:'100'})
  const rows=await request('/pulls?'+query)
  if(!Array.isArray(rows)||rows.length>1)throw new Error('Ambiguous existing pull request')
  return rows.length?verifyPr(rows[0],target):null
 }
 return{
  lookupBranch:lookup,
  async pushBranch(target){
   await validate(target)
   if(target.force!==false)throw new Error('Forced delivery prohibited')
   if((await git(['rev-parse','HEAD'])).trim()!==target.head)throw new Error('Local commit changed')
   if((await git(['symbolic-ref','HEAD'])).trim()!=='refs/heads/'+target.branch)throw new Error('Local branch changed')
   if(await lookup(target)!==(target.previousHead??null))throw new Error('Remote branch changed since review')
   await git(['push','--porcelain','origin',target.head+':refs/heads/'+target.branch])
  },
  findPullRequest:find,
  async createPullRequest(target){
   const prior=await find(target)
   if(prior)return prior
   if(await lookup(target)!==target.head)throw new Error('Published commit not verified')
   const title=String(target.message||'').split(/\r?\n/)[0].trim().slice(0,200)
   if(!title)throw new Error('Pull request title required')
   const pr=await request('/pulls','POST',{title,head:target.branch,base:target.baseBranch,body:'Approved hosted task delivery. Commit: '+target.head})
   return verifyPr(pr,target)
  },
 }
}
