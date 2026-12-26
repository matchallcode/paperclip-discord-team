import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {bind} from './workspace.mjs'

import test from 'node:test'
import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
import {recoverThreads,startupGap} from './gap.mjs'
import {dispatchableMuse} from './team-runtime.mjs'

function setup(t){
 const h=harness()
 t.after(()=>h.db.close())
 const {config,discord,coordinator}=h.runtime
 config.bots.paperclip.hasMessageContentIntent=true
 const {guildId,parentChannelId}=config.discord
 const thread=h.id(),now=Date.now(),page=[],routed=[],root=[]
 const channel={id:thread,type:11,guild_id:guildId,parent_id:parentChannelId,thread_metadata:{archived:false,locked:false}}
 const data={initiator:h.owner,guild:guildId,parent:parentChannelId,repo:{multi:true},
  development:{status:'resumable',approvedBy:h.owner,approvedAt:now-20000,expires:now+60000}}
 const insert=(state='attention',payload=data,id=thread)=>{
  h.db.prepare("insert into team_discussion values (?,?,?,?,?)").run(id,thread,JSON.stringify(payload),state,now-25000)
 }
 const add=(content,extra={})=>{
  const row={id:h.id(),type:0,channel_id:thread,author:{id:h.owner},content,
   timestamp:new Date(now-100).toISOString(),attachments:[],mentions:[],edited_timestamp:null,...extra}
  page.unshift(row)
  return row
 }
 const originalRequest=discord.request
 discord.request=async (role,method,path,options)=>{
  if(method==='POST')return originalRequest(role,method,path,options)
  assert.equal(method,'GET')
  if(path==='/channels/'+parentChannelId)return {id:parentChannelId,guild_id:guildId,type:0}
  if(path==='/channels/'+parentChannelId+'/messages')return root
  if(path==='/channels/'+thread)return channel
  if(path==='/channels/'+thread+'/messages')return page
  throw Error('unexpected path')
 }
 coordinator.handleInboundMessage=async event=>{
  assert.equal(event.receivedByBot,'paperclip')
  routed.push(event.message.content)
  if(event.message.content.includes('停止'))return coordinator.inboundRouter.handleInboundMessage(event)
 }
 return {...h,data,channel,thread,page,root,add,insert,routed,now,
  scan:()=>recoverThreads(h.runtime,now-10000,now)}
}

test('fresh retry from original owner uses existing router, including a private thread',async t=>{
 const h=setup(t)
 h.channel.type=12
 h.insert()
 h.add('重试发布')
 await h.scan()
 assert.deepEqual(h.routed,['重试发布'])
})

test('never replay approvals, edited or stale messages, bot text or non-owner control',async t=>{
 const h=setup(t)
 h.insert()
 for(const bad of [{application_id:h.id()},{webhook_id:h.id()},{author:{id:h.other}},
   {author:{id:h.owner,bot:true}},{author:{id:h.owner,system:true}},{type:19},
   {edited_timestamp:new Date().toISOString()},{attachments:[{}]},{mention_everyone:true},
   {mentions:[{id:h.id()}]},{message_reference:{}},{channel_id:h.id()},{guild_id:h.id()},
   {timestamp:new Date(h.now-10000).toISOString()},{timestamp:new Date(h.now+1).toISOString()}]){
   h.page.length=0
   h.add('重试发布',bad)
   await h.scan()
 }
 for(const text of ['确认开发','确认合并','仅允许这一次','审批','!approve','继续','!steer new','@Codex write']){
  h.page.length=0
  h.add(text)
  await h.scan()
 }
 assert.deepEqual(h.routed,[])
})

test('only a current actionable approval can resume, and the latest owner intent wins',async t=>{
 for(const mutate of [
  h=>{h.data.development.expires=h.now-1},h=>{h.data.merge={status:'pending'}},
  h=>{h.data.development.approvedBy=h.other},h=>{h.channel.parent_id=h.id()},
  h=>{h.channel.thread_metadata.archived=true},h=>{h.channel.thread_metadata.locked=true},
  h=>{h.data.development.retryMessage=h.id()},h=>{h.add('先等等')},
  h=>{h.channel.guild_id=h.id()},h=>{h.data.parent=h.id()},h=>{h.data.guild=h.id()}
 ]){
  const h=setup(t)
  h.add('!retry publish')
  mutate(h);h.insert()
  await h.scan()
  assert.deepEqual(h.routed,[])
 }
})

