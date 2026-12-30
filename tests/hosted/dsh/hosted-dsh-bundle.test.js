import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
let React,ReactDOM
try{React=require('react');ReactDOM=require('react-dom')}catch{}
test('generated hosted browser bundle loads within existing DSH client factory', {skip:!React||!ReactDOM},()=>{
  let factory
  const source=readFileSync(new URL('../../../client.js',import.meta.url),'utf8')
  runInNewContext(source,{window:{__ModuleLoader__:{load(value){factory=value.factory}}},console:{warn(){}}})
  assert.equal(typeof factory,'function')
  const result=factory(name=>{
    if(name==='react')return React
    if(name==='react-dom')return ReactDOM
    if(name==='@deepseek-ai/dsh-client-ui-goal/client')return {GoalBar(){}}
    throw new Error('Unexpected dependency '+name)
  })
  assert.equal(typeof result.apply,'function')
  assert.match(source,/HostedDshBrowser\.installHostedDshBrowser\(ctx,React,hostedTaskRequest\)/)
})
