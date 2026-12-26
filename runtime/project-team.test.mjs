import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtempSync,realpathSync,rmSync,writeFileSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {harness} from './offline-fixture.mjs'
import {install} from './team.mjs'
import {bind} from './workspace.mjs'

const paths={codex:['src/a.ts','tests/a.test.ts'],antigravity:['runtime/b.py','runtime/test_b.py']}
const team={developer:'codex',tester:'antigravity',assignments:{codex:'实现甲',antigravity:'实现乙',muse:'接口',claw:'兼容',dot:'异常',dot2:'边界'}}
const reviewers=['claw','dot','dot2','muse']
const task='本机团队 demo Codex[src/a.ts, tests/a.test.ts] Antigravity[runtime/b.py、runtime/test_b.py] 开发两个模块并测试'
const digest='c'.repeat(64),head='b'.repeat(40)
const hashes=Object.fromEntries(Object.values(paths).flat().map(file=>[file,'f'.repeat(64)]))

function fixture(t,{grok=false,automatic=false,github=true,native=false,repair=false,miss,verdict,reject,supplement,explain,suite,wait,refresh}={}){
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'team-fixture-')))
 const projectFile=join(dir,'projects.json')
 const register=name=>{
  const path=join(dir,name)
  mkdirSync(path)
  writeFileSync(projectFile,JSON.stringify({demo:path}),{mode:0o600})
 }
 register('original')
 const h=harness({projectFile})
 if(automatic){
  h.runtime.teamProjectFile=join(dir,'profiles')
  writeFileSync(h.runtime.teamProjectFile,JSON.stringify({demo:{repo:'owner/demo',commands:[['pnpm','verify']],autonomy:'until-merge'}}),{mode:0o600})
  h.runtime.checkCI=async()=>({status:'passed',summary:'verified'})
 }
 const {db,id,bots,owner,tick,row,cards}=h
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})})
 if(grok)bots.grok={role:'grok',botUserId:id(),enabled:true}
 bots.dot2={role:'dot2',botUserId:id(),enabled:true}
 const {guildId,parentChannelId}=h.runtime.config.discord
 const operations=[],criteria=[],decisions=[]
 const sequence=()=>operations.map(q=>q.op)
 const data=m=>JSON.parse(row(m).payload)
 async function invoke(role,prompt,sid,choice,progress,proof,recoverOnly){
  if(prompt.includes('独立审查上述冻结提案')&&miss?.(role,recoverOnly))return {error:'cli_timeout'}
  let answer='测试空输入。'
  if(prompt.includes('你是负责人'))answer=JSON.stringify(grok?{...team,assignments:{...team.assignments,grok:"异步异常"}}:team)
  else if(prompt.includes('综合问题和发言'))answer='两个模块共享相同验证规则。'
  else if(prompt.includes('独立审查上述冻结提案'))answer='【同意 P1】'
  else if(prompt.includes('请提出一项')){
   criteria.push(role)
   answer=role+' 检查空输入'
  }else if(prompt.includes('独立判断')){
   decisions.push({role,prompt,proof})
   const expected=prompt.match(/一行 PASS ([a-f0-9]{12}) /)?.[1]
   const pass=expected?'PASS '+expected+' 已确认空输入验证':'PASS'
   answer=verdict??(role===explain&&decisions.filter(x=>x.role===role).length===1?'PASS。附注':role===reject&&!(supplement&&prompt.includes('补证复审'))?'FIX 缺少异常验证':pass)
  }
  return {answer,confirmed:choice}
 }
 async function ops(q){
  operations.push(structuredClone(q))
  switch(q.op){
   case 'inspect':return {ok:true,repo:supplement?'matchallcode/paperclip-discord-team':github?'owner/demo':'demo',base:'main',baseSha:'a'.repeat(40),visibility:github?'public':'local',github,
    commands:[['pnpm','verify']],native:native?[['pnpm','test:mac']]:[],...(github?{repoId:123}:{})}
   case 'modules':return {ok:true,digest,hashes,reviews:{codex:'PASS 通过',antigravity:'PASS 通过'}}
   case 'repair':return {ok:true,digest:'e'.repeat(64),hashes,reviews:{codex:'PASS OK',antigravity:'PASS OK'}}
   case 'suite':
    if(repair&&q.candidate===digest)return {ok:false,digest,repairable:true,error:'suite_1_failed'}
    if(wait)await wait
    return {ok:true,digest:q.candidate,suites:native?2:1,evidence:{digest:q.candidate,mode:'metadata',byRole},...suite}
   case 'supplement':return {ok:true,digest:q.candidate,suites:1,evidence:{...evidence,focused:[{framework:'vitest',passed:2,failed:0,skipped:0}]},...refresh}
   case 'evidence':return {ok:true,digest:q.candidate,suites:native?2:1,evidence,...refresh}
   case 'deliver':return {ok:true,head,branch:'team/'+q.session,...(github?{url:'https://github.com/owner/demo/pull/9',number:9,tests:native?2:1,hashes,digest:q.candidate}:{})}
   case 'integrate':return {ok:true,mergeSha:'d'.repeat(40)}
   default:assert.fail(q.op)
  }
 }
 const coordinator={inboundRouter:{handleInboundMessage:async()=>{}}}
 const runtime=install({...h.runtime,coordinator},invoke,assert.fail,ops)
 async function send(text=task,thread){
  const tag=bots.codex.botUserId
  const message={id:id(),guildId,channelId:thread??parentChannelId,author:{id:owner,bot:false},
   timestamp:new Date().toISOString(),mentions:thread?[]:[{id:tag}],content:thread?text:'<@'+tag+'> '+text}
  await runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot:'paperclip',message})
  await tick()
  return message.id
 }
 async function click(m,index,button=0,userId=owner){
  const card=cards(m)[index]
  assert.ok(card,JSON.stringify(h.sent.map(p=>p.content)))
  await runtime.coordinator.handleInteraction({kind:'component',interactionId:id(),interactionToken:'offline',receivedByBot:'paperclip',guildId,channelId:m,messageId:card.id,userId,customId:card.components[0].components[button].custom_id})
  await tick()
 }
 return {...h,register,send,click,data,sequence,operations,criteria,decisions,projectFile,dir}
}

