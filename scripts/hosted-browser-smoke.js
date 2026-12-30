// Optional browser leg of hosted-dsh-runtime-smoke.py. Only the throwaway
// loopback DSH profile is reachable, with no configured SSH server or token.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const {chromium}=createRequire(import.meta.url)('playwright-core')
const {base,cookies}=JSON.parse(readFileSync(0,'utf8'))
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/)
const browser=await chromium.launch({channel:process.platform==='win32'?'msedge':'chrome',headless:true})
try {
  const context=await browser.newContext({locale:'zh-CN'})
  await context.addCookies(cookies)
  const page=await context.newPage()
  await page.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort())
  const failures=[]
  page.on('pageerror',error=>failures.push(error.name))
  const requests=[]
  page.on('request',req=>{
    if(req.url()===base+'/api/dsh-remote-codex/hosted-task')requests.push(req.postDataJSON())
  })
  await page.goto(base)
  await page.getByRole('treeitem',{name:'synthetic-workspace'}).waitFor()
  const intro=page.getByRole('dialog',{name:'预览版说明'})
  try{await intro.waitFor({timeout:3000})}catch{}
  if(await intro.isVisible())await intro.getByRole('button',{name:'继续'}).click()
  await page.getByRole('button',{name:'账号菜单'}).click()
  await page.getByRole('menuitem',{name:'设置',exact:true}).click()
  await page.getByRole('button',{name:'远程任务',exact:true}).click()
  const selector=page.getByRole('combobox',{name:'服务器与项目'})
  await selector.waitFor()
  assert.match(await selector.innerText(),/smoke-project/)
  const pane=page.getByRole('region',{name:'托管任务'})
  await pane.getByText('尚未确认远端状态').waitFor()
  await pane.getByRole('textbox').fill('Do not submit')
  assert.ok(await pane.getByRole('button',{name:'提交任务'}).isDisabled())
  await pane.getByRole('button',{name:'刷新'}).click()
  await page.waitForTimeout(500)
  assert.ok(requests.some(r=>r.action==='settings'))
  assert.ok(requests.some(r=>r.action==='list'))
  assert.ok(requests.every(r=>r.expectedProjectId==='smoke-project' && ['settings','list'].includes(r.action)))
  assert.deepEqual(failures,[])
  console.log('PASS: DSH settings rendered the hosted workspace and blocked submission with no remote connection.')
  // Replace only the task transport with synthetic responses. There is no
  // publisher in this fixture and no request can reach an external service.
  const projectId='smoke-project'
  const task={id:'review-123',round:1,sequence:0,status:'completed',projectId}
  const destination={repository:'demo/project',baseBranch:'main'}
  const meta={base:'a'.repeat(40),head:'b'.repeat(40),branch:'dsh/task-review'}
  const files=[{path:'committed.txt',committed:true},{path:'文件 名称.txt',untracked:true},{path:'leave.txt',working:true}]
  await page.route(base+'/api/dsh-remote-codex/hosted-task',route=>{
    const {action,args}=route.request().postDataJSON()
    const results={
      settings:{projectId,delivery:destination,concurrency:2,capabilities:{deliverPreview:true,deliver:true}},
      list:[task],read:task,events:[],
      changes:args[1]?{...meta,path:args[1],working:'+selected content'}:{...meta,files},
      previewDelivery:{...meta,destination,selected:args[1],message:args[2],diff:'+reviewed',newFileDiffs:[]},
    }
    if(!Object.hasOwn(results,action))return route.abort()
    return route.fulfill({json:{ok:true,result:results[action]}})
  })
  await pane.getByRole('button',{name:/review-1/}).click()
  const review=pane.getByRole('region',{name:'审阅变更'})
  await review.getByRole('button',{name:'查看变更'}).click()
  const required=review.getByRole('checkbox',{name:'交付 committed.txt'})
  await required.waitFor()
  assert.ok(await required.isChecked() && await required.isDisabled())
  await review.getByRole('button',{name:files[1].path}).click()
  await review.getByText('+selected content').waitFor()
  await review.getByRole('checkbox',{name:'交付 '+files[1].path}).check()
  await review.getByRole('textbox').fill('review only')
  await review.getByRole('button',{name:'预览交付'}).click()
  const publish=review.getByRole('button',{name:/确认提交/})
  await publish.waitFor()
  assert.deepEqual(requests.find(r=>r.action==='previewDelivery').args,[task.id,files.slice(0,2).map(f=>f.path),'review only'])
  await review.getByRole('checkbox',{name:'交付 leave.txt'}).check()
  await publish.waitFor({state:'hidden'})
  assert.ok(!requests.some(r=>r.action==='confirmDelivery'))
  assert.deepEqual(failures,[])
  console.log('PASS: browser inspected changes, preserved exact paths and invalidated stale delivery confirmation using a fixture.')
} finally {
  await browser.close()
}
