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
 discord.request=async (role,method,path)=>{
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