test('six members approve a four-file project, verify the exact candidate and gate both native tests and merge',async t=>{
 const f=fixture(t,{native:true})
 const m=await f.send()
 assert.equal(f.row(m).state,'pending')
 assert.equal(f.data(m).repo.pin,bind('demo',f.projectFile))
 assert.deepEqual(f.data(m).plan.paths,paths)
 assert.equal(f.data(m).adaptive.ballots.filter(b=>b.vote==='yes').length,6)
 assert.ok(!JSON.stringify(f.sent).includes(f.dir))
 await f.click(m,0,0,f.other)
 assert.deepEqual(f.sequence(),['inspect'])
 await f.click(m,0)
 assert.deepEqual(f.sequence(),['inspect','modules'])
 assert.deepEqual(f.criteria.sort(),reviewers)
 assert.deepEqual(f.operations[1].paths,paths)
 assert.deepEqual(Object.keys(f.operations[1].criteria).sort(),reviewers)
 assert.ok(f.cards(m)[1].content.includes(digest.slice(0,16)))
 await f.click(m,1,0,f.other)
 assert.deepEqual(f.sequence(),['inspect','modules'])
 await f.click(m,1)
 assert.deepEqual(f.sequence(),['inspect','modules','suite','deliver'])
 assert.equal(f.operations[2].nativeApproved,true)
 assert.deepEqual(f.decisions.map(d=>d.role).sort(),reviewers)
 assert.ok(f.decisions.every(d=>d.prompt.includes(digest.slice(0,12))&&d.prompt.includes('pnpm test:mac')))
 assert.equal(f.row(m).state,'pending')
 assert.match(f.cards(m)[2].content,/4 个文件/)
 await f.click(m,2,0,f.other)
 assert.equal(f.operations.length,4)
 await Promise.all([f.click(m,2),f.click(m,2)])
 assert.deepEqual(f.sequence(),['inspect','modules','suite','deliver','integrate'])
 assert.ok(f.operations.slice(2).every(x=>x.candidate===digest))
 assert.equal(f.operations.at(-1).delivery.head,head)
 assert.equal(f.row(m).state,'done')
})

