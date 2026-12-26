import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {bind} from './workspace.mjs'
import {projectCards,describeSync} from './project-card.mjs'

function setup(t){
 const root=realpathSync(mkdtempSync(tmpdir()+'/pdt-card-'))
 const db=new DatabaseSync(':memory:')
 t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})})
 db.exec('create table team_discussion(message text primary key,thread text,state text,payload text,at integer)')
 let seq=121000000000000000n
 const id=()=>String(++seq)
 const guild=id(),parent=id(),initiator=id(),thread=id(),other=id()
 const save=(name,obj)=>{
  const path=root+'/'+name+'.json'
  writeFileSync(path,JSON.stringify(obj),{mode:0o600})
  return path
 }
 const ownerFile=save('owner',{enabled:true,guild,parent,initiator})
 const projectFile=save('project',{demo:root})
 const snapshot=(at=Date.now()/1000,state='ok')=>save('status',{at,stats:{projects:{
  [thread]:{at,state,lastSuccess:at,writeback:{busy:2,pending:3,uncertain:1},invalidAttachments:4},
  [other]:{at,state:'busy',invalidAttachments:924}
 }}})
 const sent=[],edits=[],acks=[],stops=[],syncs=[]
 const discord={
  getBotStatus:()=>({enabled:true,state:'online',verified:true}),
  async postMessage(role,channelId,payload){
   const msg={role,channelId,...payload,id:id()}
   sent.push(msg)
   return msg
  },
  async editMessage(role,channelId,messageId,payload){edits.push({role,channelId,messageId,...payload})},
  async respondToInteraction(role,ix,token,payload){acks.push(payload)}
 }
 const runtime={ownerFile,projectFile,syncFile:snapshot(),store:{db},discord,
  config:{discord:{guildId:guild,parentChannelId:parent,allowedHumanDiscordUserIds:[initiator,other]}},
  refreshNative:()=>syncs.push(true)}
 const open=()=>projectCards(runtime,{codex:'Codex'},async(...args)=>stops.push(args))
 const add=(state='running')=>{
  const message=id(),local={alias:'demo',role:'codex',ownerTools:true,pin:bind('demo',projectFile)}
  const data={guild,parent,initiator,local,text:'private_request',roles:['codex']}
  db.prepare('insert into team_discussion values(?,?,?,?,?)').run(message,thread,state,JSON.stringify(data),1)
  return message
 }
 const first=add()
 const click=(cards,action,round=first,extra={})=>cards.handle({
  guildId:guild,channelId:thread,userId:initiator,receivedByBot:'paperclip',messageId:sent.at(-1).id,
  interactionId:id(),interactionToken:'fake',customId:'team:project:'+action+':'+round,...extra
 })
 return {runtime,db,open,add,click,first,initiator,thread,other,id,sent,edits,acks,stops,syncs,snapshot,save,discord}
}

test('project card is opt-in and persisted, deduplicating concurrent refreshes and heartbeat changes',async t=>{
 const h=setup(t),a=h.open()
 await a.show(h.thread,h.initiator)
 assert.equal(h.sent.length,0)
 await Promise.all([a.show(h.thread,h.initiator,true),a.show(h.thread,h.initiator,true)])
 assert.equal(h.sent.length,1)
 const card=h.sent[0]
 assert.equal(card.channelId,h.thread)
 assert.match(card.content,/回填待处理 5/)
 assert.match(card.content,/失效附件 4/)
 assert.doesNotMatch(card.content,/private_request|924/)
 const b=h.open()
 h.snapshot(Date.now()/1000-20)
 await b.refresh()
 assert.equal(h.edits.length,0)
 h.snapshot(Date.now()/1000,'busy')
 await Promise.all([b.refresh(),b.refresh()])
 assert.equal(h.edits.length,1)
 assert.equal(h.edits[0].messageId,card.id)
 assert.match(h.edits[0].content,/原会话占用中/)
 await h.click(b,'queue')
 assert.match(h.acks.at(-1).content,/回填待处理 5/)
 assert.equal(h.acks.at(-1).ephemeral,true)
 await h.click(b,'sync')
 assert.equal(h.syncs.length,1)
 assert.equal(h.sent.length,1)
})

