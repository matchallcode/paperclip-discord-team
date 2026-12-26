import assert from 'node:assert/strict'
import test from 'node:test'
import {accept} from './acceptance.mjs'

const cases={muse:{args:[1],expected:true},claw:{args:[0],expected:false},
  dot:{args:[-1],expected:false},dot2:{args:[2],expected:true}}
const sourceText='export function foo(n){return n>0}'
function scenario(){
  const d={repo:{repo:'owner/team',visibility:'public',source:'src/foo.mjs',test:'tests/foo.test.mjs'},
    text:'六人验收 命名导出 foo，判断正数',plan:{exportName:'foo',assignments:{
      codex:'实现',antigravity:'测试',muse:'正数',claw:'零',dot:'负数',dot2:'大于一'}}}
  const r={head:'a'.repeat(40)}
  const requests=[],calls=[],posts=[],saved=[]
  const answers=Object.fromEntries(Object.entries(cases).map(([role,v])=>[role,JSON.stringify(v)]))
  const results={evidence:{ok:true,sourceText},cases:{ok:true,tests:4}}
  const opts={d,r,message:'thread',stopped:()=>false,session:k=>k,save:()=>saved.push(structuredClone(d.acceptance)),
    ops:async input=>{requests.push(input);return results[input.op]},
    ask:async(role,prompt,sid,review)=>{calls.push({role,prompt,sid,review});return {answer:answers[role]}},
    post:async(role,key,body)=>posts.push({role,key,body})}
  return {opts,d,r,requests,calls,posts,saved,answers,results}
}
test('four independent cases run against the same head, with public source only in OpenClaw review',async()=>{
  const {opts,d,r,requests,calls,posts,saved}=scenario()
  assert.equal(await accept(opts),true)
  assert.deepEqual(requests.map(q=>q.op),['evidence','cases'])
  assert.ok(requests.every(q=>q.head===r.head&&q.repo===d.repo.repo))
  assert.equal(requests[1].exportName,'foo')
  assert.deepEqual(requests[1].cases,cases)
  assert.equal(new Set(calls.map(c=>c.sid)).size,4)
  for(const {role,prompt,review} of calls){
    assert.equal(review,role==='claw'?sourceText:undefined)
    assert.ok(prompt.includes(d.plan.assignments[role])&&prompt.includes(d.text))
    assert.ok(!prompt.includes(sourceText))
  }
  assert.deepEqual(new Set(posts.map(p=>p.role)),new Set(Object.keys(cases)))
  assert.ok(posts.every(p=>p.body.includes(JSON.stringify(cases[p.role]))&&!p.body.includes(sourceText)))
  assert.deepEqual(d.acceptance,{head:r.head,cases,tests:4})
  assert.deepEqual(saved.at(-1),d.acceptance)
})
test('failed evidence, stale head or stop prevents reviewer dispatch',async()=>{
  for(const mark of [s=>s.results.evidence={ok:false},s=>s.d.acceptance={head:'b'.repeat(40),cases:{}},s=>s.opts.stopped=()=>true]){
    const s=scenario()
    mark(s)
    assert.equal(await accept(s.opts),false)
    assert.equal(s.calls.length,0)
    assert.ok(!s.requests.some(q=>q.op==='cases'))
  }
})
test('invalid, missing and duplicate reviewer inputs never reach execution',async()=>{
  for(const answer of [undefined,'not JSON','{"args":[{}],"expected":true}','{"args":[4],"expected":true,"extra":1}',JSON.stringify(cases.dot)]){
    const s=scenario()
    s.answers.dot2=answer
    assert.equal(await accept(s.opts),false)
    assert.deepEqual(s.requests.map(q=>q.op),['evidence'])
    assert.equal(s.d.acceptance.tests,undefined)
  }
})
test('resume collects only the missing reviewer and rechecks source',async()=>{
  const s=scenario()
  s.answers.dot2=undefined
  assert.equal(await accept(s.opts),false)
  s.calls.length=0
  s.answers.dot2=JSON.stringify(cases.dot2)
  assert.equal(await accept(s.opts),true)
  assert.deepEqual(s.calls.map(c=>c.role),['dot2'])
  assert.deepEqual(s.requests.map(q=>q.op),['evidence','evidence','cases'])
})
test('partial, failed or cancelled execution cannot certify the candidate',async()=>{
  for(const mark of [s=>s.results.cases={ok:true,tests:3},s=>s.results.cases={ok:false,tests:4},
    s=>s.opts.stopped=()=>s.requests.some(q=>q.op==='cases')]){
    const s=scenario()
    mark(s)
    assert.equal(await accept(s.opts),false)
    assert.equal(s.d.acceptance.tests,undefined)
  }
})
test('duplicate input retries only the duplicate with a fresh upstream identity',async()=>{
 const s=scenario()
 s.answers.dot2=s.answers.dot
 assert.equal(await accept(s.opts),false)
 const old=s.calls.find(c=>c.role==='dot2').sid
 s.calls.length=0
 s.answers.dot2=JSON.stringify(cases.dot2)
 assert.equal(await accept(s.opts),true)
 assert.equal(s.calls.length,1)
 assert.notEqual(s.calls[0].sid,old)
})
test('before publication all four author inputs without receiving any source',async()=>{
 const s=scenario()
 assert.equal(await accept({...s.opts,before:true,r:undefined}),true)
 assert.deepEqual(s.d.preflight.cases,cases)
 assert.equal(s.d.acceptance,undefined)
 assert.equal(s.requests.length,0)
 assert.ok(s.calls.every(c=>c.review===undefined&&!c.prompt.includes('read 工具')))
 assert.equal(await accept(s.opts),true)
 assert.equal(new Set(s.calls.map(c=>c.sid)).size,8)
})