test('local project delivers only a local branch without a GitHub merge card',async t=>{
 const f=fixture(t,{github:false})
 const m=await f.send()
 await f.click(m,0)
 assert.deepEqual(f.sequence(),['inspect','modules','suite','deliver'])
 assert.equal(f.operations[2].nativeApproved,false)
 assert.equal(f.cards(m).length,1)
 assert.equal(f.row(m).state,'done')
 assert.ok(f.sent.some(p=>p.content.includes('team/'+m)))
})

test('stopping while a suite is running prevents late results from triggering delivery',async t=>{
 const {promise,resolve}=Promise.withResolvers()
 const f=fixture(t,{wait:promise})
 const m=await f.send()
 await f.click(m,0)
 await f.send('停止',m)
 resolve()
 await f.tick()
 assert.equal(f.row(m).state,'stopped')
 assert.deepEqual(f.sequence(),['inspect','modules','suite'])
 assert.equal(f.decisions.length,0)
})

for(const [reason,options] of Object.entries({veto:{reject:'dot'},failed:{suite:{ok:false}},stale:{suite:{digest:'0'.repeat(64)}}})){
 test('project '+reason+' blocks publication',async t=>{
  const f=fixture(t,options)
  const m=await f.send()
  await f.click(m,0)
  assert.equal(f.row(m).state,'attention')
  assert.deepEqual(f.sequence(),['inspect','modules','suite'])
  assert.equal(f.cards(m).length,1)
 })
}

test('native denial blocks the test subprocess even on a second click',async t=>{
 const f=fixture(t,{native:true})
 const m=await f.send()
 await f.click(m,0)
 await f.click(m,1,1)
 await f.click(m,1)
 assert.equal(f.row(m).state,'attention')
 assert.deepEqual(f.sequence(),['inspect','modules'])
})

test('changed local binding after the vote never starts authors',async t=>{
 const f=fixture(t)
 const m=await f.send()
 f.register('replacement')
 await f.click(m,0)
 assert.deepEqual(f.sequence(),['inspect'])
 assert.equal(f.criteria.length,0)
})

test('retry after a transient suite failure verifies the same candidate without rerunning authors',async t=>{
 const suite={ok:false}
 const f=fixture(t,{suite})
 const m=await f.send()
 await f.click(m,0)
 assert.equal(f.row(m).state,'attention')
 suite.ok=true
 await f.send('重试发布',m)
 assert.deepEqual(f.sequence(),['inspect','modules','suite','suite','deliver'])
 assert.ok(f.operations.slice(2).every(q=>q.candidate===digest))
 assert.deepEqual(f.criteria.sort(),reviewers)
 assert.equal(f.row(m).state,'pending')
})

for(const legacy of [true,false])test('explanatory pass requires a fresh ballot without repeating tests, legacy='+legacy,async t=>{
 const f=fixture(t,{explain:'muse'})
 const m=await f.send()
 await f.click(m,0)
 assert.equal(f.row(m).state,'attention')
 const d=f.data(m)
 assert.equal(d.moduleReview.decisions.muse,undefined)
 if(legacy){
  delete d.moduleReview.verdictFormat
  d.moduleReview.decisions.muse='FIX'
  f.db.prepare('update team_discussion set payload=? where message=?').run(JSON.stringify(d),m)
 }
 await f.send('重试发布',m)
 assert.deepEqual(f.sequence(),['inspect','modules','suite','deliver'])
 assert.equal(f.decisions.length,5)
 assert.equal(f.decisions.at(-1).role,'muse')
})

