import test from 'node:test'
import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
import {install} from './team.mjs'

const issue='00000000-0000-4000-8000-000000000001'
const changed='00000000-0000-4000-8000-000000000002'
function fixture(t,handler){
 const h=harness(),calls=[]
 t.after(()=>h.db.close())
 const {guildId,parentChannelId}=h.runtime.config.discord
 const runtime=install({...h.runtime,coordinator:{inboundRouter:{handleInboundMessage:async()=>{}}}},
  async(role,text,sid,choice,progress,patch,recover,cloud,stop,notify,issueId,onIssue)=>{
   const call={role,text,sid,recover,issueId,onIssue,stop}
   calls.push(call)
   return handler(call,calls.length)
  },assert.fail,assert.fail)
 const router=runtime.coordinator.inboundRouter
 const message=h.id()
 const send=async command=>{
  const tag=h.bots.dot.botUserId
  await router.handleInboundMessage({receivedByBot:'paperclip',message:{
   guildId,id:command?h.id():message,channelId:command?message:parentChannelId,author:{id:h.owner,bot:false},
   mentions:command?[]:[{id:tag}],content:command||'<@'+tag+'> 核对文档，不委派',timestamp:new Date().toISOString()
  }})
  await h.tick()
 }
 const data=()=>JSON.parse(h.row(message).payload)
 const put=(d,state='running')=>h.db.prepare('update team_discussion set payload=?,state=? where message=?')
    .run(JSON.stringify(d),state,message)
 return {h,runtime,send,calls,data,put,message}
}

test('receipt is durable before the first worker exits, survives repeated windows and still accepts stop',async t=>{
 let finish,stop
 const f=fixture(t,async(call,n)=>{
  if(n===1){
   call.onIssue(issue)
   assert.equal(f.data().remoteCalls[call.sid].issueId,issue)
  }
  if(n<=2)return {error:'dot_pending_timeout',issueId:issue}
  stop=call.stop
  return new Promise(resolve=>{finish=resolve})
 })
 await f.send()
 assert.deepEqual(f.calls.map(c=>[c.recover,c.issueId]),[[false,undefined],[true,issue],[true,issue]])
 assert.equal(new Set(f.calls.map(c=>c.sid)).size,1)
 await f.send('状态')
 assert.match(f.h.sent.at(-1).content,/续查中/)
 assert.ok(!f.h.sent.at(-1).content.includes(issue))
 await f.send('停止')
 assert.equal(stop(),true)
 finish({answer:'late',issueId:issue})
 await f.h.tick()
 assert.equal(f.h.row(f.message).state,'stopped')
 assert.ok(!f.h.sent.some(m=>m.content.includes('late')))
})

for(const legacy of [true,false])test('restart resumes only a dispatched issue past 45 minutes, legacy='+legacy,async t=>{
 let snapshot
 const f=fixture(t,async(call,n)=>{
  if(n===1){
   call.onIssue(issue)
   snapshot=f.data()
  }
  return {answer:'checked',issueId:issue}
 })
 await f.send()
 snapshot.adaptive.startedAt-=3600000
 if(legacy)delete snapshot.remoteCalls
 f.put(snapshot)
 f.h.sent.length=0
 f.runtime.resumeTeam()
 await f.h.tick()
 assert.equal(f.calls.length,2)
 assert.equal(f.calls[1].recover,true)
 assert.equal(f.calls[1].issueId,legacy?undefined:issue)
 assert.equal(f.calls[1].sid,f.calls[0].sid)
 assert.equal(f.data().issues['1:dot'],issue)
 assert.equal(f.h.row(f.message).state,'done')
 assert.equal(f.h.sent.filter(m=>m.role==='dot').length,1)
})

