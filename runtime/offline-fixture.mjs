// Offline integration through the real inbound router, adaptive planner and
// component handler. No real gateways, agent CLIs, credentials or disk state.
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {install} from './team.mjs'

export function harness({task='开发一个 Python 加法函数 add', expected,projectFile,advisor,parallelInfo,extraRoles=[]}={}){
  let seq=121123456789012345n
  const id=()=>String(++seq)
  const guildId=id(),parentChannelId=id(),owner=id(),other=id()
  const bots=Object.fromEntries(['paperclip','codex','antigravity','muse','claw','dot',...extraRoles].map(role=>[role,{role,botUserId:id(),enabled:true}]))
  const config={discord:{guildId,parentChannelId,allowedHumanDiscordUserIds:[owner,other]},bots}
  const db=new DatabaseSync(':memory:')
  const sent=[],calls=[],executions=[],acks=[],fallback=[],edits=[]
  function record(role,channelId,payload){
    const msg={id:id(),channelId,authorId:bots[role].botUserId,author:{id:bots[role].botUserId,bot:true},role,...structuredClone(payload)}
    sent.push(msg)
    return msg
  }
  const discord={
    createThread:async(parentId,name,{startMessageId})=>({parentId,id:startMessageId}),
    postMessage:async(...args)=>record(...args),
    editMessage:async(role,t,m,payload)=>{edits.push({role,t,m,payload});return {id:m}},
    assertBotOperationalForSend(){},
    listChannelMessages:async(role,t)=>sent.filter(m=>m.channelId===t),
    request:async(role,method,path,{body})=>{
      assert.equal(method,'POST')
      const t=path.split('/')[2]
      const msg=record(role,t,body)
      return {...msg,channel_id:t}
    },
    respondToInteraction:async(role,ix,token,payload)=>acks.push({role,ix,payload}),
    editOriginalInteractionResponse:async()=>{}
  }
  const router={handleInboundMessage:async()=>{}}
  const coordinator={inboundRouter:router,handleInteraction:async x=>fallback.push(x)}
  const runtime={advisor,projectFile,config,discord,store:{db,getThreadBindingByThreadId:()=>null},coordinator}
  const team={developer:'codex',tester:'antigravity',assignments:{codex:'实现加法',antigravity:'边界与异常测试'}}
  const flags={veto:false}
  const selected=[]
  async function raw(role,prompt){
    calls.push(role)
    if(prompt.includes('你是负责人'))return {answer:JSON.stringify(team)}
    if(prompt.includes('综合问题和发言'))return {answer:'add(a,b) 返回两个整数之和，非整数抛 TypeError，验收 add(-2,2)=0。'}
    if(prompt.includes('独立审查上述冻结提案'))return {answer:flags.veto&&role==='antigravity'?'暂不表态':'【同意 P1】'}
    return {answer:'检查负数、零和非整数。'}
  }
  async function invoke(role,prompt,sid,choice){
   selected.push([role,choice]);return {...await raw(role,prompt),confirmed:choice}
  }

  async function execute(input,{stopped,permission,post}){
    executions.push({input,stopped})
    if(flags.onExecute)await flags.onExecute({permission,post})
    if(flags.latch)await flags.latch.promise
    if(input.op==='workspace')return {ok:true,session:'00000000-0000-4000-8000-000000000123',answer:flags.nativeAnswer??'done',events:{test:1}}
    return {ok:true,tests:5,digest:'a'.repeat(64)}
  }
  install(runtime,invoke,execute,ops)
  const tick=()=>new Promise(setImmediate)
  const row=m=>db.prepare('SELECT * FROM team_discussion WHERE message=?').get(m)
  async function send(content,channelId=parentChannelId,mention=true){
    const tag=bots.codex.botUserId
    const message={id:id(),guildId,channelId,author:{id:owner,bot:false},mentions:mention?[{id:tag}]:[],content:(mention?'<@'+tag+'> ':'')+content,timestamp:new Date().toISOString()}
    await Promise.all(['paperclip','codex'].map(receivedByBot=>router.handleInboundMessage({receivedByBot,message})))
    await tick()
    return message.id
  }
  const cards=t=>sent.filter(x=>x.channelId===t&&x.components?.length)

  async function propose(){
    const before=executions.length
    const t=await send(task)
    const d=JSON.parse(row(t).payload)
    assert.equal(d.adaptive.status,'consensus')
    assert.deepEqual(d.adaptive.ballots.map(v=>v.vote),['yes','yes'])
    assert.deepEqual(d.plan.assignments,team.assignments)
    assert.equal(cards(t).length,1)
    const [card]=cards(t)
    assert.equal(card.role,'paperclip')
    const buttons=card.components.flatMap(x=>x.components)
    assert.equal(buttons.length,2)
    assert.equal(new Set(buttons.map(b=>b.custom_id)).size,2)
    assert.ok(buttons.every(b=>b.type===2&&b.custom_id.length<=100))
    assert.equal(executions.length,before)
    return {t,card,buttons}
  }
  function click({t,card,buttons},index=0,override={}){
    return coordinator.handleInteraction({kind:'component',interactionId:id(),interactionToken:'offline',receivedByBot:'paperclip',guildId,channelId:t,messageId:card.id,userId:owner,customId:buttons[index].custom_id,...override})
  }
  const operations=[]
  async function ops(q){
   operations.push(q.op)
   if(q.op==='parallel-read'&&parallelInfo)return parallelInfo
   if(expected && q.op==='build')assert.deepEqual(q.models,expected)
   if(q.op==='inspect')return {ok:true,base:'main',baseSha:'a'.repeat(40),visibility:'public',repoId:123}
   if(q.op==='build')return {ok:true,number:1,url:'https://github.com/'+q.repo+'/pull/1',head:'b'.repeat(40),tests:4,branch:'team/test'}
   if(q.op==='merge')return {ok:true,mergeSha:'f'.repeat(40)}
   throw Error()
  }
  async function start(){
   const data=await propose()
   await Promise.all([click(data),click(data)])
   await tick()
   const card=cards(data.t)[1]
   assert.ok(card)
   return {t:data.t,card,buttons:card.components[0].components,first:data}
  }
  return {id,bots,owner,other,db,acks,edits,executions,runtime,calls,sent,team,fallback,flags,
    tick,row,send,cards,task,propose,click,operations,start,selected}
}
