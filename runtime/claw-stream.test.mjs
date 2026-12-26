import test from 'node:test'
import assert from 'node:assert/strict'
import {clawStream} from './live.mjs'
test('OpenClaw updates arrive before the answer with arbitrary pipe boundaries',async()=>{
 const updates=[],stream=clawStream(s=>updates.push(s))
 stream.write('{"progre')
 stream.write('ss":"started"}\n{"progress":"model"}\n')
 await new Promise(setImmediate)
 assert.equal(updates.length,2)
 stream.write('{"progress":"reply"}\n{"progress":"completed"}\n{"answer":"好"}')
 assert.deepEqual(await stream.finish(),{answer:'好'})
 assert.equal(updates.length,4)
})
test('OpenClaw never mirrors provider payloads or unknown labels',async()=>{
 const seen=[],s=clawStream(x=>seen.push(x))
 for(const value of [{progress:'__proto__'},{progress:'private'},{progress:'model',raw:'private'}])s.write(JSON.stringify(value)+'\n')
 s.write('{"error":"openclaw_timeout"}\n')
 assert.deepEqual(await s.finish(),{error:'openclaw_timeout'})
 assert.deepEqual(seen,[])
 assert.throws(()=>s.write('{"answer":"extra"}\n'))
 assert.throws(()=>clawStream().write('x'.repeat(100001)))
})
test('SDK steps and aggregated counts are bounded and validated',async()=>{
 const seen=[],stream=clawStream(s=>seen.push(s))
 for(const row of [{progress:'queued'},{progress:'context_assembled'},{progress:'usage',input:20,output:2,turns:1,bridgeCalls:0},{progress:'usage',input:'hidden',turns:0,output:0,bridgeCalls:0},{answer:'ok'}])stream.write(JSON.stringify(row)+'\n')
 await stream.finish()
 assert.equal(seen.length,3)
 assert.match(seen[2],/20/)
})
const issueId='00000000-0000-4000-8000-000000000001'
test('remote progress is scoped and pending comments cannot become answers',async()=>{
 for(const role of ['muse','dot','dot2']){
  const seen=[],stream=clawStream(s=>seen.push(s),role)
  const send=row=>stream.write(JSON.stringify(row)+'\n')
  if(role==='muse')send({pending:true,issueId})
  for(const progress of ['binding_verified','issue_bound','run_running','tool_report','share_pending'])send({progress})
  await new Promise(setImmediate)
  assert.equal(seen.length,5)
  assert.match(seen.at(-1),/等待正式完成/)
  for(const row of [{progress:'review_verified'},{progress:'tool_input',payload:'hidden'},
    {progress:'tool_count',count:81},{progress:'tool_count',count:'2'},{progress:'tool_count',count:1,text:'hidden'},
    {progress:'usage',input:1,output:1,turns:1,bridgeCalls:1},{progress:'tool_count',count:2},{answer:'ok',issueId}])send(row)
  assert.deepEqual(await stream.finish(),{answer:'ok',issueId})
  assert.equal(seen.length,6)
  assert.match(seen.at(-1),/2 次/)
 }
})
test('pending identity cannot be swapped and incomplete runs fail closed',async()=>{
 const s=clawStream(null,'muse')
 s.write(JSON.stringify({pending:true,issueId})+'\n')
 assert.throws(()=>s.write(JSON.stringify({answer:'wrong',issueId:issueId.slice(0,-1)+'2'})+'\n'))
 const timeout=clawStream(null,'dot2')
 timeout.write('{"progress":"share_pending"}\n')
 assert.deepEqual(await timeout.finish(),{error:'unavailable'})
})
test('OpenClaw accepts review workspace validation only from its own event set',async()=>{
 const seen=[],s=clawStream(x=>seen.push(x))
 s.write('{"progress":"review_verified"}\n{"progress":"tool_report"}\n{"progress":"tool_count","count":1}\n{"answer":"ok"}')
 await s.finish()
 assert.deepEqual(seen,['已校验审查回执'])
})
test('all cloud adapters bind the ID synchronously and keep it on timeout or HTTP errors',async()=>{
 for(const role of ['muse','dot','dot2','grok']){
  const prefix=role==='dot2'?'dot':role
  for(const code of ['http_403','http_429','http_502','pending_timeout','TimeoutError','URLError']){
   const seen=[],stream=clawStream(null,role,id=>seen.push(id))
   stream.write(JSON.stringify({pending:true,issueId})+'\n')
   assert.deepEqual(seen,[issueId])
   stream.write(JSON.stringify({error:prefix+'_'+code})+'\n')
   const name={TimeoutError:'timeout',URLError:'unavailable'}[code]??code
   assert.deepEqual(await stream.finish(),{error:prefix+'_'+name,issueId})
  }
  for(const error of ['bad_http_403',prefix+'_http_999',prefix+'_http_502 extra'])
   assert.throws(()=>clawStream(null,role).write(JSON.stringify({error})+'\n'))
 }
})

test('only scoped, bounded progress metadata may reach durable state',async()=>{
 const saved=[],labels=[],onIssue=()=>{}
 onIssue.checkpoint=s=>saved.push(s)
 const state={remaining:78,tools:2,cursors:{[issueId]:18},seen:['slow_worker']}
 const stream=()=>clawStream(l=>labels.push(l),'muse',onIssue)
 const pending=JSON.stringify({pending:true,issueId})+'\n'
 const frame=p=>JSON.stringify({progressState:p})+'\n'
 assert.throws(()=>stream().write(frame(state)))
 for(const invalid of [{tools:82},{cursors:{raw:18}},{seen:['private']},{raw:'private'}]){
  assert.throws(()=>stream().write(pending+frame({...state,...invalid})))
 }
 const s=stream()
 s.write(pending+frame(state)+'{"error":"muse_pending_timeout"}\n')
 await s.finish()
 assert.deepEqual(saved,[state])
 assert.deepEqual(labels,[])
})

test('long cloud timelines edit one rolling Discord message with relative time',async()=>{
 const {timeline}=await import('./live.mjs')
 const cards=[]
 const push=timeline({
  async postMessage(r,t,{content}){cards.push(content);return {id:cards.length}},
  async editMessage(r,t,id,{content}){cards[id-1]=content}
 },'dot2','thread','Dot 2',()=>false)
 for(let i=0;i<40;i++)await push('step '+i)
 assert.match(cards[0],/<t:\d+:R>/)
 await push('finished',true)
 assert.equal(cards.length,1)
 assert.match(cards[0],/40 · step 39\n41 · finished/)
 assert.doesNotMatch(cards[0],/<t:|step 0/)
})

test('restarting a remote follow edits its existing card with original start and labels',async()=>{
 const {timeline}=await import('./live.mjs')
 const messages=[],id='123456789012345678'
 let saved
 const discord={
  async postMessage(r,t,{content}){messages.push(content);return {id}},
  async editMessage(r,t,mid,{content}){assert.equal(mid,id);messages[0]=content}
 }
 const open=()=>timeline(discord,'muse','thread','Muse',()=>false,{saved,commit:s=>{saved=structuredClone(s)}})
 const first=open()
 await first('已关联远端任务')
 await first('远端运行已排队')
 assert.equal(saved?.mid,id)
 saved.start=1234567890
 const resumed=open()
 await resumed('远端运行中')
 assert.match(messages[0],/<t:1234567890:R>/)
 await resumed('已收到回复',true)
 assert.equal(messages.length,1)
 assert.match(messages[0],/1 · 已关联远端任务\n2 · 远端运行已排队\n3 · 远端运行中\n4 · 已收到回复/)
})
