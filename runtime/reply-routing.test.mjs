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
