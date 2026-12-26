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
