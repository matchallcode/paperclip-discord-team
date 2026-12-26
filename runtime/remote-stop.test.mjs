import {spawn} from 'node:child_process'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import test from 'node:test'
import {randomUUID} from 'node:crypto'
import {watchRemote,stopGrok} from './remote-stop.mjs'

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

test('Grok fences one run with an authenticated operator and never claims remote termination',async()=>{
 const [company,agent,binding,issue,run,user]=Array.from({length:6},()=>randomUUID())
 const target={company,agent,binding,issue,run,user}
 const path='/companies/'+company+'/agents/'+agent+'/grok-binding'
 const state={currentTask:{id:issue},binding:{id:binding,companyId:company,agentId:agent,
  providerKind:'grok_bot',assignment:{runId:run}}}
 const posts=[]
 let logged=false,receipt={stopped:true,remoteTerminationConfirmed:false}
 const operator={login:async()=>{logged=true},call:async(p,method,data)=>{
  assert.ok(logged)
  if(p==='/auth/get-session')return {value:{user:{id:user}}}
  if(p===path)return {value:state}
  posts.push([p,method,data])
  return {value:receipt}
 }}
 for(const changes of [{issue:randomUUID()},{user:'other'},{binding:randomUUID()},{run:null}]){
  assert.equal(await stopGrok({...target,...changes},operator),'unknown')
 }
 assert.deepEqual(posts,[])
 assert.equal(await stopGrok(target,operator),'grok')
 assert.deepEqual(posts,[[path+'/stop','POST',{expectedRunId:run}]])
 state.binding.assignment=null
 state.currentTask=null
 assert.equal(await stopGrok(target,operator),'grok') // queued before assignment
 receipt={stopped:true}
 assert.equal(await stopGrok(target,operator),'unknown')
 const [events]=await launch("import remote_stop as r; assert r.requested(2); r.receipt('grok')")
 assert.equal(events.length,1)
 assert.match(events[0],/无法确认 Grok 云电脑已停止/)
 assert.match(events[0],/重新验证/)
})
