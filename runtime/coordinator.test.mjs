import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,writeFileSync,rmSync,renameSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {createServer} from 'node:http'
import {coordinatorFor} from './coordinator.mjs'
import {createProvider} from './coordinator-api.mjs'
import {harness} from './offline-fixture.mjs'

function temp(t){
 const dir=realpathSync(mkdtempSync(tmpdir()+'/pdt-local-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 return dir
}
const reply={choices:[{finish_reason:'stop',message:{content:'{"intent":"review","merge":"hold"}'}}]}
test('local compatible endpoint accepts structured response via real loopback HTTP',async t=>{
 const server=createServer((req,res)=>{
  assert.equal(req.url,'/v1/chat/completions')
  let body=''
  req.on('data',v=>body+=v)
  req.on('end',()=>{
   assert.equal(JSON.parse(body).model,'qwen4')
   res.end(JSON.stringify(reply))
  })
 })
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(()=>server.close())
 const api=createProvider({config:{local:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',model:'qwen4'}}})
 assert.equal((await api.classify('讨论登录')).source,'local')
})
test('project allowlist and monthly count survive hot reconfiguration, never persist secret',async t=>{
 const dir=temp(t),file=dir+'/coordinator.json',db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 const used=[]
 const api=coordinatorFor(db,{file,load:async()=>String(used.length+1),fetchImpl:async(url,opts)=>{
  used.push(opts.headers.Authorization)
  return Response.json(reply)
 }})
 const update=()=>{
  writeFileSync(file+'.tmp',JSON.stringify({cloud:{keychain:true,enabled:true,model:'demo',monthlyLimit:2,projects:['demo']}}),{mode:0o600})
  renameSync(file+'.tmp',file)
 }
 assert.equal(await api.classify('demo','讨论一下'),null)
 update()
 assert.equal(await api.classify('private','讨论一下'),null)
 assert.equal(await api.classify('demo','仅本地处理'),null)
 assert.equal((await api.classify('demo','讨论一下')).source,'cloud')
 update()
 assert.equal((await api.classify('demo','分析一下')).merge,'hold')
 assert.equal(await api.classify('demo','其他要求'),null)
 assert.deepEqual(used,['Bearer 1','Bearer 2'])
 assert.match(api.status(),/2\/2/)
})
async function setup(t){
 const root=temp(t),projectFile=root+'/projects.json'
 writeFileSync(projectFile,JSON.stringify({demo:root}),{mode:0o600})
 const seen=[]
 const advisor={status:()=> '本地推理',classify:async(alias,text)=>{
   seen.push([alias,text])
   return {intent:'discuss',source:'local',merge:'hold'}
 }}
 const h=harness({projectFile,advisor,parallelInfo:{ok:true,baseSha:'a'.repeat(40),outline:'a.ts'}})
 t.after(()=>h.db.close())
 const {guildId:guild,parentChannelId:parent}=h.runtime.config.discord
 h.runtime.ownerFile=root+'/owner.json'
 writeFileSync(h.runtime.ownerFile,JSON.stringify({enabled:true,guild,parent,initiator:h.owner}),{mode:0o600})
 const models={codex:{model:'gpt-6.3-astra',effort:'medium'},antigravity:{model:'gemini-4-neon',effort:'xhigh'}}
 h.db.prepare('insert into team_models values(?,?,?)').run(h.owner,JSON.stringify(models),h.id())
 const thread=await h.send('本机 demo 测试')
 return {...h,thread,seen}
}
test('one persisted dispatch, coordinator downgrade to read only, scoped local handoff',async t=>{
 const h=await setup(t)
 const id=await h.send('协调 修复登录模块',h.thread,false)
 const data=JSON.parse(h.row(id).payload)
 assert.equal(data.routing.source,'local')
 assert.equal(data.parallelRead,true)
 assert.equal(data.mergeHeld,true)
 assert.equal(h.seen.length,1)
 assert.equal(h.row(id).state,'done')
 assert.deepEqual(h.operations,['parallel-read'])
 assert.ok(data.parallelDelivery['parallel:codex'].digest)
 const m=await h.send('协调 修复登录，不要推送',h.thread,false)
 assert.equal(h.row(m).state,'done')
 assert.match(h.executions.at(-1).input.local.prompt,/禁止发布/)
 assert.equal(h.seen.length,1)
})
test('hold is owner bound and durable without changing running payload',async t=>{
 const h=await setup(t)
 h.db.prepare("update team_discussion set state='running',payload=json_set(payload,'$.autonomy',json(?)) where message=?").run('{"agentMerge":true}',h.thread)
 h.runtime.holdMerge(h.thread,h.other,h.thread)
 assert.equal(h.runtime.isMergeHeld(h.thread),false)
 await h.send('暂停合并',h.thread,false)
 assert.equal(h.runtime.isMergeHeld(h.thread),true)
 assert.equal(h.row(h.thread).state,'running')
})
test('explicit team syntax must honor a read-only request even with a fix keyword',async t=>{
 const h=await setup(t)
 const id=await h.send('本机团队 demo 只读检查这个修复方案，不要推送',h.thread)
 assert.equal(h.row(id).state,'done')
 assert.equal(JSON.parse(h.row(id).payload).parallelRead,true)
 assert.deepEqual(h.operations,['parallel-read'])
})
import {holdMerge} from './task-policy.mjs'
test('human hold language and project-scoped offline instructions',async t=>{
 for(const phrase of ['合并前让我看一下','直接提PR就好，合并留给我','等待我点头后再合并'])assert.ok(holdMerge(phrase))
 const file=temp(t)+'/coordinator.json',db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 writeFileSync(file,JSON.stringify({cloud:{enabled:true,model:'demo',keychain:true,projects:['demo'],monthlyLimit:9}}),{mode:0o600})
 let calls=0
 const api=coordinatorFor(db,{file,fetchImpl:async()=>{calls++;return Response.json(reply)},load:async()=>'test'})
 for(const text of ['仅限本地分析，不能上云','本任务不要调用云端 API，检查代码','No cloud please','不准外发','local only'])assert.equal(await api.classify('demo',text),null)
 assert.equal(calls,0)
})

function lockedSetup(t, {local=true, cloud=true, load, fetchImpl}={}){
 const file=temp(t)+'/coordinator.json',db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 const settings={
  cooldownMs:200,
  ...(local?{local:{keychain:true,model:'local',baseUrl:'http://10.10.10.2:8000/v1'}}:{}),
  ...(cloud?{cloud:{keychain:true,enabled:true,projects:['demo'],monthlyLimit:5,model:'demo'}}:{})
 }
 writeFileSync(file,JSON.stringify(settings),{mode:0o600})
 let clock=Date.UTC(2026,11,1)
 const lookups=[],calls=[]
 const api=coordinatorFor(db,{file,now:()=>clock,
  load:async name=>{lookups.push(name);return load(name)},
  fetchImpl:async(url,o)=>{
   calls.push([new URL(url).hostname,o.headers.Authorization])
   return fetchImpl?fetchImpl(url,o):Response.json(reply)
  }})
 return {api,lookups,calls,advance:ms=>clock+=ms,file}
}

test('OpenAI Keychain unlock recovers without restart or failed-read billing',async t=>{
 let key
 const {api,lookups,calls,advance}=lockedSetup(t,{local:false,load:()=>{
  if(!key)throw Error('locked')
  return key
 }})
 assert.equal(await api.classify('demo','讨论一下'),null)
 assert.match(api.status(),/云端钥匙串不可用/)
 key='cloud-key'
 advance(199)
 assert.equal(await api.classify('demo','稍后重试'),null)
 assert.deepEqual(lookups,['openai'])
 assert.deepEqual(calls,[])
 advance(1)
 assert.equal((await api.classify('demo','再试'))?.source,'cloud')
 assert.deepEqual(calls,[['api.openai.com','Bearer cloud-key']])
 assert.match(api.status(),/云端备用.*1\/5/)
 assert.doesNotMatch(api.status(),/不可用/)
})

test('Windows key failure never sends unauthenticated requests and falls back only when authorized',async t=>{
 let windows=''
 const {api,lookups,calls,advance}=lockedSetup(t,{load:n=>n==='windows'?windows:'cloud-key'})
 assert.equal(await api.classify('private','讨论'),null)
 assert.deepEqual(lookups,['windows'])
 assert.equal((await api.classify('demo','讨论'))?.source,'cloud')
 assert.match(api.status(),/本地钥匙串不可用/)
 windows='wired-key'
 advance(200)
 assert.equal((await api.classify('demo','讨论'))?.source,'local')
 assert.deepEqual(lookups,['windows','openai','windows'])
 assert.deepEqual(calls,[['api.openai.com','Bearer cloud-key'],['10.10.10.2','Bearer wired-key']])
 assert.match(api.status(),/本地推理/)
 assert.doesNotMatch(api.status(),/不可用/)
})

test('cloud key outage cannot suppress local recovery or bypass independent cooldowns',async t=>{
 let working=false
 const {api,lookups,calls,advance}=lockedSetup(t,{
  load:n=>n==='windows'?'wired-key':null,
  fetchImpl:async(url,o)=>{
   if(!working)throw Error('offline')
   return Response.json(o.body?reply:{data:[{id:'local'}]})
  }
 })
 assert.equal(await api.classify('demo','讨论'),null)
 assert.match(api.status(),/云端钥匙串不可用/)
 advance(199)
 assert.equal(await api.classify('demo','讨论'),null)
 assert.equal(calls.length,1)
 working=true
 advance(1)
 assert.equal((await api.classify('demo','讨论'))?.source,'local')
 assert.equal(calls.length,4)
 assert.deepEqual(lookups,['windows','openai'])
 assert.doesNotMatch(api.status(),/不可用/)
})

test('a rejected key is reread only after cooldown and never replays the billable request',async t=>{
 let key='old'
 const {api,advance,lookups,calls}=lockedSetup(t,{local:false,load:()=>key,
  fetchImpl:async(url,o)=>o.headers.Authorization==='Bearer old'?new Response(null,{status:401}):Response.json(reply)})
 assert.equal(await api.classify('demo','讨论'),null)
 key='new'
 advance(199)
 assert.equal(await api.classify('demo','稍后'),null)
 assert.equal(calls.length,1)
 advance(1)
 assert.equal((await api.classify('demo','新请求'))?.source,'cloud')
 assert.deepEqual(lookups,['openai','openai'])
 assert.deepEqual(calls,[['api.openai.com','Bearer old'],['api.openai.com','Bearer new']])
 assert.match(api.status(),/云端备用.*2\/5/)
})

test('pending Keychain reads are single-flight and cannot outlive project permission',async t=>{
 const key=Promise.withResolvers()
 const {api,lookups,calls,file}=lockedSetup(t,{local:false,load:()=>key.promise})
 const first=api.classify('demo','讨论')
 assert.equal(await api.classify('demo','并发'),null)
 assert.deepEqual(lookups,['openai'])
 writeFileSync(file,'{}')
 key.resolve('old-key')
 assert.equal(await first,null)
 assert.deepEqual(calls,[])
 assert.match(api.status(),/未配置/)
})

test('automatic team size only narrows unassigned read-only requests',async t=>{
 const h=await setup(t)
 h.runtime.advisor.classify=async()=>({intent:'discuss',merge:'hold',source:'local',team:'codex'})
 for(const [prompt,count] of [['协调 看看后端的调用关系',1],['协调 分别看看后端的调用关系',2]]){
  const id=await h.send(prompt,h.thread,false)
  assert.equal(h.row(id).state,'done')
  const d=JSON.parse(h.row(id).payload)
  assert.equal(Object.keys(d.parallelDelivery).length,count)
  assert.ok(d.parallelDelivery['parallel:codex'])
 }
})
test('rich evidence stays wired and model changes invalidate pending analysis',async t=>{
 let calls=0,change=false
 const file=temp(t)+'/coordinator.json',db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 writeFileSync(file,JSON.stringify({local:{model:'wired',baseUrl:'http://10.10.10.2:8080/v1'},cloud:{enabled:true,model:'cloud',keychain:true,projects:['demo'],monthlyLimit:1}}),{mode:0o600})
 const a=coordinatorFor(db,{file,fetchImpl:async(url,o)=>{
  calls++
  assert.match(url,/10\.10\.10\.2/)
  const data=JSON.parse(o.body)
  if(calls===1)assert.equal(data.messages[1].content[1].type,'image_url')
  if(change)writeFileSync(file,'{}')
  return Response.json({choices:[{finish_reason:'stop',message:{content:'details'}}]})
 }})
 assert.equal(await a.analyze('vision','demo','shot',{image:'https://invalid'}),null)
 assert.equal(await a.analyze('preflight','demo','token=value'),null)
 assert.equal(await a.analyze('memory','demo','a'.repeat(12001)),null)
 assert.equal((await a.analyze('vision','demo','shot',{image:'data:image/png;base64,eA=='})).source,'local')
 change=true
 assert.equal(await a.analyze('memory','demo','summary'),null)
 assert.equal(calls,2)
})