test('an explicit old timeout recovery uses the frozen prompt and cannot create another issue',async t=>{
 let snapshot
 const f=fixture(t,async(call,n)=>{
  if(n===1)snapshot=f.data()
  return {answer:'checked',issueId:issue}
 })
 await f.send()
 snapshot.adaptive.startedAt-=3600000
 snapshot.adaptive.status='paused'
 snapshot.adaptive.reason='missing_answer'
 snapshot.fail['1:dot']='dot_pending_timeout'
 delete snapshot.remoteCalls
 f.put(snapshot,'done')
 await f.send('继续跟踪')
 assert.equal(f.calls.length,2)
 assert.equal(f.calls[1].recover,true)
 assert.equal(f.calls[1].text,f.calls[0].text)
 assert.equal(f.data().issues['1:dot'],issue)
 await f.send('继续跟踪')
 assert.equal(f.calls.length,2)
})

test('a changed remote receipt cannot replace the bound identity or publish an answer',async t=>{
 const f=fixture(t,async call=>{
  call.onIssue(issue)
  return {answer:'wrong task',issueId:changed}
 })
 await f.send()
 assert.equal(f.data().issues['1:dot'],issue)
 assert.equal(f.data().fail['1:dot'],'remote_scope')
 assert.ok(!f.h.sent.some(m=>m.content.includes('wrong task')))
})

test('a live provider poll does not monopolize the same agent on a different thread',async t=>{
 let finish
 const f=fixture(t,async(call,n)=>{
  if(n===1){
   call.onIssue(issue)
   return new Promise(resolve=>{finish=resolve})
  }
  return {answer:'second result',issueId:changed}
 })
 await f.send()
 const {guildId,parentChannelId}=f.h.runtime.config.discord
 const tag=f.h.bots.dot.botUserId,id=f.h.id()
 await f.runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot:'paperclip',message:{
  guildId,id,channelId:parentChannelId,author:{id:f.h.owner,bot:false},mentions:[{id:tag}],
  content:'<@'+tag+'> 第二个项目，不委派',timestamp:new Date().toISOString()
 }})
 await f.h.tick()
 assert.equal(f.h.row(id).state,'done')
 assert.equal(f.h.row(f.message).state,'running')
 finish({answer:'first result',issueId:issue})
 await f.h.tick()
 assert.equal(f.h.row(f.message).state,'done')
 assert.notEqual(f.calls[0].sid,f.calls[1].sid)
})

test('completed cloud task missing a receipt releases the discussion and permits lookup only',async t=>{
 const f=fixture(t,async(call,n)=>{
  call.onIssue(issue)
  if(n===1)return {error:'dot_result_missing',issueId:issue}
  return {answer:'verified',issueId:issue}
 })
 await f.send()
 assert.equal(f.calls.length,1)
 assert.equal(f.h.row(f.message).state,'done')
 assert.equal(f.data().adaptive.reason,'missing_answer')
 assert.equal(f.data().remoteCalls[f.calls[0].sid].active,false)
 assert.ok(f.h.sent.some(x=>x.content.includes('继续跟踪')))
 await f.send('继续跟踪')
 assert.equal(f.calls.length,2)
 assert.equal(f.calls[1].recover,true)
 assert.equal(f.calls[1].issueId,issue)
 assert.equal(f.data().answers['1:dot'],'verified')
})

test('progress metadata survives poll windows and restart but contains no provider text',async t=>{
 const progressState={seen:['issue_bound','slow_worker'],cursors:{[changed]:4},remaining:79,tools:1}
 let snapshot
 const f=fixture(t,async(call,n)=>{
  if(n===1){
   call.onIssue(issue)
   call.onIssue.checkpoint(progressState)
   snapshot=f.data()
   return {error:'dot_pending_timeout',issueId:issue}
  }
  return {answer:'checked',issueId:issue}
 })
 await f.send()
 const state=snapshot.remoteCalls[f.calls[0].sid]
 assert.ok(state.lastProgressAt>0)
 assert.deepEqual(state.progressState,progressState)
 assert.deepEqual(f.calls[1].onIssue.progressState,progressState)
 f.put(snapshot)
 f.runtime.resumeTeam()
 await f.h.tick()
 assert.equal(f.calls[2].issueId,issue)
 assert.deepEqual(f.calls[2].onIssue.progressState,progressState)
})
