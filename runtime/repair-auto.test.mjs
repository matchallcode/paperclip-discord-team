import test from 'node:test'
import assert from 'node:assert/strict'
import {modules} from './project-team.mjs'

function job(vetoLimit=1){
 const reviewers=['muse','dot','dot2','claw']
 const labels=Object.fromEntries(reviewers.map(role=>[role,'interface checks']))
 const d={text:'task',repo:{visibility:'private',commands:[['check']],native:[]},
  autonomy:{enabled:true},adaptive:{participants:reviewers},plan:{proposal:'plan',assignments:labels},development:{}}
 let round=0
 const calls=[],votes=[]
 const opts={d,session:k=>k,save(){},stopped:()=>false,notify:async()=>{},post:async()=>{},
  ask:async(role,prompt,sid)=>{
   if(sid.startsWith('criterion:'))return {answer:'verify checks'}
   votes.push(sid)
   if(role==='muse'&&!d.adaptive.recoverOnly?.includes(sid))return {error:'muse_pending_timeout'}
   return {answer:role==='dot'&&round<vetoLimit?'FIX missing test '+round:'PASS '+String(round).repeat(12)+' verified checks'}
  },
  ops:async q=>{
   calls.push(q)
   if(q.op==='repair')round++
   const digest=String(round).repeat(64)
   if(q.op==='suite')return {ok:true,digest,suites:1,evidence:{mode:'metadata',digest,byRole:labels}}
   if(q.op==='deliver')return {ok:true,digest,head:String(round).repeat(40)}
   return {ok:true,digest}
  }}
 return {opts,d,calls,votes}
}

test('a veto is retained, authors repair, every reviewer votes on the new candidate, missing Muse reuses the same session',async()=>{
 const {opts,d,calls,votes}=job()
 assert.equal((await modules(opts)).digest,'1'.repeat(64))
 assert.deepEqual(calls.map(q=>q.op),['modules','suite','repair','suite','deliver'])
 assert.equal(calls[2].feedback.vetoes.dot,'FIX missing test 0')
 assert.equal(d.moduleReview.repairHistory[0].decisions.dot,'FIX')
 assert.equal(new Set(votes).size,8)
 assert.equal(votes.length,10)
 assert.equal(Object.keys(d.moduleReview.findings).length,4)
})

test('only the failed published SHA can trigger another local repair and full review',async()=>{
 const {opts,d,calls}=job(0)
 const result=d.development.result=await modules(opts)
 const retry=head=>modules({...opts,resume:true,ciFailure:{head,summary:'compile check'}})
 assert.equal(await retry('stale'),undefined)
 assert.equal(calls.length,3)
 assert.equal((await retry(result.head)).head,'1'.repeat(40))
 assert.deepEqual(calls.slice(3).map(q=>q.op),['repair','suite','deliver'])
 assert.equal(calls[3].feedback.head,result.head)
})

test('repeated vetoes exhaust the existing repair budget without publication',async()=>{
 const {opts,d,calls}=job(9)
 assert.equal(await modules(opts),undefined)
 assert.equal(calls.filter(q=>q.op==='repair').length,2)
 assert.equal(calls.some(q=>q.op==='deliver'),false)
 assert.equal(d.moduleReview.vetoes.dot,'FIX missing test 2')
})

test('one native retry uses the same task, never retries scope mismatches or publication',async()=>{
 for(const error of ['antigravity_native_failed','snapshot_changed']){
  const {opts,d}=job(0)
  const actual=opts.ops
  const seen=[]
  const result=await modules({...opts,sleep:async()=>{},ops:async q=>{
   if(q.op==='modules'){
    seen.push(q)
    if(seen.length===1)return {ok:false,error}
   }
   return actual(q)
  }})
  if(error==='snapshot_changed'){assert.equal(seen.length,1);assert.equal(result,undefined)}
  else{assert.equal(result.ok,true);assert.deepEqual(seen[0],seen[1]);assert.equal(d.moduleReview.authorRetries['modules:0'],error)}
 }
})
