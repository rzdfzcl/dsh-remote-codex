// Rebuild the browser-only hosted task bundle embedded inside the existing
// DSH ModuleLoader factory. Run with esbuild 0.25.12 on PATH; no network or
// package installation is performed by this script.
import { spawnSync } from 'node:child_process'
import { readFileSync,writeFileSync } from 'node:fs'
const begin='// BEGIN GENERATED HOSTED TASK BROWSER'
const end='// END GENERATED HOSTED TASK BROWSER'
const run=spawnSync(process.env.ESBUILD_BINARY||'esbuild',[
  'src/hosted/dsh/hosted-dsh-browser-bootstrap.js','--bundle','--format=iife','--global-name=HostedDshBrowser','--platform=browser',
  '--target=es2022','--minify-syntax','--legal-comments=none',
],{cwd:new URL('../',import.meta.url),encoding:'utf8',maxBuffer:5*1024*1024})
if(run.error||run.status!==0)throw new Error('Hosted browser bundling failed: '+(run.error?.message||run.stderr))
const section=[begin,...run.stdout.trimEnd().split('\n'),end].map(line=>line?'    '+line:'').join('\n')
let source=readFileSync(new URL('../client.js',import.meta.url),'utf8')
const start=source.indexOf('    '+begin),stop=source.indexOf('    '+end)
if(start<0||stop<start)throw new Error('Hosted bundle markers not found')
source=source.slice(0,start)+section+source.slice(stop+('    '+end).length)
writeFileSync(new URL('../client.js',import.meta.url),source)
