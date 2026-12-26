import assert from 'node:assert/strict'
import test from 'node:test'
import {harness} from './offline-fixture.mjs'
import {install} from './team.mjs'

const task='开发 matchallcode/paperclip-discord-team runtime/recovery-window.mjs runtime/recovery-window.test.mjs 六人验收 命名导出 inRecoveryWindow 判断创建时间是否在左开右闭恢复窗口'
const team={developer:'codex',tester:'antigravity',assignments:{codex:'实现',antigravity:'测试',muse:'下界',claw:'上界',dot:'窗口内',dot2:'窗口外'}}
const vectors={muse:[10,false],claw:[20,true],dot:[15,true],dot2:[21,false]}
const cases=Object.fromEntries(Object.entries(vectors).map(([role,[n,expected]])=>[role,{args:[n,10,20],expected}]))
const sourceText='export function inRecoveryWindow(n,a,b){return n>a&&n<=b}'
const head='b'.repeat(40)

function fixture(t,{interrupt=false,preflightTests=4,tests=4}={}){
 const h=harness({task})
 const {db,id,bots,owner,tick,row,cards}=h
 t.after(()=>db.close())
 bots.dot2={role:'dot2',botUserId:id(),enabled:true}
 const {guildId,parentChannelId}=h.runtime.config.discord
 const operations=[],reviews=[]
 const sequence=()=>operations.map(q=>q.op)
 const data=m=>JSON.parse(row(m).payload)
 async function invoke(role,prompt,sid,choice,progress,review){
  let answer='检查边界。'
  if(prompt.includes('你是负责人'))answer=JSON.stringify(team)
  else if(prompt.includes('综合问题和发言'))answer='inRecoveryWindow(n,a,b) 返回 n 大于 a 且小于等于 b 的布尔值。'
  else if(prompt.includes('独立审查上述冻结提案'))answer='【同意 P1】'
  else if(prompt.includes('独立设计一组验收')){
   if(interrupt==='collect'&&role==='muse'){interrupt=false;return new Promise(()=>{})}
   reviews.push({role,review,sid})
   answer=JSON.stringify(cases[role])
  }
  return {answer,confirmed:choice}
 }
 async function ops(q){
  operations.push(structuredClone(q))
  switch(q.op){
   case 'inspect':return {ok:true,base:'main',baseSha:'a'.repeat(40),visibility:'public',repoId:123}
   case 'build':
   case 'resume':return {ok:true,number:7,url:'https://github.com/'+q.repo+'/pull/7',head,tests:6,branch:'team/test',preflightTests}
   case 'evidence':
    // Leave the old worker suspended at an external boundary. Only the new
    // install can advance the persisted running row from this point.
    if(interrupt){interrupt=false;return new Promise(()=>{})}
    return {ok:true,sourceText}
   case 'cases':return {ok:true,tests}
   case 'merge':return {ok:true,mergeSha:'f'.repeat(40)}
   default:assert.fail(q.op)
  }
 }
 let runtime
 async function restart(){
  const coordinator={inboundRouter:{handleInboundMessage:async()=>{}}}
  runtime=install({...h.runtime,coordinator},invoke,assert.fail,ops)
  runtime.resumeTeam()
  await tick()
 }
 async function start(){
  await restart()
  const tag=bots.codex.botUserId
  const message={id:id(),guildId,channelId:parentChannelId,author:{id:owner,bot:false},mentions:[{id:tag}],content:'<@'+tag+'> '+task}
  await runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot:'paperclip',message})
  await tick()
  const m=message.id
  assert.equal(row(m).state,'pending',JSON.stringify(h.sent.map(p=>p.content)))
  assert.deepEqual(sequence(),['inspect'])
  assert.equal(reviews.length,0)
  assert.deepEqual(new Set(data(m).adaptive.ballots.filter(v=>v.vote==='yes').map(v=>v.role)),new Set(Object.keys(team.assignments)))
  return m
 }
 async function click(m,index,userId=owner){
  const card=cards(m)[index]
  await runtime.coordinator.handleInteraction({kind:'component',interactionId:id(),interactionToken:'offline',receivedByBot:'paperclip',guildId,channelId:m,messageId:card.id,userId,customId:card.components[0].components[0].custom_id})
  await tick()
 }
 return {...h,restart,start,click,operations,sequence,reviews,data}
}

test('six-person approval survives restart, rechecks the published candidate and requires a fresh owner merge click',async t=>{
 const {start,click,restart,operations,sequence,reviews,data,row,cards,other}=fixture(t,{interrupt:true})
 const m=await start()
 await click(m,0,other)
 assert.deepEqual(sequence(),['inspect'])
 await click(m,0)
 assert.deepEqual(sequence(),['inspect','build','evidence'])
 assert.deepEqual(operations[1].preflight,{exportName:'inRecoveryWindow',cases})
 assert.equal(data(m).development.result.preflightTests,4)
 assert.equal(row(m).state,'running')
 assert.equal(cards(m).length,1)
 assert.equal(reviews.length,4)
 await restart()
 assert.deepEqual(sequence(),['inspect','build','evidence','resume','evidence','cases'])
 assert.deepEqual(operations[3].preflight,operations[1].preflight)
 assert.ok([2,4,5].every(i=>operations[i].head===head))
 assert.deepEqual(operations[5].cases,cases)
 assert.equal(new Set(reviews.map(r=>r.sid)).size,8)
 assert.deepEqual(reviews.filter(r=>r.review).map(r=>[r.role,r.review]),[['claw',sourceText]])
 assert.deepEqual(data(m).acceptance,{head,cases,tests:4})
 assert.equal(row(m).state,'pending')
 assert.equal(cards(m).length,2)
 assert.match(cards(m)[1].content,/发布前用例 4\/4，发布后独立复核 4\/4/)
 await restart()
 await click(m,0)
 await click(m,1,other)
 assert.ok(!sequence().includes('merge'))
 await Promise.all([click(m,1),click(m,1)])
 assert.equal(row(m).state,'done')
 assert.equal(data(m).merge.status,'merged')
 assert.deepEqual(operations.filter(q=>q.op==='merge').map(q=>q.head),[head])
})
for(const options of [{preflightTests:3},{tests:3}])test('no merge card for incomplete '+Object.keys(options)[0],async t=>{
 const {start,click,row,cards,sequence}=fixture(t,options)
 const m=await start()
 await click(m,0)
 assert.equal(row(m).state,'attention')
 assert.equal(cards(m).length,1)
 assert.deepEqual(sequence(),options.preflightTests?['inspect','build']:['inspect','build','evidence','cases'])
})
test('restart during collection preserves the approval and requests explicit recovery',async t=>{
 const {start,click,restart,sequence,data,row,sent}=fixture(t,{interrupt:'collect'})
 const m=await start()
 await click(m,0)
 assert.equal(data(m).development.status,'collecting')
 await restart()
 assert.equal(row(m).state,'attention')
 assert.equal(data(m).development.status,'resumable')
 assert.deepEqual(sequence(),['inspect'])
 assert.ok(sent.some(p=>p.content?.includes('重试发布')))
})
