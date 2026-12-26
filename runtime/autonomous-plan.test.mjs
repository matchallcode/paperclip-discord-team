import test from 'node:test'
import assert from 'node:assert/strict'
import {repoPlan} from './repoplan.mjs'

function fixture(onVote){
  const names={codex:'Codex',antigravity:'Antigravity',muse:'Muse',claw:'OpenClaw',dot:'Dot',dot2:'Dot2'}
  const d={roles:['codex'],text:'本机团队 demo 改进参数检查',autonomy:{enabled:true},
    repo:{multi:true,alias:'demo',repo:'org/demo',visibility:'private',base:'main',baseSha:'c'.repeat(40),
          commands:[['team-scope','ci_select']],paths:{codex:['a.py'],antigravity:['test_a.py']}}}
  const votes=[],posts=[],notices=[]
  const opts={d,names,save(){},post:(role,key,body)=>posts.push({role,key,body}),notify:body=>notices.push(body),
    stopped:()=>false,session:key=>'session-'+key,invoke:async(role,text,id)=>{
      const a=d.adaptive
      switch(a.phase){
        case 'open':return {answer:text.split('格式 ').at(-1)}
        case 'task':return {answer:'应覆盖空值'}
        case 'draft':return {answer:'处理空值和无效类型 P'+(a.version+1)}
        case 'vote':
          votes.push({role,id,text,recover:a.recoverOnly?.includes(id)??false})
          return onVote?.(role,a,votes)??{answer:'【同意 P'+a.version+'】'}
      }
    }}
  return {opts,d,votes,posts,notices}
}

test('explicit full-team selection requires six votes and recovers only a missing ballot on its original issue',async()=>{
  const {opts,d,votes,posts,notices}=fixture((role,a)=>role==='muse'&&!a.recoverOnly?{error:'muse_pending_timeout'}:undefined)
  d.text+=' 六人协作'
  assert.equal(await repoPlan(opts),'consensus')
  assert.equal(d.plan.reviewers.length,4)
  assert.equal(d.adaptive.ballots.length,6)
  assert.equal(votes.length,7)
  const [first,retry]=votes.filter(v=>v.role==='muse')
  assert.deepEqual(retry,{...first,recover:true})
  assert.equal(posts.filter(p=>p.body.includes('**表决 P1')).length,6)
  assert.match(d.plan.proposal,/自动开工/)
  assert.match(d.plan.proposal,/合并另行确认/)
  assert.doesNotMatch(notices.join(''),/等待发起人确认/)
})
test('a reply timeout has a finite retry budget and never becomes approval',async()=>{
  const {opts,d,votes}=fixture(role=>role==='dot2'?{error:'dot2_pending_timeout'}:undefined)
  d.roles.push('dot2')
  assert.equal(await repoPlan(opts),'paused')
  assert.equal(d.adaptive.reason,'missing_answer')
  assert.equal(votes.filter(v=>v.role==='dot2').length,3)
  assert.equal(d.plan,undefined)
})
test('a dissent is recorded and the next version requires six new affirmative votes',async()=>{
  const {opts,d}=fixture((role,a)=>role==='claw'&&a.version===1?{answer:'【修订 P1】说明空值行为'}:undefined)
  d.text+=' 六人协作'
  assert.equal(await repoPlan(opts),'consensus')
  assert.equal(d.plan.version,2)
  assert.ok(d.adaptive.ballots.some(b=>b.version===1&&b.vote==='revise'))
  assert.equal(d.adaptive.ballots.filter(b=>b.version===2&&b.vote==='yes').length,6)
})
test('disabled participants prevent planning before any side effects',async()=>{
  const {opts,posts}=fixture()
  delete opts.names.claw
  assert.equal(await repoPlan(opts),'paused')
  assert.equal(posts.length,0)
})
for(const [mentions,reviewers] of [[[],['claw']],[['dot2'],['dot2']],[['dot','muse'],['dot','muse']]]){
 test('autonomous review uses exactly '+reviewers.join(','),async()=>{
  const {opts,d,votes}=fixture()
  d.text+=' 跨模块重构及集成测试'
  d.roles.push(...mentions)
  for(const r of ['muse','dot','dot2','claw'])if(!reviewers.includes(r))delete opts.names[r]
  assert.equal(await repoPlan(opts),'consensus')
  assert.deepEqual(d.plan.reviewers,reviewers)
  assert.deepEqual(new Set(votes.map(v=>v.role)),new Set(['codex','antigravity',...reviewers]))
 })
}
test('automated recruitment does not distribute the task to unrequested extra reviewers',async()=>{
 const {opts,d,posts}=fixture()
 const invoke=opts.invoke
 opts.invoke=async(...args)=>{
   const result=await invoke(...args)
   if(d.adaptive.phase!=='open')return result
   const roster=JSON.parse(result.answer)
   roster.assignments.dot='验收'
   return {answer:JSON.stringify(roster)}
 }
 assert.equal(await repoPlan(opts),'paused')
 assert.equal(d.adaptive.reason,'invalid_roster')
 assert.ok(posts.every(p=>p.role==='codex'))
})
test('a negated six-person request never dispatches extra agents',async()=>{
  const {opts,d}=fixture()
  d.text+=' 不要六人参与，按需安排'
  assert.equal(await repoPlan(opts),'consensus')
  assert.deepEqual(d.plan.reviewers,['claw'])
})

for(const [text,roles,count] of [
 ['全员参与',[],7],['七人协作',[],7],['7 个 Agent 参与',[],7],
 ['六人协作',[],6],['不要七人参与',[],3],['核对依赖',['grok'],3]
]){
 test('optional Grok reviewer · '+text,async()=>{
  const {opts,d,votes}=fixture()
  opts.names.grok='Grok'
  d.text+=' '+text
  d.roles.push(...roles)
  assert.equal(await repoPlan(opts),'consensus')
  assert.equal(votes.length,count)
  assert.equal(d.plan.reviewers.includes('grok'),count===7||roles.includes('grok'))
  if(roles.length)assert.deepEqual(d.plan.reviewers,roles)
 })
}
test('explicit seven-member requirement fails closed if Grok is unavailable',async()=>{
 const {opts,d,votes}=fixture()
 d.text+=' 七人协作'
 assert.equal(await repoPlan(opts),'paused')
 assert.deepEqual(votes,[])
})
