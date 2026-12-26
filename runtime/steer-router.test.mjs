import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {harness} from './offline-fixture.mjs'

async function setup(t){
 const root=realpathSync(mkdtempSync(tmpdir()+'/steer-router-'))
 const projectFile=root+'/projects.json'
 writeFileSync(projectFile,JSON.stringify({demo:root}),{mode:0o600})
 const h=harness({projectFile})
 t.after(()=>{h.db.close();rmSync(root,{recursive:true,force:true})})
 const {guildId:guild,parentChannelId:parent}=h.runtime.config.discord
 h.runtime.ownerFile=root+'/owner-tools.json'
 writeFileSync(h.runtime.ownerFile,JSON.stringify({enabled:true,guild,parent,initiator:h.owner}),{mode:0o600})
 const models={codex:{model:'gpt-6.3-astra',effort:'medium'},antigravity:{model:'gemini-4-neon',effort:'xhigh'}}
 h.db.prepare('insert into team_models values(?,?,?)').run(h.owner,JSON.stringify(models),h.id())
 const latch=Promise.withResolvers()
 h.flags.latch=latch
 const thread=await h.send('本机 demo 读取当前上下文')
 assert.equal(h.row(thread).state,'running')
 assert.equal(h.executions[0].input.steerMessage,thread)
 async function release(){
  h.flags.latch=null
  latch.resolve()
  for(let i=0;i<4;i++)await h.tick()
 }
 const agy=async text=>{
  const tag=h.bots.antigravity.botUserId
  const message={id:h.id(),channelId:thread,guildId:guild,author:{id:h.owner,bot:false},mentions:[{id:tag}],
    content:'<@'+tag+'> '+text,timestamp:new Date().toISOString()}
  await Promise.all(['antigravity','paperclip'].map(receivedByBot=>h.runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot,message})))
  await h.tick()
  return message.id
 }
 const status=id=>h.db.prepare('SELECT state FROM team_steer WHERE message=?').get(id)?.state
 return {...h,thread,release,agy,status}
}

test('router steers without mention and dispatches a queued independent review into the original project thread',async t=>{
 const h=await setup(t)
 const extra=await h.send('追加 核对旧版 API',h.thread,false)
 assert.equal(h.status(extra),'steer')
 h.db.prepare("UPDATE team_steer SET state='sent' WHERE message=?").run(extra)
 const review=await h.agy('排队 独立审查结果')
 assert.equal(h.status(review),'queued')
 assert.equal(h.executions.length,1)
 await h.release()
 assert.equal(h.executions.length,2)
 const second=h.executions[1].input
 assert.equal(second.thread,h.thread)
 assert.equal(second.local.role,'antigravity')
 assert.equal(second.local.prompt,'独立审查结果')
 assert.match(second.local.sharedContext,/核对旧版 API/)
 assert.equal(h.row(review).state,'done')
 assert.equal(h.status(review),'dispatched')
 assert.equal(h.row(extra),undefined)
})

test('router stop suppresses queued follow-up and late input after restart',async t=>{
 const h=await setup(t)
 const m=await h.send('排队 后续验证',h.thread,false)
 assert.equal(h.status(m),'queued')
 const follow=await h.send('补充 增加单测',h.thread)
 assert.equal(h.status(follow),'queued')
 await h.send('叫停',h.thread,false)
 await h.release()
 h.runtime.resumeTeam()
 await h.tick()
 assert.equal(h.status(m),'stopped')
 assert.equal(h.status(follow),'stopped')
 assert.equal(h.executions.length,1)
})

test('native follow-up preserves a full-length prompt through dispatch',async t=>{
 const h=await setup(t)
 const text='继续核对'.repeat(998)+'边界'
 const m=await h.send('排队 '+text,h.thread,false)
 assert.equal(h.status(m),'queued')
 await h.release()
 assert.equal(h.executions[1].input.local.prompt,text)
 assert.equal(h.executions[1].input.local.session,'00000000-0000-4000-8000-000000000123')
})

test('native queue syntax never replaces an active team, publication or merge',async t=>{
 const h=harness()
 t.after(()=>h.db.close())
 const {guildId:guild,parentChannelId:parent}=h.runtime.config.discord
 for(const [label,extra] of [['排队',{development:{status:'executing'}}],['追加',{development:{status:'passed'}}],
     ['补充',{merge:{status:'executing'}}],['排队',{merge:{status:'pending'}}]]){
  const thread=h.id()
  const data={guild,parent,initiator:h.owner,roles:['codex','antigravity'],text:'开发测试',
   repo:{multi:true,alias:'demo'},build:true,gitTarget:true,...extra}
  h.db.prepare('insert into team_discussion values(?,?,?,?,?)')
    .run(thread,thread,JSON.stringify(data),extra.merge?.status==='pending'?'pending':'running',Date.now())
  const before=h.row(thread)
  const follow=await h.send(label+' 核对兼容性',thread,label!=='追加')
  assert.deepEqual(h.row(thread),before)
  assert.equal(h.row(follow),undefined)
  assert.equal(h.sent.filter(m=>m.channelId===thread&&m.content?.includes('未取消')).length,1)
 }
 assert.equal(h.executions.length,0)
 assert.equal(h.operations.length,0)
})

test('queued input cannot change a running native task into a team replacement after model parsing',async t=>{
 const h=await setup(t)
 try{
  const id=await h.send('排队 [codex=gpt-6.3-astra:medium] 本机团队 demo 开发文件',h.thread,false)
  assert.equal(h.row(h.thread).state,'running')
  assert.equal(h.row(id),undefined)
  assert.equal(h.status(id),undefined)
  assert.equal(h.sent.filter(m=>m.channelId===h.thread&&m.content?.includes('未取消')).length,1)
 }finally{await h.release()}
})

test('withdraw last queued owner turn without interrupting the current native turn',async t=>{
 const h=await setup(t)
 const one=await h.send('排队 第一项',h.thread,false)
 const two=await h.send('排队 第二项',h.thread,false)
 await h.send('撤回排队',h.thread,false)
 assert.equal(h.status(two),'withdrawn')
 assert.equal(h.status(one),'queued')
 assert.equal(h.row(h.thread).state,'running')
 await h.release()
 assert.equal(h.executions.length,2)
 assert.equal(h.status(one),'dispatched')
})
