import assert from 'node:assert/strict'
import test from 'node:test'
import {repoPlan} from './repoplan.mjs'

function fixture(){
 const names={codex:'Codex',antigravity:'Antigravity',muse:'Muse',claw:'OpenClaw',dot:'Dot',dot2:'Dot2'}
 const paths={codex:['src/schema.ts','tests/schema.test.ts'],antigravity:['runtime/check.py','runtime/test_check.py']}
 const repo={multi:true,alias:'project',repo:'owner/project',visibility:'public',base:'main',baseSha:'b'.repeat(40),
   commands:[['pnpm','install','--offline','--frozen-lockfile','--ignore-scripts'],['pnpm','verify']],
   native:[['pnpm','test:mac']],paths,internal:'/Users/hidden'}
 const d={text:'本机团队 project 六人验收 schema',roles:['dot'],repo}
 const roster={developer:'codex',tester:'antigravity',assignments:{...names}}
 const calls=[]
 const opts={d,names,history:'PRIVATE',save(){},stopped:()=>false,session:k=>k,notify(){},post(){},
  invoke:async(role,text)=>{
   calls.push({role,text})
   return {answer:({open:JSON.stringify(roster),task:'检查异常',draft:'两个模块使用同一序列化格式',vote:'【同意 P1】'})[d.adaptive.phase]}
  }}
 return {opts,d,repo,roster,paths,calls}
}

test('multi-module proposal freezes both authors, tests and native consent before six votes',async()=>{
 const {opts,d,repo,roster,paths,calls}=fixture()
 roster.paths={codex:['other.ts'],antigravity:['other.py']}
 assert.equal(await repoPlan(opts),'consensus')
 assert.deepEqual(d.plan.paths,paths)
 assert.equal(d.plan.exportName,undefined)
 assert.equal(d.plan.lead,'dot')
 assert.equal(d.adaptive.ballots.length,6)
 for(const part of [...paths.codex,...paths.antigravity,repo.baseSha,...[...repo.commands,...repo.native].map(a=>a.join(' ')),'额外单次审批','完整测试','创建 GitHub PR','合并另行确认'])
  assert.ok(d.plan.proposal.includes(part),part)
 assert.doesNotMatch(JSON.stringify(calls),/other\.ts|PRIVATE|\/Users\/hidden/)
 assert.equal(calls.filter(c=>c.text.includes(d.plan.proposal)).length,6)
})

test('lead can propose a scope for a local-only multilingual project',async()=>{
 const {opts,d,repo,roster}=fixture()
 repo.visibility='local'
 repo.repo=repo.alias='本地开发'
 repo.native=[]
 delete repo.paths
 roster.paths={codex:['src/lib.rs','src/test.rs'],antigravity:['client/lib.go','client/test.go']}
 assert.equal(await repoPlan(opts),'consensus')
 assert.deepEqual(d.plan.paths,roster.paths)
 assert.match(d.plan.proposal,/仅交付本机分支/)
 assert.doesNotMatch(d.plan.proposal,/GitHub|额外单次审批/)
})

test('invalid or overlapping scopes fail before invitations',async()=>{
 for(const value of ['src/schema.ts','src/SCHEMA.ts','src/schema.ts/other.ts','/etc/path.py','a/../b.py','.env','a/.git/config.ts','node_modules/b.ts','secrets.py','x.py\n','sub\\dir.py']){
  const {opts,d,repo,calls}=fixture()
  repo.paths.antigravity=[value]
  assert.equal(await repoPlan(opts),'paused',value)
  assert.equal(d.plan,undefined)
  assert.equal(calls.length,0)
 }
})

test('reject unsafe command disclosure, missing reviewers and missing or conflicting lead scope',async()=>{
 for(const mark of [s=>s.repo.commands=[],s=>s.repo.native=[['/Users/dev/script']],s=>s.repo.native=[['echo','--token']],
  s=>s.repo.commands=[['node','--dir=/Users/test']],s=>delete s.opts.names.muse,s=>delete s.repo.paths,s=>{delete s.repo.paths;s.roster.paths={codex:['app.py'],antigravity:['app.py']}},
  s=>delete s.roster.assignments.dot2,s=>s.roster.assignments.dot2='read /Users/hidden/id']){
  const s=fixture()
  mark(s)
  assert.equal(await repoPlan(s.opts),'paused')
  assert.equal(s.d.plan,undefined)
  assert.ok(s.calls.every(c=>c.role==='dot'))
 }
})

