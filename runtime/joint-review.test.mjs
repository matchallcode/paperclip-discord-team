import assert from 'node:assert/strict'
import test from 'node:test'
import {jointReview} from './joint-review.mjs'

function fixture({extra={},source='local',failAt,stopAt,runQwen}={}){
 const alias='example'
 const snap={ok:true,repo:'org/example',number:8,base:'a'.repeat(40),head:'b'.repeat(40),count:2}
 const d={target:{alias,pin:'d'.repeat(64)},projectConsult:{lookup:{alias,number:8}},text:'审查 PR 8',
  roles:['codex','antigravity'],answers:{},sent:{}}
 const notes=[],calls=[],reviews=[]
 let stopped=false
 const advisor={localEnabled:()=>true,async analyze(op,project,text){
  calls.push({op,project,text})
  if(stopAt===calls.length)stopped=true
  if(failAt===calls.length)return null
  return {text:'核查关联测试 '+calls.length,source}
 }}
 const run=()=>jointReview({d,advisor,runQwen,progress(){},notify:text=>notes.push(text),save(){},valid:()=>true,stopped:()=>stopped,
  enqueue:(_,fn)=>fn(),post:(_,key)=>{d.sent[key]=true},ops:async (q,opts)=>{
   if(q.preflight)return {...snap,preview:'start'+' '.repeat(10996)+'😀'+' '.repeat(11004)+'end',withheld:1,...extra}
   if(q.op==='review-local'){
    reviews.push(q)
    if(q.role==='qwen')return {...snap,answer:await opts.reviewBatch('checked complete evidence',new AbortController().signal)}
    return {...snap,answer:'独立意见'}
   }
   return snap
  }})
 return {run,d,calls,reviews,notes}
}

test('team review isolates complete local preflight, discloses omissions and reuses its record',async()=>{
 const {run,calls,d,reviews,notes}=fixture()
 assert.equal(await run(),true)
 assert.equal(calls.length,3)
 assert.ok(calls.every(({op,project,text})=>op==='preflight'&&project==='example'&&text.length<=12000&&text.isWellFormed()))
 assert.match(calls[0].text,/start/)
 assert.match(calls.at(-1).text,/end$/)
 assert.match(d.projectConsult.preflight,/全部 3 批已返回 · 1 个文件含脱敏/)
 assert.ok(notes.some(n=>n.includes('核查关联测试 3')))
 assert.doesNotMatch(JSON.stringify(d),/start/)
 assert.doesNotMatch(JSON.stringify(reviews),/核查关联测试|start/)
 assert.equal(Object.keys(d.sent).length,2)
 assert.equal(await run(),true)
 assert.equal(calls.length,3)
})

test('no partial, stale, cloud or oversized preview can stand in for reviewers',async()=>{
 for(const options of [{failAt:2},{extra:{base:'c'.repeat(40)}},{source:'cloud'},{extra:{oversized:true}}]){
  const {run,calls,d,reviews}=fixture(options)
  assert.equal(await run(),true)
  assert.equal(reviews.length,2)
  if(options.extra)assert.equal(calls.length,0)
  assert.doesNotMatch(d.projectConsult.preflight,/核查关联测试/)
 }
})

test('stop during a batch suppresses both the preview and later calls',async()=>{
 const {run,calls,d}=fixture({stopAt:1})
 await assert.rejects(run(),/revision/)
 assert.equal(calls.length,1)
 assert.equal(d.projectConsult.preflight,undefined)
})

test('explicit solo and joint Pi reviews use pinned evidence without history, advice or votes',async()=>{
 for(const roles of [['qwen'],['codex','qwen']]){
  const inputs=[]
  const {d,run,calls,reviews}=fixture({runQwen:async input=>{inputs.push(input);return {answer:'Pi report'}}})
  d.roles=roles
  assert.equal(await run(),true)
  assert.equal(inputs.length,1)
  assert.equal(calls.length,0)
  const [input]=inputs
  assert.equal(input.context,'[]')
  assert.equal(input.snapshotOnly,true)
  assert.equal(input.mode,'review')
  assert.equal(input.prompt,'checked complete evidence')
  assert.equal(input.pin,d.target.pin)
  assert.equal(reviews.length,roles.length)
  assert.ok(reviews.every(r=>r.expected.head===d.projectConsult.snapshot.head))
  assert.match(d.answers['review:qwen'],/Pi report/)
  assert.doesNotMatch(JSON.stringify(d),/checked complete evidence/)
  assert.equal(d.sent['review:qwen'],true)
  assert.equal(d.merge,undefined)
  assert.equal(await run(),true)
  assert.equal(inputs.length,1)
 }
})

test('Pi failure never substitutes advisory or peer results for a signed-off batch',async()=>{
 const {d,run,notes}=fixture({runQwen:async()=>({error:'qwen_offline'})})
 d.roles=['antigravity','qwen']
 assert.equal(await run(),false)
 assert.deepEqual(d.sent,{'review:antigravity':true})
 assert.ok(notes.at(-1).includes('缺少 qwen'))
})
