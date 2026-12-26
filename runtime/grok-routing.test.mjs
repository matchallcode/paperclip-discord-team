import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {peerContext} from './project-context.mjs'
import {harness} from './offline-fixture.mjs'
import {install} from './team.mjs'
import {clawStream} from './live.mjs'
import {bind} from './workspace.mjs'

function fixture(t,{enabled=true,revoked=false,outline='lib/math.py · add:12',reply,review,runQwen}={}){
 const h=harness(),root=realpathSync(mkdtempSync(join(tmpdir(),'pdt-grok-')))
 t.after(()=>{h.db.close();rmSync(root,{recursive:true,force:true})})
 const {guildId:guild,parentChannelId:parent}=h.runtime.config.discord
 const scope={guild,parent,initiator:h.owner},projectFile=join(root,'projects'),ownerFile=join(root,'owner')
 writeFileSync(projectFile,JSON.stringify({demo:root,other:root}),{mode:0o600})
 writeFileSync(ownerFile,JSON.stringify({...scope,enabled:true}),{mode:0o600})
 h.bots.grok={botUserId:h.id(),role:'grok',enabled}
 if(runQwen)h.bots.qwen={botUserId:h.id(),role:'qwen',enabled:true}
 const calls=[],ops=[],discord=h.runtime.discord,request=discord.request
 discord.request=async(role,method,...args)=>method==='GET'?h.sent.filter(m=>m.role===role).map(m=>({
  ...m,channel_id:m.channelId,type:0,edited_timestamp:null,guild_id:guild
 })):request(role,method,...args)
 const invoke=async(r,text,sid,choice,progress,patch,recovery,cloud)=>{
  calls.push({r,text,sid,cloud})
  const answer=text.includes('独立审查上述冻结提案')?'【同意 P1】':
   text.includes('综合问题和发言')?'P1 确认边界':reply?.(r,text)||'确认参数上界。'
  return {answer,confirmed:choice}
 }
 const inspect=async (q,options)=>{ops.push(q)
  if(review)return review(q,options)
  if(q.op==='grok-permission')return {ok:true,scope:(revoked?'b':'a').repeat(64)}
  return q.op==='grok-pr'?{ok:true,scope:'a'.repeat(64),brief:'.'.repeat(3100)+'last-change'}:{ok:true,baseSha:'a'.repeat(40),outline}}
 const router=install({...h.runtime,ownerFile,projectFile,runQwen,coordinator:{inboundRouter:{handleInboundMessage:async()=>{}}}},
  invoke,assert.fail,inspect).coordinator.inboundRouter
 const send=async(text,channelId=parent,roles=['grok'],extra={})=>{
  const mentions=roles.map(r=>({id:h.bots[r].botUserId}))
  const message={id:h.id(),guildId:guild,channelId,author:{id:h.owner,bot:false},mentions,
   timestamp:new Date().toISOString(),content:mentions.map(u=>'<@'+u.id+'>').join(' ')+' '+text,...extra}
  await Promise.all(['paperclip',...roles,'paperclip'].map(receivedByBot=>router.handleInboundMessage({message,receivedByBot})))
  await h.tick()
  const row=h.row(message.id)
  return row&&{...row,d:JSON.parse(row.payload)}
 }
 const native=()=>{
  const thread=h.id()
  const local={alias:'demo',pin:bind('demo',projectFile),role:'codex',ownerTools:true,prompt:'PRIVATE_PROMPT'}
  const d={...scope,local,roles:['codex'],text:local.prompt,answers:{},sent:{}}
  h.db.prepare('insert into team_discussion values(?,?,?,?,?)').run(thread,thread,JSON.stringify(d),'done',Date.now()-1)
  return thread
 }
 return {h,send,calls,ops,native}
}

test('Grok uses an independent sender once per owner message, never reacts to bot echoes',async t=>{
 const {h,send,calls}=fixture(t)
 const row=await send('查询公开资料，不委派')
 assert.equal(row.state,'done')
 assert.deepEqual(calls.map(c=>[c.r,c.cloud]),[['grok',true]])
 assert.equal(h.sent.filter(m=>m.role==='grok').length,1)
 for(const extra of [{mentions:[]},{author:{id:h.owner,bot:true}},{webhookId:h.id()}])
  assert.ok(!await send('请继续',row.thread,['grok'],extra))
 assert.equal(calls.length,1)
})

test('Grok cannot be invoked when disabled',async t=>{
 const {send,calls}=fixture(t,{enabled:false})
 assert.ok(!await send('查资料'))
 assert.equal(calls.length,0)
})

