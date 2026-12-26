import assert from 'node:assert/strict'
import test from 'node:test'
import {repoPlan} from './repoplan.mjs'

const names={codex:'Codex',antigravity:'Antigravity',muse:'Muse',claw:'OpenClaw',dot:'Dot',dot2:'Dot2'}
function fixture(text='改文案',roles=['codex'],respond){
 const repo={multi:true,alias:'demo',repo:'demo',visibility:'local',base:'main',baseSha:'a'.repeat(40),commands:[['pnpm','test']]}
 const d={roles,text:'本机团队 demo '+text,repo}
 const calls=[],posts=[],states=[]
 const opts={d,names:{...names},outline:'src/only-local.ts',history:'',save:()=>states.push(JSON.stringify(d)),
   stopped:()=>false,session:k=>k,notify(){},post:(role,key,body)=>posts.push(body),
   invoke:async(role,text)=>{
    const a=d.adaptive
    calls.push({role,text})
    const answer=respond?.(role,text,a)??({open:text.split('格式 ').at(-1),task:'验收正常路径',draft:'交付版本 '+(a.version+1),vote:'【同意 P'+a.version+'】'})[a.phase]
    return {answer}
   }}
 return {opts,d,calls,posts,states}
}
const denial=JSON.stringify({developer:'codex',tester:'antigravity',assignments:{codex:'开发',antigravity:'测试',claw:'复核'},paths:{codex:['a.ts'],antigravity:['b.ts']}})
for(const [text,count] of [['修正文案',1],['重构跨模块接口',2],['迁移数据库',3],['生产发布',4],['六人开发',4],['全员参加',4],['6 人协作',4]]){
 test(text+' chooses two authors plus '+count+' independent reviewers',async()=>{
  const {d,opts}=fixture(text)
  assert.equal(await repoPlan(opts),'consensus')
  assert.equal(d.plan.reviewers.length,count)
  assert.deepEqual(new Set(d.adaptive.participants),new Set(['codex','antigravity',...d.plan.reviewers]))
  assert.equal(d.adaptive.ballots.length,2+count)
  assert.ok(d.plan.reviewers.every(r=>!['codex','antigravity'].includes(r)))
 })
}
test('explicit mentions are mandatory even when the lead suggests fewer people',async()=>{
 const {d,opts}=fixture('改文案',['codex','dot','dot2'],(_r,_text,a)=>a.phase==='open'?denial:undefined)
 assert.equal(await repoPlan(opts),'paused')
 assert.equal(d.adaptive.tasks.length,0)
})
test('missing reviewers never downgrade an explicit six-member request',async()=>{
 const {opts,calls}=fixture('全员讨论')
 delete opts.names.muse
 assert.equal(await repoPlan(opts),'paused')
 assert.equal(calls.length,0)
})
test('routine work can run without three optional reviewers, never without an independent vote',async()=>{
 for(const enabled of [false,true]){
  const {opts,d}=fixture()
  for(const r of ['muse','dot','dot2'])delete opts.names[r]
  if(!enabled)delete opts.names.claw
  assert.equal(await repoPlan(opts),enabled?'consensus':'paused')
  if(enabled)assert.deepEqual(d.plan.reviewers,['claw'])
 }
})
test('preserve every objection and ask all retained members again',async()=>{
 const {opts,d,calls}=fixture('修正文案',['codex','dot'],(r,t,a)=>a.phase==='vote'&&a.version===1&&r==='dot'?'【修订 P1】必须兼容旧格式':undefined)
 assert.equal(await repoPlan(opts),'consensus')
 assert.deepEqual(d.plan.reviewers,['dot'])
 assert.equal(d.plan.version,2)
 assert.equal(d.adaptive.ballots.filter(b=>b.version===2&&b.vote==='yes').length,3)
 assert.ok(calls.some(c=>c.role==='codex'&&c.text.includes('必须兼容旧格式')))
})
test('only local author recruitment sees the transient inventory',async()=>{
 for(const lead of ['codex','antigravity','dot']){
  const {opts,calls,states,posts}=fixture('补异常处理',[lead])
  assert.equal(await repoPlan(opts),'consensus')
  assert.deepEqual(calls.filter(c=>c.text.includes('only-local')).map(c=>c.role),lead==='dot'?[]:[lead])
  assert.ok(![...states,...posts].some(v=>v.includes('only-local')))
 }
})
test('an unavailable optional reviewer is irrelevant only after a different roster is frozen',async()=>{
 for(const role of ['claw','muse']){
  const {d,opts}=fixture()
  opts.post=()=>{delete opts.names[role]}
  assert.equal(await repoPlan(opts),role==='muse'?'consensus':'paused')
  assert.deepEqual(d.adaptive.participants,['codex','antigravity','claw'])
 }
})