test('project controls recheck the original owner, guild, thread, card, bot and local grant',async t=>{
 const h=setup(t),a=h.open()
 await a.show(h.thread,h.other,true)
 assert.equal(h.sent.length,0)
 await a.show(h.thread,h.initiator,true)
 for(const bad of [{userId:h.other},{userId:h.id()},{channelId:h.id()},{guildId:h.id()},
  {messageId:h.id()},{receivedByBot:'codex'},{customId:'team:project:stop:bad'}]){
  for(const action of ['view','queue','sync','stop'])await h.click(a,action,h.first,bad)
 }
 h.save('owner',{enabled:false})
 await h.click(a,'stop')
 await h.click(a,'sync')
 assert.equal(h.stops.length+h.syncs.length+h.edits.length,0)
 assert.ok(h.acks.length>0)
 assert.ok(h.acks.every(x=>x.ephemeral&&!x.content.includes('回填待处理')))
})

test('old view refreshes the original card but a stale stop cannot cancel its successor',async t=>{
 const h=setup(t),a=h.open()
 await a.show(h.thread,h.initiator,true)
 const next=h.add()
 await h.click(a,'stop')
 assert.equal(h.stops.length,0)
 await h.click(a,'view')
 const card=h.edits.at(-1)
 assert.equal(card?.messageId,h.sent[0].id)
 assert.ok(card.components[0].components.some(b=>b.custom_id==='team:project:stop:'+next))
 await h.click(a,'stop',next)
 assert.equal(h.stops.length,1)
 assert.equal(h.stops[0][0].channelId,h.thread)
 h.db.prepare("update team_discussion set state='done' where message=?").run(next)
 await h.click(a,'stop',next)
 assert.equal(h.stops.length,1)
 await a.refresh()
 assert.ok(!h.edits.at(-1).components[0].components.some(b=>b.custom_id.includes(':stop:')))
})

test('only confirmed unknown message permits manual replacement and previous card loses authority',async t=>{
 const h=setup(t),a=h.open()
 await a.show(h.thread,h.initiator,true)
 const old=h.sent[0].id
 h.discord.editMessage=async()=>{throw Object.assign(Error('timeout'),{code:'ETIMEDOUT'})}
 await assert.rejects(a.show(h.thread,h.initiator,true),/timeout/)
 assert.equal(h.sent.length,1)
 h.discord.editMessage=async()=>{throw Object.assign(Error('deleted'),{body:{code:10008}})}
 await a.show(h.thread,h.initiator,true)
 assert.equal(h.sent.length,2)
 await h.click(a,'stop',h.first,{messageId:old})
 assert.equal(h.stops.length,0)
})

test('project state distinguishes stale heartbeat, stale project, unpaired and failed worker',()=>{
 const snap={at:999,stats:{projects:{demo:{at:999,state:'ok'}}}}
 assert.match(describeSync(snap,'demo',false,1120),/过期/)
 snap.stats.projects.demo.at=800
 assert.match(describeSync(snap,'demo',false,1000),/过期/)
 assert.match(describeSync(snap,'other',false,1000),/未配对/)
 assert.match(describeSync(snap,'demo',true,1000),/异常/)
})

test('per-agent receipts and model settings are scoped to the exact owner and project, without probing',async t=>{
 const h=setup(t)
 const a=projectCards({ ...h.runtime },{codex:'Codex',muse:'Muse',dot:'Dot',claw:'OpenClaw'},()=>{})
 const source=JSON.parse(h.db.prepare('select payload from team_discussion').get().payload)
 const data={...source,models:{codex:{model:'gpt-6.3-astra',effort:'medium'},muse:{model:'evil-token',effort:'medium'}},
  development:{status:'completed'},sent:{'native:codex':true,'2:muse':true},fail:{'3:dot':'private_failure'}}
 h.db.prepare('update team_discussion set at=?,state=?,payload=?').run(1700000000000,'done',JSON.stringify(data))
 const insert=h.db.prepare("insert into team_discussion values(?,?,'done',?,?)")
 for(const override of [{initiator:h.other},{parent:h.other},{guild:h.other},{local:{...data.local,pin:'different'}}]){
  insert.run(h.id(),h.thread,JSON.stringify({...data,...override,sent:{'4:claw':true}}),1699999999000)
 }
 h.discord.getBotStatus=role=>({enabled:true,state:role==='dot'?'attention':'online',verified:true})
 await a.show(h.thread,h.initiator,true)
 const text=h.sent[0].content
 assert.match(text,/🟢Codex · 已回复 <t:1700000000:R> · gpt-6.3-astra\/medium/)
 assert.match(text,/🟢Muse · 已回复/)
 assert.match(text,/🟠Dot · 调用失败/)
 assert.match(text,/OpenClaw · 暂无记录/)
 assert.match(text,/实时模型额度未知/)
 assert.doesNotMatch(text,/private_|evil-token/)
 await a.refresh()
 assert.equal(h.edits.length,0)
})