test('only authorized delegation mentions Grok and the original pair votes without recruiting everyone',async t=>{
 const {h,send,calls}=fixture(t,{reply:r=>r==='codex'?'【委派 @Grok：核对边界】':null})
 const row=await send('请邀请 Grok 一起讨论',undefined,['codex'])
 assert.equal(row.d.adaptive.status,'consensus')
 assert.deepEqual(row.d.adaptive.participants,['codex','grok'])
 assert.equal(row.d.adaptive.tasks.length,1)
 assert.ok(h.sent.some(m=>m.role==='codex'&&m.allowed_mentions?.users.includes(h.bots.grok.botUserId)))
 assert.ok(calls.every(c=>!c.cloud))
 const single=await send('只讨论，不要邀请 Grok',undefined,['codex'])
 assert.deepEqual(single.d.adaptive.participants,['codex'])
})

test('owner @Grok in the original native thread receives a bound index and verified replies only',async t=>{
 const {h,send,native,calls,ops}=fixture(t)
 const thread=native()
 const first=await send('检查 add 参数边界，不委派',thread)
 assert.equal(first.state,'done')
 assert.equal(first.d.target.alias,'demo')
 assert.equal(first.d.build,false)
 assert.deepEqual(ops.map(q=>q.op),['parallel-read'])
 assert.match(calls[0].text,/lib\/math.py · add:12/)
 assert.doesNotMatch(calls[0].text,/PRIVATE_PROMPT/)
 assert.equal(calls[0].cloud,true)
 const second=await send('demo 再看一遍')
 assert.equal(second.thread,thread)
 assert.match(calls[1].text,/Grok：.*\n确认参数上界/)
 assert.ok(!await send('检查 other',thread))
 assert.ok(!await send('检查 demo',thread,['grok'],{author:{id:h.other,bot:false}}))
 assert.equal(calls.length,2)
})

test('sensitive project index fails closed before any cloud request',async t=>{
 const {send,native,calls}=fixture(t,{outline:'/Users/owner/private'})
 assert.equal((await send('检查边界',native())).state,'attention')
 assert.equal(calls.length,0)
})

test('Grok stream shows vetted progress events and rejects unexpected receipt IDs',async()=>{
 const steps=[],stream=clawStream(label=>steps.push(label),'grok')
 stream.write('{"progress":"run_running"}\n{"progress":"tool_count","count":3}\n{"progress":"raw","text":"hidden"}\n')
 stream.write('{"issueId":"00000000-0000-4000-8000-000000000001","answer":"done"}')
 assert.equal((await stream.finish()).answer,'done')
 assert.deepEqual(steps,['远端运行中','已观测工具调用 3 次'])
 assert.throws(()=>clawStream(null,'grok').write('{"issueId":"invalid","answer":"done"}\n'),/invalid_issue/)
})

test('single explicit Grok PR review receives every approved change without cloud tools or implicit delegation',async t=>{
 const {send,native,calls,ops}=fixture(t,{reply:()=> '【委派 @Codex：帮我审核】'})
 const thread=native()
 const row=await send('审查 PR #604',thread)
 assert.equal(row.state,'done')
 assert.equal(row.d.projectConsult.lookup.number,604)
 assert.deepEqual(ops.map(q=>[q.op,q.alias,q.number]),[['grok-pr','demo',604],['grok-permission','demo',undefined]])
 assert.deepEqual(calls.map(c=>[c.r,c.cloud]),[['grok',false]])
 assert.match(calls[0].text,/last-change/)
 assert.equal(row.d.adaptive.status,'single')
})

test('both local authors recover Grok feedback only from the original Discord identity and message',async t=>{
 const {h,send,native}=fixture(t)
 const thread=native(),{d}=await send('检查函数边界',thread)
 for(const role of ['codex','antigravity']){
  const read=()=>peerContext({db:h.db,discord:h.runtime.discord,config:h.runtime.config,names:{grok:'Grok'},
   thread,id:s=>createHash('sha256').update(s).digest('hex'),d:{...d,local:{...d.target,ownerTools:true,role}}})
  const verified=await read()
  assert.equal(verified.count,1)
  assert.equal(JSON.parse(verified.text)[0].role,'grok')
  assert.match(verified.text,/确认参数上界/)
  const bot=h.bots.grok
  h.bots.grok={...bot,botUserId:h.id()}
  assert.equal((await read()).count,0)
  h.bots.grok=bot
 }
})

test('a generic continuation cannot export the previous private native prompt',async t=>{
 const {send,native,calls}=fixture(t)
 const thread=native()
 for(const roles of [['grok'],['codex','grok']]){
  for(const text of ['继续','!continue','继续讨论'])assert.ok(!await send(text,thread,roles))
 }
 assert.deepEqual(calls,[])
})

test('explicit code review in a project thread is a lookup even though it contains code',async t=>{
 const {send,native,ops,calls}=fixture(t)
 const thread=native()
 await send('检查参数边界',thread)
 const row=await send('code review PR #42',thread)
 assert.equal(row.d.build,false)
 assert.equal(ops.at(-2).op,'grok-pr')
 assert.equal(ops.at(-2).number,42)
 assert.equal(calls.at(-1).cloud,false)
})

