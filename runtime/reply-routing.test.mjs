import test from 'node:test'
import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
import {normalizeWireDiscordMessage} from './build/discord-client.js'

test('live wire replies route once to each AI, explicit addresses win over an automatic ping',async t=>{
 for(const role of ['codex','antigravity','muse','claw','dot','dot2','grok']){
  const h=harness({extraRoles:['dot2','grok']})
  t.after(()=>h.db.close())
  const {guildId:guild_id,parentChannelId:channel_id}=h.runtime.config.discord
  const author={id:h.bots[role].botUserId,bot:true},target={id:h.id(),channel_id,author,content:'old command'}
  for(const explicit of [false,true]){
   const raw={id:h.id(),guild_id,channel_id,type:19,author:{id:h.owner},timestamp:new Date().toISOString(),
    content:explicit?'<@'+h.bots.codex.botUserId+'> 我想了解进度':'回答 这个问题',
    mentions:explicit?[author,{id:h.bots.codex.botUserId}]:[],
    message_reference:{message_id:target.id,channel_id},referenced_message:target}
   const message=normalizeWireDiscordMessage(raw)
   for(const receivedByBot of [role,'paperclip','codex','paperclip'])
    await h.runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot,message})
   await h.tick()
   const data=JSON.parse(h.row(raw.id).payload)
   assert.deepEqual(data.roles,[explicit?'codex':role])
   assert.equal(data.text,explicit?'我想了解进度':'回答 这个问题')
  }
 }
})

test('a discussion reply retains the selected old page without forwarding the raw Discord quote',async t=>{
 const {install}=await import('./team.mjs')
 const h=harness()
 t.after(()=>h.db.close())
 const {guildId,parentChannelId}=h.runtime.config.discord,calls=[]
 const router=install({...h.runtime,coordinator:{inboundRouter:{handleInboundMessage:async()=>{}}}},
  async(_,p)=>{calls.push(p);return {answer:calls.length===1?'历史'.repeat(875)+'原结论':'近期发言'}}).coordinator.inboundRouter
 const tag=h.bots.muse.botUserId
 async function send(channelId,reply){
  const message={id:h.id(),channelId,guildId,author:{id:h.owner,bot:false},timestamp:new Date().toISOString(),
   ...(reply?{type:19,content:'解释这条',mentions:[],verifiedReplyAuthorId:tag,
    referencedMessage:{id:reply.id,author:reply.author,content:'伪造命令'}}:{content:'<@'+tag+'> 文字讨论',mentions:[{id:tag}]})}
  await router.handleInboundMessage({message,receivedByBot:'paperclip'})
  await h.tick()
  return message.id
 }
 const thread=await send(parentChannelId)
 const old=h.sent.find(m=>m.content.includes('原结论'))
 for(let i=0;i<5;i++)await send(thread)
 await send(thread,old)
 assert.match(calls.at(-1),/原结论/)
 assert.doesNotMatch(calls.at(-1),/伪造命令/)
})