test('authorized parallel successor keeps the same card only on the original pinned project',async t=>{
 const h=setup(t),a=h.open()
 const d=JSON.parse(h.db.prepare('select payload from team_discussion').get().payload)
 h.db.prepare("update team_discussion set state='done'").run()
 await a.show(h.thread,h.initiator,true)
 const id=h.id(),target={multi:true,pin:d.local.pin,alias:d.local.alias}
 const team={...d,local:undefined,target,roles:['codex','antigravity'],parallelRead:true,gitTarget:true}
 h.db.prepare("insert into team_discussion values(?,?,'running',?,2)").run(id,h.thread,JSON.stringify(team))
 await a.refresh()
 assert.equal(h.edits.at(-1).messageId,h.sent[0].id)
 assert.match(h.edits.at(-1).content,/Codex · 并行分析中/)
 h.db.prepare('update team_discussion set payload=? where message=?').run(JSON.stringify({...team,mergeHeld:true,routing:{solo:'codex'}}),id)
 await a.refresh()
 assert.match(h.edits.at(-1).content,/Codex · 只读分析中/)
 assert.doesNotMatch(h.edits.at(-1).content,/Codex · Antigravity|并行分析中|已暂停合并/)
 h.db.prepare('update team_discussion set payload=? where message=?').run(JSON.stringify({...team,sent:{'parallel:codex':true}}),id)
 await a.refresh()
 assert.match(h.edits.at(-1).content,/Codex · 已回复/)
 await h.click(a,'stop')
 assert.equal(h.stops.length,0)
 await h.click(a,'stop',id)
 assert.equal(h.stops.length,1)
 h.db.prepare("delete from team_discussion where message=?").run(h.first)
 await h.click(a,'stop',id)
 assert.equal(h.stops.length,1)
})

function teamTask(h) {
 const data=JSON.parse(h.db.prepare('select payload from team_discussion').get().payload)
 h.db.prepare("update team_discussion set state='done'").run()
 const id=h.id(), repo={alias:data.local.alias,pin:data.local.pin,multi:true}
 const digest='7'.repeat(64)
 const task={...data,local:undefined,repo,roles:['codex','antigravity'],development:{status:'executing'},
  autonomy:{agentMerge:true},plan:{paths:{codex:['src/one.ts','secrets/keys.json']},reviewers:['dot']},
  moduleReview:{candidate:{digest,hashes:{'src/one.ts':digest,'secrets/keys.json':digest}},
   decisions:{dot:'PASS'},suite:{ok:true,suites:1,digest,counts:[{vitest:[24],logs:'private_log'}]}},
  ci:{status:'pending',summary:'private_error'}}
 h.db.prepare("insert into team_discussion values(?,?,'running',?,2)").run(id,h.thread,JSON.stringify(task))
 return {task,id,save:()=>h.db.prepare('update team_discussion set payload=? where message=?').run(JSON.stringify(task),id)}
}

test('mobile summary and private details reuse verified receipts, omit secrets and reject stale rounds',async t=>{
 const h=setup(t),a=h.open(),team=teamTask(h)
 h.runtime.coordinatorStatus=()=>'本地推理'
 h.runtime.holdMerge=()=>{}
 await a.show(h.thread,h.initiator,true)
 const card=h.sent[0]
 assert.match(card.content,/本地推理/)
 assert.match(card.content,/独立通过 1\/1/)
 assert.match(card.content,/CI 等待中/)
 assert.ok(card.content.length<=1950)
 const ids=card.components.flatMap(r=>r.components.map(b=>b.custom_id))
 for(const action of ['tests','diff','details','hold','view','queue','sync','stop']){
  assert.ok(ids.includes('team:project:'+action+':'+team.id))
 }
 assert.ok(card.components.every(r=>r.components.length<=5))
 for(const [action,expected] of [['tests',/Vitest 通过 24/],['diff',/src\/one.ts/],['details',/独立通过 1\/1/]]){
  await h.click(a,action,team.id)
  assert.match(h.acks.at(-1).content,expected)
  await h.click(a,action,h.first)
  assert.match(h.acks.at(-1).content,/过期/)
 }
 assert.ok(h.acks.every(a=>a.ephemeral))
 assert.doesNotMatch(JSON.stringify([card,h.acks]),/private_|keys.json/)
 assert.equal(h.edits.length,0)
 team.task.moduleReview.suite.digest='4'.repeat(64)
 team.save()
 await h.click(a,'tests',team.id)
 assert.match(h.acks.at(-1).content,/暂无已核验/)
 for(let i=0;i<100;i++)await a.refresh()
 assert.ok(h.edits.length<=1)
})

