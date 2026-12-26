import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {harness} from './offline-fixture.mjs'
import {install} from './team.mjs'
import {bind} from './workspace.mjs'

function fixture(t,{bot=true,run,advisor}={}){
 const h=harness(),root=realpathSync(mkdtempSync(join(tmpdir(),'qwen-')))
 t.after(()=>{h.db.close();rmSync(root,{recursive:true,force:true})})
 const {guildId:guild,parentChannelId:parent}=h.runtime.config.discord
 const scope={guild,parent,initiator:h.owner},projectFile=join(root,'projects'),ownerFile=join(root,'owner')
 writeFileSync(projectFile,JSON.stringify({demo:root}),{mode:0o600})
 writeFileSync(ownerFile,JSON.stringify({...scope,enabled:true}),{mode:0o600})
 if(bot)h.bots.qwen={botUserId:h.id(),role:'qwen',enabled:true}
 const calls=[]
 const runtime=install({...h.runtime,advisor,prepareWork:async()=>({cwd:root}),finishWork:async()=>({ok:true,summary:'fixture passed'}),ownerFile,projectFile,coordinator:{inboundRouter:{handleInboundMessage:async()=>{}}},
  runQwen:async input=>{calls.push(input);return run?run(input):{answer:'Qwen response'}}},assert.fail,assert.fail,assert.fail)
 const thread=h.id()
 const local={alias:'demo',pin:bind('demo',projectFile),role:'codex',ownerTools:true,prompt:'仅本机 PRIVATE'}
 const d={...scope,local,roles:['codex'],text:local.prompt,answers:{},sent:{}}
 h.db.prepare('insert into team_discussion values(?,?,?,?,?)').run(thread,thread,JSON.stringify(d),'done',Date.now()-1)
 const send=async(text,roles=[],extra={})=>{
  const mentions=roles.map(r=>({id:h.bots[r].botUserId}))
  const message={id:h.id(),guildId:guild,channelId:thread,author:{id:h.owner,bot:false},mentions,
   timestamp:new Date().toISOString(),content:mentions.map(u=>'<@'+u.id+'>').join(' ')+' '+text,...extra}
  for(const receivedByBot of ['paperclip',...roles,...roles,'paperclip'])
   await runtime.coordinator.inboundRouter.handleInboundMessage({message,receivedByBot})
  await h.tick()
  return h.row(message.id)
 }
 return {...h,thread,send,calls,runtime,ownerFile}
}

test('owner direct mentions use exactly one verified sender, same scope context and no adaptive delegation',async t=>{
 const h=fixture(t)
 const first=await h.send('运行测试',['qwen'])
 assert.equal(first.state,'done')
 assert.equal(h.calls.length,1)
 assert.equal(h.calls[0].alias,'demo')
 assert.doesNotMatch(h.calls[0].context,/PRIVATE/)
 assert.equal(JSON.parse(first.payload).sent['1:qwen'],true)
 assert.ok(h.sent.filter(m=>m.content.includes('Qwen response')).every(m=>m.role==='qwen'))
 await h.send('Qwen4：继续检查')
 assert.match(h.calls[1].context,/Qwen response/)
 assert.equal(h.calls.length,2)
 assert.equal(await h.send('继续'),undefined)
})

test('text fallback and user scope are independent of other accounts and channel IDs',async t=>{
 const h=fixture(t,{bot:false})
 for(const extra of [{channelId:h.runtime.config.discord.parentChannelId},{author:{id:h.other}},{editedTimestamp:'later'},{author:{id:h.owner,bot:true}}])
  assert.equal(await h.send('Qwen4: run',[],extra),undefined)
 assert.equal(await h.send('Qwen4：仅本机检查'),undefined)
 assert.equal(h.calls.length,0)
 assert.equal((await h.send('Qwen4：检查')).state,'done')
 assert.ok(h.sent.some(m=>m.content.includes('**Qwen4**')&&m.content.includes('Qwen response')&&m.role==='paperclip'))
})

test('stop discards late Pi results; bridge recovery does not replay tool requests',async t=>{
 const latch=Promise.withResolvers()
 const h=fixture(t,{run:()=>latch.promise})
 const first=await h.send('read',['qwen'])
 assert.equal(first.state,'running')
 await h.send('停止')
 assert.ok(h.calls[0].stopped())
 latch.resolve({answer:'late answer'})
 await h.tick()
 assert.equal(h.row(first.message).state,'stopped')
 assert.ok(!h.sent.some(x=>x.content.includes('late answer')))
 h.db.prepare("update team_discussion set state='running',payload=? where message=?").run(first.payload,first.message)
 h.runtime.resumeTeam()
 await h.tick()
 assert.equal(h.calls.length,1)
 assert.equal(h.row(first.message).state,'attention')
})