function manyFiles(n){
 const group=part=>Array.from({length:n},(_,i)=>'packages/'+part+'/src/schema/field-'+i+'.test.ts')
 return {codex:group('api'),antigravity:group('web')}
}

test('a 50-file proposal is paginated once and the owner card links to the six-vote version',async t=>{
 const {harness}=await import('./offline-fixture.mjs')
 const {install}=await import('./team.mjs')
 const {mkdtempSync,realpathSync,writeFileSync,rmSync}=await import('node:fs')
 const {tmpdir}=await import('node:os')
 const {join}=await import('node:path')
 const {createHash}=await import('node:crypto')
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'pages-')))
 const projectFile=join(dir,'projects.json')
 writeFileSync(projectFile,JSON.stringify({project:dir}),{mode:0o600})
 const h=harness({projectFile})
 t.after(()=>{h.db.close();rmSync(dir,{recursive:true,force:true})})
 h.bots.dot2={role:'dot2',botUserId:h.id(),enabled:true}
 const {roster,repo}=fixture()
 roster.paths=manyFiles(25)
 const prompts=[]
 async function invoke(role,text,sid,choice){
  prompts.push({role,text})
  const answer=text.includes('你是负责人')?JSON.stringify(roster):
   text.includes('综合问题和发言')?'统一 API 和网页字段格式':
   text.includes('独立审查上述冻结提案')?'【同意 P1】':'核对边界'
  return {answer,confirmed:choice}
 }
 const coordinator={inboundRouter:{handleInboundMessage:async()=>{}}}
 const {commands,base,baseSha,visibility}=repo
 const runtime=install({...h.runtime,coordinator},invoke,assert.fail,async q=>{
  assert.equal(q.op,'inspect')
  return {ok:true,repo:repo.repo,github:true,repoId:42,commands,base,baseSha,visibility,native:[]}
 })
 const {guildId,parentChannelId}=runtime.config.discord
 const id=h.id(),tag=h.bots.codex.botUserId
 await runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot:'paperclip',message:{
  id,guildId,channelId:parentChannelId,author:{id:h.owner,bot:false},timestamp:new Date().toISOString(),
  mentions:[{id:tag}],content:'<@'+tag+'> 本机团队 project 开发跨模块字段校验并测试'
 }})
 await h.tick()
 assert.equal(h.row(id).state,'pending')
 const d=JSON.parse(h.row(id).payload)
 assert.deepEqual(d.plan.paths,roster.paths)
 const proposal=d.plan.proposal
 assert.ok(proposal.length>2000)
 assert.ok(prompts.every(p=>p.text.length<=6000))
 assert.equal(new Set(prompts.filter(p=>p.text.includes(proposal)).map(p=>p.role)).size,6)
 const {key}=d.adaptive.proposals.at(-1)
 const digest=createHash('sha256').update(proposal).digest('hex')
 const first=d.receipts[key+':0']
 assert.ok(d.receipts[key+':1'])
 assert.ok(h.sent.every(p=>p.content.length<=2000))
 assert.ok(h.sent.find(p=>p.id===first).content.includes(digest))
 const [card]=h.cards(id)
 assert.ok(card.content.includes('https://discord.com/channels/'+guildId+'/'+id+'/'+first))
 assert.ok(card.content.includes(digest))
 await runtime.coordinator.handleInteraction({kind:'component',receivedByBot:'paperclip',
  guildId,channelId:id,userId:h.owner,messageId:card.id,interactionId:h.id(),
  customId:card.components[0].components[1].custom_id})
 const updated=h.edits.find(e=>e.m===card.id).payload
 assert.ok(updated.content.length<=2000)
 assert.ok(updated.content.includes(digest))
 assert.deepEqual(updated.components,[])
})

test('a manifest beyond the full-review budget pauses before any partial ballot',async()=>{
 const {opts,d,roster,repo,calls}=fixture()
 delete repo.paths
 roster.paths=manyFiles(60)
 assert.equal(await repoPlan(opts),'paused')
 assert.equal(d.plan,undefined)
 assert.equal(d.adaptive.ballots.length,0)
 assert.ok(calls.every(c=>c.text.length<=6000))
})