test('pending adjustment and paused continue are scoped to the latest existing task',async t=>{
 const h=setup(t)
 h.data.development.status='pending'
 h.insert('pending')
 h.add('调整 改成只读')
 await h.scan()
 assert.deepEqual(h.routed,['调整 改成只读'])
 h.insert('done',{...h.data,development:null,adaptive:{status:'paused'}},h.id())
 await h.scan()
 assert.equal(h.routed.length,1)
 h.add('继续')
 await h.scan()
 assert.equal(h.routed.at(-1),'继续')
})

test('startup stop supersedes retry before recovering running jobs, replay is inert',async t=>{
 const h=setup(t)
 h.insert('running')
 h.add('重试发布')
 h.add('停止')
 let resumed=false
 h.runtime.resumeTeam=rows=>{
  assert.equal(rows.has(h.thread),true)
  assert.equal(h.row(h.thread).state,'stopped')
  resumed=true
 }
 const session={waitForReady:async()=>({ok:true})}
 const gap=startupGap(h.runtime,h.now-5000)
 try{await gap.start({getSession:()=>session,getManagementHealth:()=>({status:'online'})})}
 finally{gap.stop()}
 assert.equal(resumed,true)
 await h.scan()
 assert.deepEqual(h.routed,['停止'])
})

test('Muse startup permits only a known expired lease on an otherwise ready lifecycle',()=>{
 const row={status:'error',lifecycleState:'ready',errorReason:'Muse assignment acceptance or execution authority expired.'}
 assert.ok(dispatchableMuse(row))
 for(const change of [{status:'paused'},{lifecycleState:'paused'},{pauseReason:'owner'},{errorReason:'unknown'}])
  assert.equal(dispatchableMuse({...row,...change}),false)
})

test('busy thread pages backwards, skips bot messages and respects a newer stop',async t=>{
 const h=setup(t)
 h.insert('running')
 h.add('停止')
 const newer=Array.from({length:100},()=>({id:h.id(),timestamp:new Date(h.now).toISOString(),author:{bot:true,id:h.id()}})).reverse()
 const original=h.runtime.discord.request
 h.runtime.discord.request=async (...args)=>{
  if(args[2].endsWith('/messages')){
   const before=args[3].query.get('before')
   if(!before)return newer
   assert.equal(before,newer.at(-1).id)
  }
  return original(...args)
 }
 await h.scan()
 assert.deepEqual(h.routed,['停止'])
 assert.equal(h.row(h.thread).state,'stopped')
})

test('a change from a live gateway while REST is outstanding supersedes recovery',async t=>{
 const h=setup(t)
 h.insert()
 h.add('重试发布')
 const original=h.runtime.discord.request
 h.runtime.discord.request=async (...args)=>{
  if(args[2].endsWith('/messages'))h.db.prepare("update team_discussion set state='running' where message=?").run(h.thread)
  return original(...args)
 }
 await h.scan()
 assert.deepEqual(h.routed,[])
})

test('startup parent stop supersedes thread adjustment',async t=>{
 const h=setup(t)
 h.data.development.status='pending'
 h.insert('pending')
 h.add('调整 重新分配')
 h.root.push(h.add('全部停止',{channel_id:h.runtime.config.discord.parentChannelId}))
 const session={waitForReady:async()=>({ok:true})}
 const gap=startupGap(h.runtime,h.now-5000)
 try{await gap.start({getSession:()=>session,getManagementHealth:()=>({status:'online'})})}
 finally{gap.stop()}
 assert.deepEqual(h.routed,['全部停止'])
 assert.equal(h.row(h.thread).state,'stopped')
})

