import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createHostedTaskPanel } from '../../../src/hosted/ui/hosted-task-panel.js'
const require = createRequire(import.meta.url)
let React, renderToStaticMarkup
try { React = require('react'); ({ renderToStaticMarkup } = require('react-dom/server')) } catch {}

test('hosted task panel renders accessible disconnected state without exposing credentials', { skip: !React || !renderToStaticMarkup }, () => {
  const Panel = createHostedTaskPanel(React)
  const markup = renderToStaticMarkup(React.createElement(Panel, {
    client: {}, projectId: 'project', readCursor() { return 0 }, applyEvents() {},
  }))
  assert.match(markup, /aria-label="托管任务"/)
  assert.match(markup, /尚未确认远端状态/)
  assert.match(markup, /disabled=""[^>]*>提交任务/)
  assert.doesNotMatch(markup, /token|password|secret/i)
})

test('project with denied approvals still receives durable task events',async()=>{
  const {readHostedTaskDetails}=await import('../../../src/hosted/ui/hosted-task-panel.js')
  let approvals=0
  const client={async read(){return{sequence:90}},async approvals(){approvals++;throw new Error('403')},
    async events(project,id,cursor,limit){assert.deepEqual([project,id,cursor,limit],['p','t',40,50]);return [{sequence:90}]}}
  assert.deepEqual(await readHostedTaskDetails(client,'p','t',false),{approvals:[],events:[{sequence:90}]})
  assert.equal(approvals,0)
  assert.deepEqual(await readHostedTaskDetails(client,'p','t',true),{approvals:[],events:[{sequence:90}]})
  assert.equal(approvals,1)
})