test('a repaired tree needs its own native permission and independent votes',async t=>{
 const f=fixture(t,{repair:true,native:true})
 const m=await f.send()
 await f.click(m,0)
 await f.click(m,1)
 assert.deepEqual(f.sequence(),['inspect','modules','suite','repair'])
 assert.ok(f.cards(m)[2].content.includes('e'.repeat(16)))
 await f.click(m,1)
 assert.equal(f.decisions.length,0)
 assert.equal(f.sequence().length,4)
 await f.click(m,2)
 assert.deepEqual(f.sequence(),['inspect','modules','suite','repair','suite','deliver'])
 assert.ok(f.operations.slice(-2).every(q=>q.candidate==='e'.repeat(64)))
 assert.equal(f.decisions.length,4)
 assert.ok(f.decisions.every(d=>d.prompt.includes('e'.repeat(12))))
})

const byRole=Object.fromEntries(reviewers.map(r=>[r,'unique-check-'+r+'-end']))
const evidence={digest,mode:'public-diff',byRole}
test('scoped public review binds read receipt and role-specific reasons to the candidate',async t=>{
 const f=fixture(t,{suite:{evidence},verdict:'PASS '+digest.slice(0,12)+' 已核对空输入边界的断言'})
 const m=await f.send()
 assert.match(f.cards(m)[0].content,/脱敏差异/)
 await f.click(m,0)
 assert.equal(f.decisions.length,4)
 for(const {role,prompt,proof} of f.decisions){
  assert.equal(proof,role==='claw'?byRole.claw:undefined)
  for(const key of reviewers)assert.equal(prompt.includes(byRole[key]),key===role&&role!=='claw')
 }
 assert.equal(f.data(m).moduleReview.findings.claw.readDiff,true)
 assert.equal(f.sequence().at(-1),'deliver')
})
for(const [title,options] of [
 ['private target',{github:false}],
 ['wrong evidence digest',{suite:{evidence:{...evidence,digest:'0'.repeat(64)}}}],
 ['bare approval',{verdict:'PASS'}],
 ['missing evidence',{suite:{evidence:null},verdict:'PASS'}],
 ['negative reason',{verdict:'PASS '+digest.slice(0,12)+' 证据不足，请不要合并'}],
 ['excessive reason',{verdict:'PASS '+digest.slice(0,12)+' 核对'.repeat(60)}],
 ['mixed veto',{verdict:'PASS '+digest.slice(0,12)+' FIX 请检查边界'}]
])test('review blocks '+title,async t=>{
 const f=fixture(t,{suite:{evidence},...options})
 const m=await f.send()
 await f.click(m,0)
 assert.equal(f.sequence().at(-1),'suite')
 if(options.github===false||options.suite)assert.equal(f.decisions.length,0)
})

for(const revoked of [true,false])test('public diff retry refreshes scope and preserves existing votes, revoked='+revoked,async t=>{
 const fresh='freshly verified diff'
 const f=fixture(t,{suite:{evidence},native:true,explain:'claw',
   refresh:revoked?{ok:false,error:'visibility_changed'}:{evidence:{...evidence,byRole:{...byRole,claw:fresh}}}})
 const m=await f.send()
 await f.click(m,0)
 await f.click(m,1)
 assert.equal(f.row(m).state,'attention')
 const d=f.data(m)
 assert.equal(d.moduleReview.suite.evidence.byRole.claw,undefined)
 // A checkpoint from the previous bridge persisted the entire packet.
 d.moduleReview.suite.evidence=evidence
 f.db.prepare('update team_discussion set payload=? where message=?').run(JSON.stringify(d),m)
 await f.send('重试发布',m)
 assert.equal(f.operations[3].op,'evidence')
 assert.equal(f.operations[3].nativeApproved,undefined)
 assert.equal(f.operations.filter(q=>q.op==='suite').length,1)
 assert.equal(f.data(m).moduleReview.suite.evidence.byRole.claw,undefined)
 assert.deepEqual(f.data(m).moduleReview.findings.dot2,d.moduleReview.findings.dot2)
 if(revoked){
  assert.equal(f.decisions.length,4)
  assert.equal(f.sequence().at(-1),'evidence')
 }else{
  assert.equal(f.decisions.length,5)
  assert.equal(f.decisions.at(-1).proof,fresh)
  assert.equal(f.sequence().at(-1),'deliver')
 }
})