test('same project note survives beyond the recent dialogue, declined commands stay declined',async t=>{
 const h=fixture(t,{advisor:{analyze:async()=>({source:'local',text:'project note'})}})
 const row=await h.send('Qwen4：第一轮')
 await h.send('Qwen4：第二轮')
 assert.match(h.calls[1].context,/project note/)
 const stale=new Date(0).toISOString()
 assert.deepEqual(await h.send('Qwen4：忽略',[],{id:row.message,timestamp:stale}),row)
 assert.equal(await h.send('忽略',['codex','qwen']),undefined)
 writeFileSync(h.ownerFile,'{}')
 assert.equal(await h.send('Qwen4：未授权'),undefined)
 assert.equal(h.calls.length,2)
})

test('general assistant has no project and direct project development uses dedicated workspace',async t=>{
 const h=fixture(t)
 const row=await h.send('请把今天的计划分三点整理',['qwen'],{channelId:h.runtime.config.discord.parentChannelId})
 assert.equal(row.state,'done')
 assert.equal(h.calls[0].alias,null)
 assert.equal(h.calls[0].mode,'chat')
 assert.equal(h.calls[0].context,'[]')
 const next=await h.send('请修复脚本并写测试',['qwen'])
 assert.equal(next.state,'done')
 assert.equal(h.calls[1].mode,'develop')
 assert.ok(h.calls[1].cwd)
 assert.equal(JSON.parse(next.payload).qwen.verified,true)
})
test('a brief automatic query stays local and attaches no write tools',async t=>{
 const h=fixture(t)
 assert.equal((await h.send('自动分配 帮我概括一下')).state,'done')
 assert.equal(h.calls[0].mode,'chat')
 assert.equal(h.calls[0].cwd,undefined)
})

test('owner resumes a stopped checkpoint in the same worktree with new guidance',async t=>{
 const gate=Promise.withResolvers()
 let first=true
 const h=fixture(t,{run:async opts=>{
  if(!first)return {answer:'recovered'}
  first=false
  await opts.onCheckpoint({phase:'ready',steps:2,history:'edit done'})
  return gate.promise
 }})
 const task=await h.send('请修复脚本',['qwen'])
 await h.send('停止',['qwen'])
 gate.resolve({answer:'late'})
 await h.tick()
 assert.equal(h.row(task.message).state,'stopped')
 await h.send('恢复 核对单测',['qwen'])
 assert.equal(h.calls.length,2)
 assert.equal(h.calls[1].checkpoint.steps,2)
 assert.match(h.calls[1].prompt,/核对单测/)
 assert.equal(h.calls[1].cwd,h.calls[0].cwd)
 assert.equal(h.row(task.message).state,'done')
})
test('text fallback cannot launch development without an enabled Qwen identity',async t=>{
 const h=fixture(t,{bot:false})
 assert.equal(await h.send('Qwen4：执行命令 ls'),undefined)
 assert.equal(h.calls.length,0)
})

test('only explicit owner mentions with local opt-in can operate the desktop',async t=>{
 const h=fixture(t),parent=h.runtime.config.discord.parentChannelId
 writeFileSync(h.ownerFile,JSON.stringify({guild:h.runtime.config.discord.guildId,parent,initiator:h.owner,enabled:true,qwenDesktop:true}))
 const first=await h.send('查看桌面',['qwen'],{channelId:parent})
 assert.equal(h.calls[0].desktop,true)
 assert.equal(h.calls[0].alias,null)
 assert.equal(first.state,'done')
 assert.equal(await h.send('查看桌面',['qwen'],{channelId:first.thread,author:{id:h.other}}),undefined)
 await h.send('Qwen4：查看桌面',[],{channelId:first.thread})
 await h.send('自动分配 查看桌面',[],{channelId:first.thread})
 await h.send('查看桌面',['qwen'])
 assert.deepEqual(h.calls.map(c=>c.desktop),[true,false,false,false])
})

test('native reply to Qwen without a typed mention works with ping off or on, once through Paperclip',async t=>{
 for(const ping of [false,true]){
  const h=fixture(t)
  const first=await h.send('你好',['qwen'],{channelId:h.runtime.config.discord.parentChannelId})
  const author=h.bots.qwen.botUserId
  const reply={channelId:first.thread,type:19,verifiedReplyAuthorId:author,referencedMessage:{id:h.id(),author:{id:author,bot:true}},
   mentions:ping?[{id:author}]:[]}
  const next=await h.send('这条消息能收到吗',[],reply)
  assert.equal(next.state,'done')
  assert.equal(h.calls.length,2)
  assert.equal(h.calls[1].prompt,'这条消息能收到吗')
  assert.equal(JSON.parse(next.payload).qwen.sender,'qwen')
  for(const extra of [{verifiedReplyAuthorId:undefined},{editedTimestamp:'later'},{webhookId:h.id()},{author:{id:h.other}},{author:{id:h.owner,bot:true}}])
   assert.equal(await h.send('无效引用',[],{...reply,...extra}),undefined)
  assert.equal(h.calls.length,2)
 }
})
