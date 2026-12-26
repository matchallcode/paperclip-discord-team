import assert from 'node:assert/strict'
import test from 'node:test'
import {repoPlan} from './repoplan.mjs'
const names={codex:'Codex',antigravity:'Antigravity',muse:'Muse',claw:'OpenClaw',dot:'Dot',dot2:'Dot2'}
function scenario(lead='codex',override){
  const repo={repo:'owner/team',base:'main',baseSha:'b'.repeat(40),source:'src/format.ts',test:'tests/format.test.ts',context:'PRIVATE_SOURCE'}
  const d={text:'请开发状态格式化工具',roles:[lead],repo}
  const roster={developer:'antigravity',tester:'codex',assignments:{codex:'测试',antigravity:'实现',[lead]:'主持与履行分工',dot:'验收边界'}}
  const calls=[],posts=[]
  const opts={d,names:{...names},history:'PRIVATE_HISTORY',save:()=>{},stopped:()=>false,session:k=>k,notify:()=>{},
    invoke:async(role,text,key)=>{
      calls.push({role,text,key})
      const a=d.adaptive
      const answer=override?.(a,role,roster)??({open:JSON.stringify(roster),task:'需要异常处理',draft:'format(status) 返回简述 '+a.version,vote:'【同意 P'+a.version+'】'})[a.phase]
      return {answer}
    },
    post:async(role,key,body,targets)=>{posts.push({role,key,body,targets})}}
  return {opts,d,roster,calls,posts}
}
for(const lead of Object.keys(names))test(lead+' leads, recruits, and freezes repo, paths and both approval stages',async()=>{
  const {opts,d,roster,calls,posts}=scenario(lead)
  assert.equal(await repoPlan(opts),'consensus')
  assert.deepEqual(d.plan.assignments,roster.assignments)
  assert.equal(d.plan.lead,lead)
  assert.equal(d.plan.developer,roster.developer)
  assert.equal(d.plan.tester,roster.tester)
  assert.equal(posts[0].role,lead)
  assert.deepEqual(posts[0].targets,Object.keys(roster.assignments).filter(r=>r!==lead))
  assert.ok(d.adaptive.tasks.every(t=>t.status==='answered'))
  assert.ok(calls.every(c=>Object.hasOwn(roster.assignments,c.role)))
  assert.doesNotMatch(JSON.stringify({calls,posts}),/PRIVATE_SOURCE|PRIVATE_HISTORY/)
  const {repo,base,baseSha,source,test}=d.repo
  for(const s of [repo,base,baseSha,source,test,'确认开发','创建 PR','合并','另行确认'])assert.ok(d.plan.proposal.includes(s))
  assert.equal(d.plan.proposal,d.adaptive.proposals.at(-1).text)
  assert.equal(d.plan.version,d.adaptive.version)
  for(const r of d.adaptive.participants){
    const b=d.adaptive.ballots.find(b=>b.role===r&&b.vote==='yes'&&b.version===d.plan.version)
    assert.ok(calls.find(c=>c.key===b.key).text.includes(d.plan.proposal))
  }
  const total=calls.length
  await repoPlan(opts)
  assert.equal(calls.length,total)
})
test('fresh votes required beyond two rounds',async()=>{
  const {opts,d}=scenario('claw',(a,r)=>a.phase==='vote'&&a.version<3&&r==='dot'?'【修订 P'+a.version+'】需说明异常':undefined)
  assert.equal(await repoPlan(opts),'consensus')
  assert.equal(d.plan.version,3)
  assert.equal(d.adaptive.ballots.length,3*d.adaptive.participants.length)
})
for(const [label,response] of Object.entries({
  sameCoder:(a,r,t)=>a.phase==='open'?JSON.stringify({...t,developer:t.tester}):undefined,
  externalDeveloper:(a,r,t)=>a.phase==='open'?JSON.stringify({...t,developer:'dot'}):undefined,
  missingLead:(a,r,t)=>a.phase==='open'?JSON.stringify({...t,assignments:{codex:'测试',antigravity:'实现'}}):undefined,
  unlisted:(a,r,t)=>a.phase==='open'?JSON.stringify({...t,assignments:{...t.assignments,unknown:'审查'}}):undefined,
  staleVote:a=>a.phase==='vote'?'【同意 P0】':undefined,
  blocked:a=>a.phase==='task'?'【阻塞】':undefined
}))test(label+' fails closed',async()=>{
  const {opts,d}=scenario('muse',response)
  assert.equal(await repoPlan(opts),'paused')
  assert.equal(d.plan,undefined)
})
test('unavailable coder or ambiguous files fail before dispatch',async()=>{
  for(const mark of [o=>delete o.names.codex,o=>o.d.repo.source=o.d.repo.test,o=>o.d.repo.baseSha='']){
    const {opts,d,calls}=scenario('claw')
    mark(opts)
    assert.equal(await repoPlan(opts),'paused')
    assert.equal(calls.length,0)
    assert.equal(d.plan,undefined)
  }
})

function sixPerson(){
  const s=scenario()
  s.d.text='六人验收 命名导出 foo'
  Object.assign(s.d.repo,{visibility:'public',source:'src/foo.mjs',test:'tests/foo.test.mjs'})
  Object.assign(s.roster.assignments,{muse:'正常输入',claw:'公开实现边界',dot2:'异常输入'})
  return s
}
test('six-person acceptance freezes all six votes and the named export',async()=>{
  const {opts,d,roster}=sixPerson()
  assert.equal(await repoPlan(opts),'consensus')
  assert.equal(d.plan.exportName,'foo')
  assert.deepEqual(d.plan.assignments,roster.assignments)
  assert.match(d.plan.proposal,/六人验收/)
  assert.deepEqual(new Set(d.adaptive.participants),new Set(Object.keys(names)))
  const votes=d.adaptive.ballots.filter(b=>b.version===d.plan.version&&b.vote==='yes')
  assert.deepEqual(new Set(votes.map(b=>b.role)),new Set(Object.keys(names)))
})
test('six-person recruitment cannot silently drop any reviewer',async()=>{
  for(const role of ['muse','dot','dot2','claw']){
    const {opts,d,roster}=sixPerson()
    delete roster.assignments[role]
    assert.equal(await repoPlan(opts),'paused',role)
    assert.equal(d.plan,undefined)
  }
})
test('six-person acceptance requires an available team, public ESM files and a named export before dispatch',async()=>{
  for(const mark of [o=>delete o.names.dot2,o=>o.d.repo.visibility='private',o=>o.d.repo.source='src/foo.ts',
    o=>o.d.repo.test='tests/foo.test.ts',o=>o.d.text='六人验收']){
    const {opts,d,calls}=sixPerson()
    mark(opts)
    assert.equal(await repoPlan(opts),'paused')
    assert.equal(calls.length,0)
    assert.equal(d.plan,undefined)
  }
})
test('fixed author roles do not duplicate conflicting model-generated publication timing',async()=>{
 const {opts,d,roster}=sixPerson()
 roster.assignments.antigravity='验收通过后才能创建PR'
 assert.equal(await repoPlan(opts),'consensus')
 assert.doesNotMatch(d.plan.proposal,/验收通过后才能创建PR/)
 assert.match(d.plan.proposal,/文件测试与互审通过后推送分支并创建 PR/)
 assert.match(d.plan.proposal,/PR 发布后进入六人验收/)
})