test('the initiator can retry only a missing local vote on the identical proposal',async t=>{
 const calls=[]
 const f=fixture(t,{miss:role=>{calls.push(role);return role==='antigravity'&&calls.filter(x=>x===role).length===1}})
 const m=await f.send()
 const before=f.data(m).adaptive
 assert.equal(before.reason,'missing_answer')
 await f.send('重试表决',m)
 assert.equal(f.row(m).state,'pending')
 assert.deepEqual(f.data(m).adaptive.proposals,before.proposals)
 assert.equal(calls.length,7)
 assert.equal(calls.at(-1),'antigravity')
 assert.deepEqual(f.sequence(),['inspect'])
})
test('a remote retry can only look up the original response',async t=>{
 const recoveries=[]
 const f=fixture(t,{miss:(role,recoverOnly)=>{
  if(role!=='dot')return false
  recoveries.push(recoverOnly)
  return !recoverOnly
 }})
 const m=await f.send()
 assert.equal(f.data(m).adaptive.reason,'missing_answer')
 await f.send('重试表决',m)
 assert.deepEqual(recoveries,[false,true])
 assert.equal(f.row(m).state,'pending')
})

test('retry reconciles an already delivered vote and refreshes only the missing remote receipt',async t=>{
 const f=fixture(t,{miss:(role,recovery)=>role==='dot2'&&!recovery})
 const m=await f.send()
 const d=f.data(m),a=d.adaptive
 const key=a.jobs.find(j=>j.role==='claw').key
 const receipt=d.receipts[key+':0']
 delete d.sent[key];delete d.receipts[key+':0']
 d.pendingParts={[key+':0']:true}
 a.status='running';delete a.reason
 f.db.prepare("update team_discussion set state='attention',payload=? where message=?").run(JSON.stringify(d),m)
 await f.send('重试表决',m)
 assert.equal(f.data(m).receipts[key+':0'],receipt)
 assert.equal(f.row(m).state,'pending')
})

test('FIX is durable before posting to Discord and cannot be voted away',async t=>{
 const f=fixture(t,{reject:'dot'})
 const m=await f.send()
 const discord=f.runtime.discord,post=discord.postMessage
 let persisted
 discord.postMessage=async(role,thread,payload)=>{
  if(role==='dot'&&payload.content.includes('独立复核 · FIX'))persisted=f.data(m).moduleReview.decisions.dot
  return post(role,thread,payload)
 }
 await f.click(m,0)
 assert.equal(persisted,'FIX')
 await f.send('重试发布',m)
 assert.equal(f.decisions.length,4)
 assert.equal(f.row(m).state,'attention')
 assert.equal(f.sequence().at(-1),'suite')
})

for(const condition of ['delivered','unavailable','pending'])test('a legacy interruption after FIX cannot reopen voting: '+condition,async t=>{
 const f=fixture(t,{reject:'dot'})
 const m=await f.send()
 await f.click(m,0)
 const d=f.data(m),state=d.moduleReview
 const key='decision:dot:'+state.attempt
 assert.equal(state.decisions.dot,'FIX')
 delete state.decisions.dot
 if(condition==='unavailable')f.runtime.discord.listChannelMessages=async()=>[]
 if(condition==='pending'){
  delete d.receipts[key+':0']
  delete d.sent[key]
  d.pendingParts[key+':0']=true
 }
 f.db.prepare('update team_discussion set payload=? where message=?').run(JSON.stringify(d),m)
 await f.send('重试发布',m)
 await f.send('重试发布',m)
 assert.equal(f.data(m).moduleReview.attempt,state.attempt)
 assert.equal(f.data(m).moduleReview.decisions.dot,condition==='delivered'?'FIX':undefined)
 assert.equal(f.decisions.length,4)
 assert.equal(f.row(m).state,'attention')
 assert.equal(f.sequence().at(-1),'suite')
})

