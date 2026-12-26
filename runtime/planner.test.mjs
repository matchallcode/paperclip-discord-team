import test from 'node:test'
import assert from 'node:assert/strict'
import {plan,isBuild} from './planner.mjs'

const names={codex:'Codex',antigravity:'Antigravity',muse:'Muse',claw:'OpenClaw',dot:'Dot',dot2:'Dot2'}
const roster=lead=>({developer:'antigravity',tester:'codex',assignments:{antigravity:'实现',codex:'测试',dot:'需求',[lead]:'主持'}})
function mock(lead,reply){
  const d={text:'请开发一个加法函数',roles:[lead]},posts=[],calls=[]
  const opts={d,names,save:()=>{},stopped:()=>false,session:k=>k,notify:()=>{},
    invoke:async(r,text,key)=>{
      const a=d.adaptive
      calls.push({r,text,key})
      const answer=reply?.(a,r)??({open:JSON.stringify(roster(lead)),task:'覆盖零',draft:'add(a,b) 返回两数之和 '+a.version,vote:'【同意 P'+a.version+'】'})[a.phase]
      return {answer}
    },
    post:async(r,key,body,targets)=>{posts.push({r,key,body,targets})}}
  return {opts,d,calls,posts}
}
for(const lead of Object.keys(names))test(lead+' leads and invites only chosen agents',async()=>{
  const {opts,d,posts,calls}=mock(lead)
  assert.equal(await plan(opts),'consensus')
  const {developer,tester,assignments}=roster(lead)
  assert.equal(d.plan.lead,lead)
  assert.equal(d.plan.developer,developer)
  assert.equal(d.plan.tester,tester)
  assert.deepEqual(d.plan.assignments,assignments)
  assert.equal(posts[0].r,lead)
  assert.deepEqual(posts[0].targets,Object.keys(assignments).filter(r=>r!==lead))
  assert.equal(d.adaptive.tasks.length,posts[0].targets.length)
  assert.ok(d.adaptive.tasks.every(t=>t.status==='answered'))
  assert.ok(calls.every(c=>Object.hasOwn(assignments,c.r)))
  assert.ok(calls.filter(c=>c.text.includes('冻结提案')).every(c=>c.text.includes(d.plan.proposal)))
  const n=calls.length
  await plan(opts)
  assert.equal(calls.length,n)
})
test('all vote again on each revision, including third version',async()=>{
  const {opts,d}=mock('dot2',(a,r)=>a.phase==='vote'&&a.version<3&&r==='dot'?'【修订 P'+a.version+'】需增加说明':undefined)
  assert.equal(await plan(opts),'consensus')
  assert.equal(d.plan.version,3)
  assert.equal(d.adaptive.ballots.length,d.adaptive.participants.length*3)
})
for(const [label,reply] of Object.entries({
  'unknown participant':a=>a.phase==='open'?JSON.stringify({...roster('codex'),assignments:{...roster('codex').assignments,intruder:'测试'}}):undefined,
  'same author':a=>a.phase==='open'?JSON.stringify({...roster('codex'),developer:'codex'}):undefined,
  'missing member':a=>a.phase==='task'?'':undefined,
  'stale vote':a=>a.phase==='vote'?'【同意 P0】':undefined,
  'blocked':a=>a.phase==='task'?'【阻塞】':undefined,
  'repeat proposal':a=>a.phase==='draft'?'add(x,y)':a.phase==='vote'?'【修订 P1】需说明':undefined
}))test(label+' cannot produce plan',async()=>{
  const {opts,d}=mock('codex',reply)
  assert.equal(await plan(opts),'paused')
  assert.equal(d.plan,undefined)
})
test('owner can stop during recruitment',async()=>{
  const {opts,d,posts,calls}=mock('codex')
  opts.stopped=()=>calls.length>0
  assert.equal(await plan(opts),'stopped')
  assert.equal(d.plan,undefined)
  assert.equal(posts.length,0)
})
test('resume posted recruitment after delivery failure without duplicate dispatch',async()=>{
  const {opts,d,calls}=mock('muse')
  const post=opts.post
  opts.post=async()=>{throw Error('delivery')}
  await assert.rejects(plan(opts))
  opts.post=post
  assert.equal(await plan(opts),'consensus')
  assert.equal(calls.filter(c=>c.key==='1:muse').length,1)
  assert.equal(d.adaptive.tasks.length,3)
})
test('route build requests, keep discussion only out of execution',()=>{
  for(const s of ['开发小工具','请实现函数','帮我写个脚本','Build a parser'])assert.ok(isBuild(s))
  for(const s of ['只讨论开发','不要写代码','讨论思路','discussion only: build a parser'])assert.ok(!isBuild(s))
})
