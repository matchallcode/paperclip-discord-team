import test from 'node:test'
import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
import {recoverParent,startupGap} from './gap.mjs'

function fixture(){
  const h=harness(),{config,discord,coordinator}=h.runtime
  const {guildId,parentChannelId}=config.discord
  config.bots.paperclip.hasMessageContentIntent=true
  const channel={id:parentChannelId,guild_id:guildId,type:0}
  const page=[],routed=[]
  const original=discord.request
  discord.request=async(role,method,path,options)=>{
    if(method!=='GET')return original(role,method,path,options)
    assert.equal(role,'paperclip')
    if(path==='/channels/'+parentChannelId)return channel
    assert.equal(path,'/channels/'+parentChannelId+'/messages')
    assert.equal(options.query.get('limit'),'100')
    return page
  }
  coordinator.handleInboundMessage=e=>{
    routed.push(e.message.id)
    return coordinator.inboundRouter.handleInboundMessage(e)
  }
  const bot=config.bots.codex.botUserId
  const add=(ms,values={})=>{
    const message={id:h.id(),channel_id:parentChannelId,author:{id:h.owner},mentions:[{id:bot,bot:true}],
      type:0,timestamp:new Date(ms).toISOString(),content:'<@'+bot+'> '+h.task,attachments:[],edited_timestamp:null,...values}
    page.unshift(message)
    return message.id
  }
  return {...h,channel,page,routed,add,tag:'<@'+bot+'> '}
}

test('offline owner mention uses live team router once and still requires an approval card',async()=>{
  const h=fixture(),now=Date.now()
  const id=h.add(now)
  assert.equal(await recoverParent(h.runtime,now-5000,now),1)
  await h.tick()
  assert.equal(await recoverParent(h.runtime,now-5000,now),0)
  assert.deepEqual(h.routed,[id])
  assert.equal(h.row(id).state,'pending')
  assert.equal(h.cards(id).length,1)
  assert.equal(h.executions.length,0)
})

test('no bypass via scope, edit, message type, command, mention or out-of-window timestamp',async()=>{
  const h=fixture(),now=Date.now()
  for(const overrides of [
    {author:{id:h.id()}},{author:{id:h.owner,bot:true}},{author:{id:h.owner,system:true}},
    {webhook_id:h.id()},{channel_id:h.id()},{guild_id:h.id()},{thread:{}},{message_reference:{}},
    {type:19},{edited_timestamp:new Date().toISOString()},{attachments:[{}]},{mentions:[]},
    {mention_everyone:true},{mention_roles:[h.id()]},{timestamp:undefined},{content:'hi'},
    ...['/start','!stop all','同意','继续','模型设置','[codex=default] 项目列表','<@123>'].map(s=>({content:h.tag+s}))
  ])h.add(now,overrides)
  h.add(now-300000)
  h.add(now+1)
  assert.equal(await recoverParent(h.runtime,now-300000,now),0)
  assert.deepEqual(h.routed,[])
  h.channel.guild_id=h.id()
  await assert.rejects(recoverParent(h.runtime,now-300000,now),/gap_parent/)
})

test('offline stop suppresses earlier requests, later mentions retain chronological order',async()=>{
  const h=fixture(),now=Date.now()
  h.add(now-5)
  h.add(now-4,{content:'全部停止',mentions:[]})
  const a=h.add(now-3),b=h.add(now-2)
  await recoverParent(h.runtime,now-5000,now)
  assert.deepEqual(h.routed,[a,b])
  await h.tick()
})

test('new install never replays history, restart reads the last healthy checkpoint only after READY',async()=>{
  const h=fixture(),boot=Date.now()-10000
  h.add(boot-1)
  let ok=false
  const session={waitForReady:async()=>({ok})}
  const supervisor={getManagementHealth:()=>({status:'online'}),getSession:()=>session}
  async function start(at){
    const g=startupGap(h.runtime,at)
    try{await g.start(supervisor)}finally{g.stop()}
  }
  await start(boot)
  assert.deepEqual(h.routed,[])
  ok=true
  const id=h.add(boot+5000)
  await start(boot+6000)
  assert.deepEqual(h.routed,[id])
  await h.tick()
  h.add(boot+7000)
  await start(Date.now())
  assert.deepEqual(h.routed,[id])
})
