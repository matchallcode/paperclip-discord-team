import {spawn} from 'node:child_process'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import test from 'node:test'
import {watchRemote} from './remote-stop.mjs'

async function launch(code,stopped=true,timeout=3000){
 const events=[]
 const child=spawn('python3',['-B','-c',code],{
  cwd:new URL('.',import.meta.url),env:{PATH:process.env.PATH,PDT_REMOTE_CONTROL:'1'},
  stdio:['ignore','pipe','ignore','pipe'],timeout:5000
 })
 watchRemote(child,()=>stopped,value=>events.push(value),{interval:10,timeout})
 const [status]=await once(child,'close')
 return [events,status]
}

test('only a private per-dispatch receipt can acknowledge the provider stop',async()=>{
 const [events,status]=await launch("import remote_stop as r; assert r.requested(2); r.receipt('worker')")
 assert.equal(status,0)
 assert.equal(events.length,1)
 assert.match(events[0],/OpenClaw/)
 const [unknown]=await launch("import remote_stop as r; assert r.requested(2); print('worker')")
 assert.match(unknown[0],/未能确认/)
})

test('normal completion never notifies and stuck workers have a bounded grace period',async()=>{
 assert.deepEqual(await launch("print('normal')",false),[[],0])
 const [events]=await launch('import time;time.sleep(4)',true,80)
 assert.equal(events.length,1)
 assert.match(events[0],/未能确认/)
})