test('revocation between loading a PR and taking the worker slot prevents delivery',async t=>{
 const {send,native,calls,ops}=fixture(t,{revoked:true})
 await send('审查 PR #604',native())
 assert.deepEqual(ops.map(q=>q.op),['grok-pr','grok-permission'])
 assert.deepEqual(calls,[])
})

const pinned={ok:true,repo:'org/demo',number:604,head:'a'.repeat(40),base:'b'.repeat(40),count:2}
const evidence=q=>{
 if(q.op==='review-pin')return pinned
 if(q.op==='review-local')return {...pinned,answer:'local-review-only'}
 if(q.op==='grok-permission')return {ok:true,scope:'c'.repeat(64)}
 if(q.op==='grok-pr')return {...pinned,scope:'c'.repeat(64),brief:'checked-grok-diff'}
 throw Error(q.op)
}

test('joint owner reviews fetch the same PR independently in the original thread',async t=>{
 const {send,native,calls,ops}=fixture(t,{review:evidence})
 const thread=native()
 const row=await send('一起审查 PR #604',thread,['grok','codex','antigravity'])
 assert.equal(row.state,'done')
 assert.equal(row.thread,thread)
 assert.equal(row.d.projectConsult.snapshot.head,pinned.head)
 assert.equal(row.d.build,false)
 assert.equal(ops.filter(o=>o.op==='review-local'&&o.expected.base===pinned.base).length,2)
 assert.equal(ops.filter(o=>o.op==='review-pin').length,2)
 assert.equal(calls.length,1)
 assert.match(calls[0].text,/checked-grok-diff/)
 assert.doesNotMatch(calls[0].text,/PRIVATE_PROMPT|local-review-only/)
 assert.equal(calls[0].cloud,false)
 assert.equal(Object.keys(row.d.sent).length,3)
})

test('both local reviewers can review latest without cloud dispatch',async t=>{
 const {send,native,calls,ops}=fixture(t,{review:evidence})
 const row=await send('审查 demo 最新 PR',native(),['codex','antigravity'])
 assert.equal(row.state,'done')
 assert.deepEqual(ops.map(x=>x.number),[null,604,604,604])
 assert.equal(calls.length,0)
})

test('revision change or missing cloud evidence never counts as a completed team review',async t=>{
 for(const change of ['grok-pr','review-pin']){
  let n=0
  const {send,native,calls,h}=fixture(t,{review:q=>q.op===change&&(change==='grok-pr'||n++)?{...evidence(q),head:'d'.repeat(40)}:evidence(q)})
  const row=await send('审查 PR #604',native(),['grok','codex'])
  assert.equal(row.state,'attention')
  if(change==='grok-pr')assert.equal(calls.length,0)
  assert.ok(!h.sent.some(m=>m.content.includes('审查收齐')))
 }
})

test('plain continue retains the first requirement even beyond 850 characters',async t=>{
 const {send,calls}=fixture(t)
 const row=await send('保持旧客户端兼容。'+'文'.repeat(920)+'请只讨论，不委派')
 assert.ok(row)
 const next=await send('继续',row.thread,[])
 assert.match(next.d.text,/保持旧客户端兼容/)
 assert.match(calls.at(-1).text,/保持旧客户端兼容/)
})

test('private local review reports are never inherited by another cloud role',async t=>{
 const {send,native,calls}=fixture(t,{review:evidence})
 const thread=native()
 const first=await send('审查 PR #604',thread,['grok','codex'])
 assert.equal(first.state,'done')
 const next=await send('讨论一下产品方向，不委派',thread,['dot'])
 assert.equal(next.state,'done')
 assert.equal(calls.at(-1).r,'dot')
 assert.doesNotMatch(calls.at(-1).text,/local-review-only|checked-grok-diff/)
})


test('explicit Qwen mentions review the same pinned PR solo or alongside a native agent',async t=>{
 for(const roles of [['qwen'],['codex','qwen']]){
  const inputs=[]
  const {send,native,calls,ops,h}=fixture(t,{
   review:async(q,options)=>{
    if(q.op!=='review-local'||q.role!=='qwen')return evidence(q)
    const answer=await options.reviewBatch('verified repository evidence',new AbortController().signal)
    return {...pinned,answer}
   },
   runQwen:async input=>{inputs.push(input);return {answer:'independent evidence review'}}
  })
  const thread=native()
  const row=await send('审查 PR #604',thread,roles)
  assert.equal(row?.state,'done')
  assert.equal(row.thread,thread)
  assert.equal(row.d.projectConsult.snapshot.head,pinned.head)
  assert.equal(row.d.sent['review:qwen'],true)
  assert.equal(inputs.length,1)
  assert.equal(inputs[0].snapshotOnly,true)
  assert.equal(inputs[0].context,'[]')
  assert.ok(!inputs[0].prompt.includes('PRIVATE_PROMPT'))
  assert.equal(ops.filter(o=>o.op==='review-local').length,roles.length)
  assert.equal(calls.length,0)
  assert.ok(h.sent.some(m=>m.role==='qwen'&&m.content.includes('independent evidence review')))
 }
})