test('already handled thread control cannot be replayed',async t=>{
 const h=setup(t)
 h.insert()
 const message=h.add('重试发布')
 h.db.prepare("insert into team_control values (?,'retry','done',?)").run(message.id,h.now)
 await h.scan()
 assert.deepEqual(h.routed,[])
})

function project(t){
 const h=setup(t)
 const dir=realpathSync(mkdtempSync(tmpdir()+'/project-gap-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const {runtime,data}=h
 runtime.projectFile=dir+'/projects.json'
 runtime.ownerFile=dir+'/owner.json'
 runtime.attachmentRoot=dir
 writeFileSync(runtime.projectFile,JSON.stringify({demo:dir}),{mode:0o600})
 writeFileSync(runtime.ownerFile,JSON.stringify({enabled:true,guild:data.guild,parent:data.parent,initiator:h.owner}),{mode:0o600})
 const models={codex:{model:'gpt-6.3-astra',effort:'medium'},antigravity:{model:'gemini-4-neon',effort:'xhigh'}}
 h.db.prepare('insert into team_models values(?,?,?)').run(h.owner,JSON.stringify(models),h.id())
 const local={alias:'demo',pin:bind('demo',runtime.projectFile),role:'codex',ownerTools:true,network:true,prompt:'之前的问题'}
 h.insert('done',{initiator:h.owner,guild:data.guild,parent:data.parent,roles:['codex'],local,text:local.prompt,models,answers:{},sent:{}})
 h.db.prepare('update team_discussion set at=at-86400000').run()
 const mention=(text,extra={},role='codex')=>{
  const id=h.bots[role].botUserId
  return h.add('<@'+id+'> '+text,{mentions:[{id,bot:true}],...extra})
 }
 runtime.coordinator.handleInboundMessage=event=>{
   h.routed.push(event.message.id)
   return runtime.coordinator.inboundRouter.handleInboundMessage(event)
 }
 return {...h,mention}
}

test('completed older project receives fresh @ and explicit queue in order, without replay',async t=>{
 const h=project(t)
 const latch=Promise.withResolvers()
 h.flags.latch=latch
 const first=h.mention('核对当前版本')
 const second=h.mention('排队 核对新内容',{},'antigravity')
 try{
  assert.equal(await h.scan(),2)
  assert.deepEqual(h.routed,[first.id,second.id])
  assert.equal(h.row(first.id).state,'running')
  assert.equal(h.db.prepare('select state from team_steer where message=?').get(second.id).state,'queued')
  assert.equal(await h.scan(),0)
 }finally{
  h.flags.latch=null
  latch.resolve()
  for(let i=0;i<8;i++)await h.tick()
 }
 assert.equal(h.row(second.id).state,'done')
 assert.equal(await h.scan(),0)
 assert.deepEqual(h.executions.map(x=>x.input.local.role),['codex','antigravity'])
})

test('offline attachment takes normal owner upload and native validation path once',async t=>{
 const h=project(t),id=h.id()
 const attachments=[{id,filename:'unit.txt',size:3,url:'https://cdn.discordapp.com/attachments/'+h.thread+'/'+id+'/unit.txt'}]
 let downloads=0
 h.runtime.attachmentFetch=async()=>{downloads++;return new Response('abc')}
 const first=h.mention('核对附件',{attachments})
 assert.equal(await h.scan(),1)
 for(let i=0;i<30&&h.row(first.id).state==='running';i++)await new Promise(resolve=>setTimeout(resolve,5))
 assert.equal(h.row(first.id).state,'done')
 assert.equal(downloads,1)
 assert.equal(await h.scan(),0)
 assert.equal(h.executions.length,1)
 assert.ok(h.executions[0].input.local.uploads.length)
})

test('project recovery rejects stale, invalid, unauthenticated or superseded messages',async t=>{
 const h=project(t)
 for(const extra of [{edited_timestamp:'edited'},{author:{id:h.other}},{webhook_id:h.id()},
    {author:{id:h.owner,bot:true}},{timestamp:new Date(h.now-10000).toISOString()},
    {timestamp:new Date(h.now+1).toISOString()},{mentions:[{}]},{mentions:[]},
    {mention_everyone:true},{channel_id:h.id()},{type:19}]){
  h.page.length=0
  h.mention('查看代码',extra)
  assert.equal(await h.scan(),0)
 }
 for(const text of ['确认合并','批准','!retry publish','继续','排队 确认开发','开工','仅允许这一次']){
  h.mention(text)
  assert.equal(await h.scan(),0)
 }
 h.mention('核对当前版本')
 h.add('取消上面那个需求')
 assert.equal(await h.scan(),0)
 h.mention('核对当前版本')
 writeFileSync(h.runtime.projectFile,'{}')
 assert.equal(await h.scan(),0)
 assert.deepEqual(h.routed,[])
})

test('stop takes precedence over fresh project activity',async t=>{
 const h=project(t)
 h.mention('核对当前版本')
 const stop=h.add('停止')
 await h.scan()
 assert.deepEqual(h.routed,[stop.id])
 assert.equal(h.executions.length,0)
})

test('reply must name the same bot and reference an existing message in this thread',async t=>{
 const h=project(t)
 const id=h.id(),message_reference={type:0,message_id:id,channel_id:h.thread}
 const target={id,channel_id:h.thread,author:{id:h.bots.codex.botUserId,bot:true}}
 for(const change of [{id:h.id()},{channel_id:h.id()},{guild_id:h.id()},{webhook_id:h.id()},
   {author:{id:h.bots.antigravity.botUserId,bot:true}}]){
   h.mention('说明第二条',{type:19,message_reference,referenced_message:{...target,...change}})
   assert.equal(await h.scan(),0)
 }
 const reply=h.mention('说明第二条',{type:19,message_reference,referenced_message:target})
 assert.equal(await h.scan(),1)
 await h.tick()
 assert.equal(h.row(reply.id).state,'done')
 assert.deepEqual(h.routed,[reply.id])
})

test('restart recovers only an explicit owner Grok PR review in its bound project',async t=>{
 const h=project(t)
 h.bots.grok={role:'grok',enabled:true,botUserId:h.id()}
 h.runtime.coordinator.handleInboundMessage=async ({message})=>{
  h.routed.push(message.id)
  h.db.prepare('update team_discussion set message=? where thread=?').run(message.id,h.thread)
 }
 for(const text of ['云端实测 发一条消息','审查 other PR #7','排队 审查 demo PR #7']){
  h.mention(text,{},'grok')
  assert.equal(await h.scan(),0)
 }
 const id=h.mention('审查 demo PR #7',{},'grok')
 assert.equal(await h.scan(),1)
 assert.deepEqual(h.routed,[id.id])
})

test('repeated REST failures never release an unverified running job or acknowledge an unseen stop',async t=>{
 const h=setup(t)
 h.insert('running')
 h.add('停止')
 const request=h.runtime.discord.request
 let reads=0
 h.runtime.discord.request=async (...args)=>{
  if(args[2]==='/channels/'+h.thread+'/messages'&&++reads<=3)throw Error('temporary')
  return request(...args)
 }
 const resumed=[]
 h.runtime.resumeTeam=()=>resumed.push(h.row(h.thread).state)
 const session={waitForReady:async()=>({ok:true})}
 const supervisor={getSession:()=>session,getManagementHealth:()=>({status:'online'})}
 const boot=h.now-5000,gap=startupGap(h.runtime,boot)
 t.after(()=>gap.stop())
 for(let i=0;i<3;i++)await gap.start(supervisor)
 assert.deepEqual(resumed,[])
 assert.equal(h.db.prepare("select at from team_control where scope='startup'").get().at,boot)
 t.mock.timers.enable({apis:['Date'],now:h.now+360000})
 await gap.start(supervisor)
 assert.deepEqual(resumed,['stopped'])
 assert.deepEqual(h.routed,['停止'])
})

test('a new READY recovers a thread created after boot without rescheduling live work',async t=>{
 const h=setup(t)
 let resumes=0
 h.runtime.resumeTeam=()=>resumes++
 const session={readyGeneration:1,waitForReady:async()=>({ok:true})}
 const supervisor={getSession:()=>session,getManagementHealth:()=>({status:'online'})}
 const gap=startupGap(h.runtime,h.now-5000)
 t.after(()=>gap.stop())
 await gap.start(supervisor)
 h.insert('running')
 const time=Date.now()+100
 t.mock.timers.enable({apis:['Date'],now:time})
 h.add('停止',{timestamp:new Date(time-5).toISOString()})
 session.readyGeneration++
 await gap.start(supervisor)
 assert.deepEqual(h.routed,['停止'])
 assert.equal(h.row(h.thread).state,'stopped')
 assert.equal(resumes,1)
})

test('fresh READY can recover a numbered owner PR read but never automatic development',async t=>{
 const h=project(t)
 h.runtime.coordinator.handleInboundMessage=async ({message})=>{
  h.routed.push(message.id)
  h.db.prepare('update team_discussion set message=? where thread=?').run(message.id,h.thread)
 }
 h.add('协调 开发一个功能')
 assert.equal(await h.scan(),0)
 const id=h.add('协调：审查 PR 10')
 assert.equal(await h.scan(),1)
 assert.deepEqual(h.routed,[id.id])
})

test('a structured Qwen stop wins before startup resumes ready tools, even if its model is offline',async t=>{
 const h=project(t)
 h.bots.qwen={role:'qwen',enabled:true,botUserId:h.id()}
 h.db.prepare("update team_discussion set state='running',payload=json_set(payload,'$.qwen.checkpoint.phase','ready')").run()
 for(const extra of [{author:{id:h.other}},{edited_timestamp:'changed'},{mentions:[]},{webhook_id:h.id()},{author:{id:h.owner,bot:true}}]){
  h.mention('停止',extra,'qwen')
  assert.equal(await h.scan(),0)
 }
 const stop=h.mention('停止',{},'qwen')
 h.mention('修复脚本',{},'qwen')
 const calls=[]
 h.runtime.resumeTeam=()=>calls.push(h.row(h.thread).state)
 const gap=startupGap(h.runtime,h.now-5000)
 const session={waitForReady:async()=>({ok:true})}
 try{await gap.start({getSession:()=>session,getManagementHealth:()=>({status:'online'})})}
 finally{gap.stop()}
 assert.deepEqual(calls,['stopped'])
 assert.deepEqual(h.routed,[stop.id])
 assert.equal(await h.scan(),0)
 assert.equal(h.executions.length,0)
})

test('Qwen gap authenticates a numbered PR through its own receiver and never replays writes',async t=>{
 const h=project(t)
 h.bots.qwen={role:'qwen',enabled:true,botUserId:h.id()}
 const request=h.runtime.discord.request
 const botReads=[]
 let edited=false
 h.runtime.discord.request=async(role,method,path,...args)=>{
  if(role!=='qwen')return request(role,method,path,...args)
  const raw=h.page[0]
  assert.equal(method,'GET')
  assert.equal(path,'/channels/'+h.thread+'/messages/'+raw.id)
  botReads.push(raw.id)
  return edited?{...raw,edited_timestamp:'edited'}:raw
 }
 h.runtime.coordinator.handleInboundMessage=async({receivedByBot,message})=>{
  assert.equal(receivedByBot,'qwen')
  h.routed.push(message.id)
  h.db.prepare('update team_discussion set message=? where thread=?').run(message.id,h.thread)
 }
 for(const text of ['修复脚本','运行测试','审查最新 PR','审查 PR #610 并修改代码','恢复','排队 审查 PR 610']){
  h.mention(text,{},'qwen')
  assert.equal(await h.scan(),0)
 }
 assert.deepEqual(botReads,[])
 edited=true
 const stale=h.mention('审查 PR #610',{},'qwen')
 assert.equal(await h.scan(),0)
 edited=false
 const read=h.mention('审查 PR #611',{},'qwen')
 assert.equal(await h.scan(),1)
 assert.equal(await h.scan(),0)
 assert.deepEqual(botReads,[stale.id,read.id])
 assert.deepEqual(h.routed,[read.id])
})
