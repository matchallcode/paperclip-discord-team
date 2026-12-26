import assert from 'node:assert/strict'
import test from 'node:test'
import {discuss} from './adaptive.mjs'

async function run({roles=['grok','codex'],text='检查条件',projectConsult,answers}){
 const d={text,roles,projectConsult}
 const prompts={}
 const status=await discuss({d,names:{grok:'Grok',codex:'Codex',dot:'Dot',antigravity:'Antigravity'},
  history:'EVIDENCE_FROM_HISTORY',stopped:()=>false,save(){},post(){},notify(){},session:k=>k,
  invoke(role,prompt,key){
   prompts[key]=prompt
   return {answer:answers[key]??({open:'意见',task:'结论',draft:'提案',vote:'【同意 P'+d.adaptive.version+'】'})[d.adaptive.phase]}
  }})
 return {a:d.adaptive,status,prompts}
}

for(const [x,y,expected] of [['x > 0','x < 0',2],['src/API','src/api',2],['重复','重复',1],['检查值 a','检查值 ａ',2]]){
 test('two-way delegation retains code semantics '+x+' / '+y,async()=>{
  const {a,status}=await run({answers:{'1:grok':'【委派 @Codex：'+x+'】','1:codex':'【委派 @Grok：'+y+'】'}})
  assert.equal(status,'consensus')
  assert.equal(a.tasks.length,expected)
  assert.ok(a.tasks.every(t=>t.status==='answered'))
  assert.equal(a.skipped.length,2-expected)
 })
}

test('a revised comparison operator warrants another vote, unchanged text does not',async()=>{
 for(const op of ['>=','>']){
  const {a,status}=await run({answers:{'2:codex':'age > 18','3:grok':'【修订 P1】包括 18','4:codex':'age '+op+' 18'}})
  if(op==='>')assert.equal(a.reason,'no_progress')
  else{
   assert.equal(status,'consensus')
   assert.equal(a.version,2)
  }
 }
})

for(const role of ['codex','antigravity','dot']){
 test('project delegation to '+role+' includes both ends of long delivered replies with scoped history',async()=>{
  const {prompts,status}=await run({roles:['grok'],text:'邀请 '+role+' 讨论',projectConsult:{},answers:{
   '1:grok':'FIRST_MARKER'+'😀'.repeat(1500)+'LAST_MARKER【委派 @'+role+'：核对边界】'
  }})
  const prompt=prompts['2:'+role]
  assert.equal(status,'consensus')
  assert.match(prompt,/FIRST_MARKER.*LAST_MARKER/s)
  assert.match(prompt,/…/)
  assert.ok(prompt.isWellFormed())
  assert.ok(prompt.length<=5980)
  for(const [key,value] of Object.entries(prompts)){
   if(key.endsWith(':'+role)&&role==='dot')assert.doesNotMatch(value,/EVIDENCE_FROM_HISTORY/)
  }
  if(role!=='dot')assert.match(prompt,/EVIDENCE_FROM_HISTORY/)
 })
}

test('single-recipient PR evidence is not forwarded to invited peers',async()=>{
 const {prompts}=await run({roles:['grok'],text:'邀请 Codex 复核',projectConsult:{lookup:{number:604}},
  answers:{'1:grok':'【委派 @Codex：核对结论】'}})
 for(const [key,value] of Object.entries(prompts))if(key.endsWith(':codex'))assert.doesNotMatch(value,/EVIDENCE_FROM_HISTORY/)
})
