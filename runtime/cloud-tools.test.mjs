import test from 'node:test'
import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
import {install} from './team.mjs'
for(const role of ['muse','dot','dot2','claw'])test('owner explicitly summons '+role+' with its own tools',async t=>{
 const {send,parentChannelId,calls}=discussion(t)
 const {tools}=await send(parentChannelId,[role],role==='claw'?'云端实验 写一个 Python 函数并测试':'联网查看网页标题，不委派')
 assert.deepEqual(tools,[role])
 assert.match(calls[0].p,/云端的原生工具/)
 assert.ok(calls.slice(1).every(x=>!x.owner))
})

function discussion(t){
 const h=harness()
 t.after(()=>h.db.close())
 h.bots.dot2={botUserId:h.id(),enabled:true,role:'dot2'}
 const calls=[]
 const invoke=async(r,p,s,c,progress,patch,recovery,owner)=>{calls.push({r,p,owner});return {answer:'完成。'}}
 const router=install({...h.runtime,coordinator:{inboundRouter:{handleInboundMessage:async()=>{}}}},invoke,assert.fail,assert.fail).coordinator.inboundRouter
 const {guildId,parentChannelId}=h.runtime.config.discord
 async function send(channelId,roles=['dot'],text='联网查看网页标题，不委派',extra={}){
  calls.length=0
  const mentions=roles.map(r=>({id:h.bots[r].botUserId}))
  const message={id:h.id(),author:{id:h.owner,bot:false},mentions,guildId,channelId,timestamp:new Date().toISOString(),
   content:mentions.map(u=>'<@'+u.id+'> ').join('')+text,...extra}
  await router.handleInboundMessage({receivedByBot:'paperclip',message})
  await h.tick()
  const row=h.row(message.id)
  return {id:message.id,data:row&&JSON.parse(row.payload),tools:calls.filter(c=>c.owner).map(c=>c.r)}
 }
 return {h,send,parentChannelId,calls}
}

test('thread starter can explicitly request one cloud agent per fresh message',async t=>{
 const {send,parentChannelId}=discussion(t)
 const thread=(await send(parentChannelId,['codex'])).id
 for(const role of ['muse','dot','dot2','claw']){
  const {data,tools}=await send(thread,[role])
  assert.deepEqual(data.cloudRoles,[role])
  assert.deepEqual(tools,[role])
  const experiment=await send(thread,[role],'云端实验 写一个 Python 函数并测试')
  assert.equal(experiment.data.build,false)
  assert.deepEqual(experiment.tools,[role])
 }
})

test('thread cloud tools require a fresh explicit owner request, independent of last speaker',async t=>{
 const {h,send,parentChannelId}=discussion(t)
 const thread=(await send(parentChannelId)).id
 for(const args of [
  [[], '继续'],[['dot'],'继续'],[['dot'],'调整 仔细检查'],[['dot','muse']],
  [undefined,undefined,{editedTimestamp:Date.now()}],[undefined,undefined,{edited_timestamp:new Date().toISOString()}],
  [undefined,undefined,{author:{id:h.owner,bot:true}}],[undefined,undefined,{webhookId:h.id()}],
  [undefined,undefined,{mentions:[]}],[undefined,undefined,{id:'123'}],
  [undefined,undefined,{author:{id:h.other,bot:false}}],[undefined,undefined,{author:{id:h.other,bot:false}}]
 ]){
  const {data,tools}=await send(thread,...args)
  assert.equal(data?.cloudRoles,undefined)
  assert.deepEqual(tools,[])
 }
 assert.deepEqual((await send(thread)).tools,['dot'])
})

test('development threads never become cloud tool sessions after ordinary replies',async t=>{
 const {send,parentChannelId}=discussion(t)
 const build=await send(parentChannelId,['dot'],'开发一个 Python 函数')
 assert.equal(build.data.build,true)
 for(const text of ['查阅文档','云端实验 写一个函数并测试']){
  const {data,tools}=await send(build.id,['dot'],text)
  assert.equal(data?.cloudRoles,undefined)
  assert.deepEqual(tools,[])
 }
})

test('a project owner can address Muse after a native turn without forwarding private context or inheriting tool authority',async t=>{
 const {h,send,calls,parentChannelId}=discussion(t)
 const thread=(await send(parentChannelId,['codex'],'普通问题')).id
 const data=JSON.parse(h.row(thread).payload)
 data.local={alias:'demo',pin:'a'.repeat(64),role:'codex',ownerTools:true,prompt:'private-native'}
 data.text='private-native'
 h.db.prepare("update team_discussion set payload=?,state='done' where message=?").run(JSON.stringify(data),thread)
 const r=await send(thread,['muse'],'只讨论，什么是队列？不委派')
 assert.equal(r.data?.local,undefined)
 assert.equal(r.data?.build,false)
 assert.deepEqual(r.tools,[])
 assert.equal(calls[0].r,'muse')
 assert.doesNotMatch(calls[0].p,/private-native/)
})