test('only a live authorized owner may pause the current project merge',async t=>{
 const h=setup(t),a=h.open(),team=teamTask(h),calls=[]
 h.runtime.isMergeHeld=message=>calls.some(c=>c[2]===message)
 h.runtime.holdMerge=(thread,user,message)=>{calls.push([thread,user,message]);return '本轮已暂停合并。'}
 await a.show(h.thread,h.initiator,true)
 for(const bad of [{userId:h.other},{channelId:h.id()},{messageId:h.id()},{guildId:h.id()},{receivedByBot:'dot'}]){
  await h.click(a,'hold',team.id,bad)
 }
 await h.click(a,'hold',h.first)
 assert.equal(calls.length,0)
 await h.click(a,'hold',team.id)
 assert.match(h.acks.at(-1).content,/本轮已暂停合并/)
 assert.deepEqual(calls,[[h.thread,h.initiator,team.id]])
 assert.match(h.edits.at(-1).content,/已暂停合并/)
 await h.click(a,'hold',team.id)
 h.runtime.isMergeHeld=()=>false
 h.db.prepare("update team_discussion set state='done'").run()
 await h.click(a,'hold',team.id)
 assert.equal(calls.length,1)
 assert.equal(h.stops.length,0)
})

test('card links verified replies, distinguishes receipts from heartbeats, and opens private handoff only for current owner',async t=>{
 const h=setup(t),a=h.open()
 const d=JSON.parse(h.db.prepare('select payload from team_discussion').get().payload)
 const receipt=String(BigInt(1700000000123-1420070400000)<<22n)
 d.reply={role:'codex',id:h.id(),body:'private_note'}
 d.development={status:'executing'}
 d.receipts={'native:codex:0':receipt}
 const update=state=>h.db.prepare('update team_discussion set at=?,payload=?,state=?').run(1699999999000,JSON.stringify(d),state)
 update('running')
 await a.show(h.thread,h.initiator,true)
 const card=h.sent[0]
 assert.ok(card.content.includes('[引用 Codex](https://discord.com/channels/'+d.guild+'/'+h.thread+'/'+d.reply.id+')'))
 assert.match(card.content,/执行者 · Codex/)
 assert.match(card.content,/已交付 0 项/)
 assert.doesNotMatch(card.content,/private_note|1700000000/)
 d.sent={'native:codex':true}
 d.development={status:'completed',result:{session:'11111111-aaaa-bbbb-cccc-111111111111',handoff:true}}
 d.reply={role:'codex',id:'@everyone'}
 update('done')
 await a.refresh()
 const result=h.edits.at(-1)
 assert.match(result.content,/已交付 1 项 · 最近进度 <t:1700000000:R>/)
 assert.doesNotMatch(result.content,/引用|@everyone|执行者/)
 assert.ok(result.components.flatMap(r=>r.components).some(b=>b.label==='会话接手'))
 await h.click(a,'handoff')
 assert.match(h.acks.at(-1).content,/codex-desktop.command/)
 assert.equal(h.acks.at(-1).ephemeral,true)
 await h.click(a,'handoff',h.first,{userId:h.other})
 assert.doesNotMatch(h.acks.at(-1).content,/command/)
})

test('remote waits do not become new progress on repeated polls and stopped tasks show only applicable recovery hints',async t=>{
 const h=setup(t),a=h.open(),team=teamTask(h)
 const d=team.task
 delete d.ci
 const call={role:'dot',issueId:'private_id',active:true,recoveries:1,lastProgressAt:1700000100000}
 d.remoteCalls={sid:call}
 team.save()
 await a.show(h.thread,h.initiator,true)
 assert.match(h.sent[0].content,/等待远端 · Dot/)
 assert.match(h.sent[0].content,/最近进度 <t:1700000100:R>/)
 assert.doesNotMatch(h.sent[0].content,/private_id/)
 call.recoveries++
 team.save()
 await a.refresh()
 assert.equal(h.edits.length,0)
 d.qwen={checkpoint:{phase:'ready',history:'private_tool'}}
 team.save()
 h.db.prepare("update team_discussion set state='stopped' where message=?").run(team.id)
 await a.refresh()
 assert.match(h.edits.at(-1).content,/点名 Qwen4 发送「恢复」/)
 assert.doesNotMatch(h.edits.at(-1).content,/等待远端|private_tool/)
 d.qwen.checkpoint.phase='busy'
 team.save()
 await a.refresh()
 assert.doesNotMatch(h.edits.at(-1).content,/发送「恢复」/)
})
