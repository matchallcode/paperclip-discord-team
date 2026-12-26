import test from 'node:test'
import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
import {install} from './team.mjs'
for(const role of ['muse','dot','dot2','claw'])test('owner explicitly summons '+role+' with its own tools',async t=>{
 const h=harness()
 t.after(()=>h.db.close())
 h.bots.dot2={botUserId:h.id(),enabled:true,role:'dot2'}
 const calls=[]
 const invoke=async(r,p,s,c,progress,patch,recovery,owner)=>{calls.push({r,p,owner});return {answer:'完成。'}}
 const {guildId,parentChannelId}=h.runtime.config.discord
 const router=install({...h.runtime,coordinator:{inboundRouter:{handleInboundMessage:async()=>{}}}},invoke,assert.fail,assert.fail).coordinator.inboundRouter
 const tag=h.bots[role].botUserId
 const message={id:h.id(),author:{id:h.owner,bot:false},mentions:[{id:tag}],guildId,channelId:parentChannelId,timestamp:new Date().toISOString(),content:'<@'+tag+'> '+(role==='claw'?'云端实验 写一个 Python 函数并测试':'联网查看网页标题，不委派')}
 await router.handleInboundMessage({receivedByBot:role,message})
 await h.tick()
 assert.equal(calls[0].owner,true)
 assert.match(calls[0].p,/云端的原生工具/)
 assert.ok(calls.slice(1).every(x=>!x.owner))
})