test('an interrupted PASS receipt can trigger a fresh vote but never supplies the vote itself',async t=>{
 const f=fixture(t,{explain:'dot'})
 const m=await f.send()
 await f.click(m,0)
 const d=f.data(m)
 delete d.moduleReview.ambiguous
 f.db.prepare('update team_discussion set payload=? where message=?').run(JSON.stringify(d),m)
 await f.send('重试发布',m)
 assert.equal(f.decisions.length,5)
 assert.equal(f.decisions.at(-1).role,'dot')
 assert.equal(f.sequence().at(-1),'deliver')
})

for(const revoked of [true,false])test('supplement requires separate owner request, new evidence and original reviewer, revoked='+revoked,async t=>{
 const f=fixture(t,{suite:{evidence},supplement:true,reject:'claw',refresh:revoked?{ok:false}:{}})
 const m=await f.send()
 await f.click(m,0)
 assert.equal(f.data(m).moduleReview.decisions.claw,'FIX')
 await f.send('重试发布',m)
 await f.send('补证复审 000000000000 完整脱敏差异',m)
 assert.equal(f.decisions.length,4)
 await f.send('补证复审 '+digest.slice(0,12)+' 完整脱敏差异',m)
 assert.equal(f.operations.filter(q=>q.op==='supplement').length,1)
 assert.equal(f.operations.filter(q=>q.op==='suite').length,1)
 if(revoked){
  assert.equal(f.data(m).moduleReview.decisions.claw,'FIX')
  assert.equal(f.row(m).state,'attention')
 }else{
  assert.equal(f.decisions.length,5)
  assert.equal(f.decisions.at(-1).role,'claw')
  assert.match(f.data(m).moduleReview.supplement.vetoes.claw,/^FIX/)
  assert.equal(f.sequence().at(-1),'deliver')
 }
})

test('project policy uses one thread across owner requests and stops at new merge cards',async t=>{
 const h=fixture(t,{automatic:true})
 const first=await h.send(task+' 六人协作')
 assert.equal(h.data(first).merge?.status,'pending',JSON.stringify(h.sent.map(x=>x.content).slice(-3)))
 assert.equal(h.cards(first).length,1)
 assert.ok(h.sent.some(x=>x.content.includes('交付报告')))
 const busy=await h.send(task)
 assert.ok(!h.row(busy))
 await h.click(first,0,1)
 const next=await h.send(task+' 六人协作')
 assert.equal(h.row(next).thread,first)
 assert.match(h.data(next).projectContext,/PR #9/)
 assert.equal(h.data(next).merge?.status,'pending')
 assert.notEqual(h.data(next).merge.nonce,h.data(first).merge.nonce)
 assert.ok(!h.sequence().includes('integrate'))
})

for(const reject of [undefined,'grok']){
 test('Grok independent review is bound to a seven-member candidate, veto='+!!reject,async t=>{
  const evidence={digest,mode:'metadata',byRole:{...byRole,grok:'async-check'}}
  const f=fixture(t,{grok:true,reject,suite:{evidence}})
  const m=await f.send(task+' 七人协作')
  assert.equal(f.data(m).adaptive.ballots.filter(b=>b.vote==='yes').length,7)
  await f.click(m,0)
  const review=f.decisions.find(d=>d.role==='grok')
  assert.ok(review.prompt.includes(digest.slice(0,12)))
  assert.match(review.prompt,/async-check/)
  assert.doesNotMatch(review.prompt,/unique-check-/)
  assert.equal(review.proof,undefined)
  assert.equal(f.data(m).moduleReview.decisions.grok,reject?'FIX':'PASS')
  assert.equal(f.sequence().includes('deliver'),!reject)
 })
}
