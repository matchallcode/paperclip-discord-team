import assert from 'node:assert/strict'
import {test} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {install} from './team.mjs'

// The actual router, SQLite and planner with synthetic platform boundaries.
function fixture(t){
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 let n=100000000000000000n
 const id=()=>String(++n),guildId=id(),owner=id(),parentChannelId=id()
 const bots=Object.fromEntries(['paperclip','codex','antigravity'].map(r=>[r,{botUserId:id()}]))
 const config={discord:{guildId,parentChannelId,allowedHumanDiscordUserIds:[owner]},bots}
 const posts=[],edits=[],operations=[],hooks={}
 const record=(role,t,p)=>{const x={id:id(),channel_id:t,author:{id:bots[role].botUserId},...p};posts.push(x);return x}
 const discord={
  createThread:async(parentId,name,{startMessageId})=>({parentId,id:startMessageId}),
  postMessage:async(r,t,p)=>{await hooks.before?.(p);const x=record(r,t,p);await hooks.after?.(p);return x},
  editMessage:async(r,t,m,p)=>edits.push({m,...p}),
  listChannelMessages:async(r,t)=>posts.filter(x=>x.channel_id===t),
  assertBotOperationalForSend(){},
  request:async(r,method,path,{body})=>record(r,path.split('/')[2],body),
  respondToInteraction:async()=>{}
 }
 const inboundRouter={handleInboundMessage:async()=>{}}
 const coordinator={inboundRouter}
 const team={developer:'codex',tester:'antigravity',assignments:{codex:'实现加法',antigravity:'编写测试'}}
 const invoke=async(r,p)=>({answer:p.includes('你是负责人')?JSON.stringify(team):p.includes('独立审查')?'【同意 P1】':'检查零和负数。'})
 async function ops(q){
  operations.push(q.op)
  if(q.op==='inspect')return {ok:true,base:'main',baseSha:'a'.repeat(40),visibility:'public',repoId:123}
  if(q.op==='merge')return hooks.merge??{ok:true,mergeSha:'f'.repeat(40)}
  if(q.op==='build'&&hooks.failBuild)return {ok:false,resumable:true,error:'pr_creation_unknown'}
  return {ok:true,number:1,url:'https://github.com/'+q.repo+'/pull/1',head:'b'.repeat(40),tests:4,branch:'team/test',ciSummary:'检查中'}
 }
 const runtime=install({config,discord,store:{db},coordinator},invoke,assert.fail,ops)
 const tick=()=>new Promise(setImmediate)
 const row=m=>db.prepare('select * from team_discussion where message=?').get(m)
 const data=m=>JSON.parse(row(m).payload)
 async function send(content='请开发 owner/demo src/x.ts tests/x.test.ts 一个模块',channelId=parentChannelId){
  const tag=bots.codex.botUserId
  const message={id:id(),guildId,channelId,author:{id:owner},mentions:[{id:tag}],content:'<@'+tag+'> '+content}
  await inboundRouter.handleInboundMessage({receivedByBot:'paperclip',message})
  await tick()
  return message.id
 }
 async function click(m){
  const d=data(m),card=posts.find(x=>x.id===(d.merge||d.development).card)
  await coordinator.handleInteraction({kind:'component',interactionId:id(),interactionToken:'offline',receivedByBot:'paperclip',guildId,channelId:card.channel_id,messageId:card.id,userId:owner,customId:card.components[0].components[0].custom_id})
  await tick()
 }
 const resume=async()=>{runtime.resumeTeam();await tick()}
 return {send,click,row,data,hooks,edits,posts,operations,resume}
}

test('questions preserve a merge card, invalid edits do not supersede a plan, a valid revision inherits its target',async t=>{
 const {send,click,row,data,edits}=fixture(t)
 const m=await send()
 await send('解释测试范围',m)
 await send('调整 owner/unknown src/x.ts',m)
 assert.equal(row(m).state,'pending')
 const revised=await send('调整 增加空输入测试',m)
 assert.equal(row(m).state,'stopped')
 assert.equal(row(revised).state,'pending')
 assert.deepEqual(data(revised).repo,data(m).repo)
 assert.ok(data(revised).text.startsWith(data(m).text))
 assert.ok(edits.some(e=>e.m===data(m).development.card&&e.components.length===0))
 await click(revised)
 await send('解释下有哪些风险',m)
 assert.equal(row(revised).state,'pending')
 await click(revised)
 assert.equal(data(revised).merge.status,'merged')
})

test('question arriving during card publication does not invalidate approval',async t=>{
 const {send,click,row,data,hooks}=fixture(t)
 const gate=Promise.withResolvers()
 hooks.before=p=>p.components?gate.promise:null
 const m=await send()
 const question=await send('解释测试范围',m)
 gate.resolve()
 await new Promise(setImmediate)
 assert.equal(row(question).state,'done')
 assert.equal(row(m).state,'pending')
 await click(m)
 assert.equal(data(m).merge.status,'pending')
})

test('expiry and text stop remove active buttons',async t=>{
 const {send,click,row,edits}=fixture(t)
 const stopped=await send()
 await send('停止',stopped)
 assert.equal(row(stopped).state,'stopped')
 const m=await send()
 const now=Date.now
 try{Date.now=()=>now()+86401000;await click(m)}finally{Date.now=now}
 assert.equal(row(m).state,'expired')
 assert.equal(edits.filter(e=>!e.components.length).length,2)
})

for(const failure of ['before','after'])test('merge survives lost notice '+failure+' delivery without duplicate merge',async t=>{
 const {send,click,row,data,hooks,operations,posts,resume}=fixture(t)
 const m=await send()
 await click(m)
 const notice=p=>p.content.includes('✅ 已合并')
 hooks[failure]=p=>{if(notice(p))throw Error('timeout')}
 await click(m)
 assert.equal(row(m).state,'done')
 assert.equal(data(m).merge.status,'merged')
 delete hooks[failure]
 await resume()
 await resume()
 assert.ok(data(m).merge.notice.sent)
 assert.ok(Object.values(data(m).notices).includes(data(m).merge.notice.sent))
 assert.equal(posts.filter(notice).length,1)
 assert.deepEqual(operations,['inspect','build','merge'])
})

test('publication recovery uses resume, pending CI requires fresh consent',async t=>{
 const {send,click,row,data,hooks,operations}=fixture(t)
 hooks.failBuild=true
 const m=await send()
 await click(m)
 assert.equal(row(m).state,'attention')
 await send('重试发布',m)
 const card=data(m).merge.card
 hooks.merge={ok:false,ciRetry:true,error:'checks_pending'}
 await click(m)
 assert.equal(row(m).state,'pending')
 assert.notEqual(data(m).merge.card,card)
 delete hooks.merge
 await click(m)
 assert.deepEqual(operations,['inspect','build','resume','merge','merge'])
 assert.equal(row(m).state,'done')
})
