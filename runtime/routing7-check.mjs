import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {install} from './team.mjs'
const db=new DatabaseSync(':memory:'),msgs=[],calls=[]
const owner='owner',p='parent',ids=['paperclip','codex','antigravity','muse','claw','dot','dot2']
const bots=Object.fromEntries(ids.map((role,i)=>[role,{role,botUserId:String(111111111111111111n+BigInt(i)),enabled:role!=='dot2'}]))
const b=r=>bots[r].botUserId
const config={discord:{guildId:'g',parentChannelId:p,allowedHumanDiscordUserIds:[owner]},bots}
const discord={
 createThread:async(p,n,o)=>({id:o.startMessageId,parentId:p}),
 postMessage:async(r,t,{content})=>{msgs.push([r,t,content]);return {id:String(msgs.length)}},
 assertBotOperationalForSend(){},
 request:async(r,method,path,{body})=>{
  const t=path.split('/')[2]
  assert.equal(method,'POST')
  assert(!body.content.includes('<@1234>'))
  assert(body.allowed_mentions.users.every(x=>[b("codex"),b("dot"),b("claw")].includes(x)))
  assert(body.enforce_nonce&&body.content.includes('<@'+body.allowed_mentions.users[0]+'>'))
  msgs.push([r,t,body.content]);return {id:String(msgs.length),channel_id:t,author:{id:b(r)}}
 }
}
let release
const invoke=async(r,text)=>{
 calls.push([r,text])
 if(text.includes('用户议题：slow'))await new Promise(f=>release=f)
 if(text.includes('用户议题：quick'))return {answer:'好'}
 if(text.includes('用户议题：now'))return {answer:'好'}
 if(text.includes('独立审查'))return {answer:'【同意 P1】'}
 if(text.includes('综合问题'))return {answer:'提案内容'}
 if(text.includes('逐项回应'))return {answer:'可行'}
 return {answer:r==='codex'?'检查【委派 @Dot：给建议】':'合理'}
}
function unexpected(){assert.fail('Unexpected execution in discussion test')}
const router={handleInboundMessage:async()=>{}}, rt=install({config,discord,store:{db,getThreadBindingByThreadId:()=>null},coordinator:{inboundRouter:router}},invoke,unexpected,unexpected)
const selected=['codex','claw','dot']
await Promise.all(ids.map(receivedByBot=>router.handleInboundMessage({receivedByBot,message:{id:'123456789012345678',channelId:p,guildId:'g',author:{id:owner},mentions:selected.map(r=>({id:b(r)})),content:selected.map(r=>'<@'+b(r)+'>').join(' ')+' 测试'}})))
await new Promise(setImmediate)
const row=db.prepare('select state,payload from team_discussion').get()
const d=JSON.parse(row.payload)
assert.equal(row.state,'done')
assert.equal(d.adaptive.status,'consensus')
assert.equal(calls.length,8)
assert.equal(msgs.length,10)
assert(msgs.some(([r,t,c])=>c.includes('任务 T1')&&c.includes('<@'+b('dot')+'>')))
console.log('PASS adaptive dispatch')

// Same simulated agent output, including a valid delegation request.
// The owner's instruction must suppress dispatch, never just change prompts.
const plain='123456789012345677'
const mentioned=selected.map(r=>({id:b(r)}))
const message={id:plain,channelId:p,guildId:'g',author:{id:owner},mentions:mentioned,
 content:selected.map(r=>'<@'+b(r)+'>').join(' ')+' 简短答复并形成共识。无需委派。'}
await Promise.all(ids.map(receivedByBot=>router.handleInboundMessage({receivedByBot,message})))
await new Promise(setImmediate)
const noTasks=JSON.parse(db.prepare('SELECT payload FROM team_discussion WHERE message=?').get(plain).payload)
assert.equal(noTasks.adaptive.status,'consensus')
assert.deepEqual(noTasks.adaptive.tasks,[])
assert.ok(!msgs.some(([r,t,c])=>t===plain && c.includes('任务 T1')))
console.log('PASS explicit no-delegation despite a directive in the model response')
msgs.length=0;calls.length=0
const event=(n,c,role,text,options={})=>Promise.all(ids.map(receivedByBot=>router.handleInboundMessage({receivedByBot,message:{id:String(n),channelId:c,guildId:'g',author:{id:owner},mentions:role?[{id:b(role)}]:[],content:(role?'<@'+b(role)+'> ':'')+text,...options}})))
const done=()=>new Promise(setImmediate)
const state=i=>db.prepare('select state from team_discussion where message=?').get(String(i))?.state
await event('1',p,'codex','quick')
await done()
assert.equal(state(1),'done');assert.equal(msgs.length,2);assert.equal(calls.length,1)
await event('2','1','codex','slow')
await event('3','1','dot','queued')
await done()
await event('4','1',null,'停止',{author:{id:owner,bot:true}});assert.equal(state(2),'running')
await event('5','1','paperclip','停止')
assert.equal(state(2),'stopped');assert.equal(state(3),'stopped')
release();await done()
assert.equal(calls.length,2);assert.equal(msgs.length,4)
rt.resumeTeam();await done();assert.equal(calls.length,2)
await event('6','1','dot','slow');await done()
await event('7','1','dot','停止');release();await done()
assert.equal(state(6),'stopped')
await event('8','1','dot','slow');await done()
await event('9','1','codex','调整 now');release();await done()
assert.equal(state(8),'stopped');assert.equal(state(9),'done')
await event('10','1',null,'继续');await done();assert.equal(state(10),'done')
await event('11','1','dot','slow');await done()
await event('12',p,null,'!stop all');release();await done()
assert.equal(state(11),'stopped')
const id=String(123456789012345678n)
await event(id,p,'codex','slow');await done()
await event('123456789012345680',id,null,'停止')
await event('123456789012345679',id,'codex','late')
assert.equal(state('123456789012345679'),undefined)
release();await done()
console.log('PASS owner stop, queued stop, all-stop, native mentions, replay, stale events, steering, resume, allowlist')
db.close()
