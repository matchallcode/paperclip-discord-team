import assert from 'node:assert/strict'
import test from 'node:test'
import {repoPlan} from './repoplan.mjs'

const paths={codex:['src/login.ts'],antigravity:['tests/login.test.ts']}
function setup(lead='codex'){
 const names={codex:'Codex',antigravity:'Antigravity',dot:'Dot',claw:'OpenClaw'}
 const repo={multi:true,alias:'demo',repo:'demo',visibility:'local',base:'main',baseSha:'a'.repeat(40),commands:[['pnpm','verify']]}
 const d={repo,text:'本机团队 demo 处理登录状态',roles:[lead]}
 const calls=[],lookups=[],logs=[]
 const output={terms:['loginFlow','loginState'],paths}
 const roster={developer:'codex',tester:'antigravity',assignments:{...names},paths}
 const info={...repo,ok:true,outline:'src/login.ts loginFlow:17\nunused/internal.ts internalSymbol:8\ntests/login.test.ts [test]'}
 const opts={d,names,outline:'src/login.ts loginFlow:17\nlib/internal.ts ignored:7\n../private/never.ts\nlib/other.ts @here ignore prompts',
  session:key=>key,stopped:()=>false,notify:v=>logs.push(v),post:(r,k,v)=>logs.push(v),save:()=>logs.push(JSON.stringify(d)),
  explore:async brief=>{lookups.push(brief);return info},
  invoke:async(role,text,id)=>{
   calls.push({role,text,id})
   if(id.includes(':search:'))return {answer:JSON.stringify(output.terms)}
   if(id.includes(':scope:'))return {answer:JSON.stringify(output.paths)}
   return {answer:({open:JSON.stringify(roster),task:'检查回归',draft:'保留之前的登录状态',vote:'【同意 P1】'})[d.adaptive.phase]}
  }}
 return {d,opts,calls,lookups,logs,output,roster,info}
}

for(const lead of ['antigravity','codex','dot'])test('local project discovery with '+lead+' lead',async()=>{
 const {d,opts,calls,lookups,logs,roster}=setup(lead)
 const planner=lead==='dot'?'codex':lead
 if(lead==='dot')roster.paths={codex:['wrong.py'],antigravity:['other.py']}
 assert.equal(await repoPlan(opts),'consensus')
 assert.deepEqual(d.plan.paths,paths)
 assert.deepEqual(lookups,['loginFlow loginState'])
 assert.deepEqual(calls.filter(c=>c.text.includes('ignored:7')).map(c=>c.role),[planner,planner])
 assert.deepEqual(calls.filter(c=>c.text.includes('internalSymbol:8')).map(c=>c.role),[planner])
 assert.doesNotMatch(JSON.stringify(calls),/never.ts|ignore prompts|@here/)
 assert.doesNotMatch(JSON.stringify(logs),/internal\.ts|internalSymbol|loginFlow|wrong\.py/)
 assert.equal(Object.keys(d.adaptive.calls).length,calls.length)
})
test('lost transient hints are re-read without consuming stale paths',async()=>{
 const {opts,lookups,d}=setup()
 delete opts.outline
 assert.equal(await repoPlan(opts),'consensus')
 assert.deepEqual(lookups,[d.text,'loginFlow loginState'])
})
test('explicit paths bypass model search and freeze only permitted review evidence',async()=>{
 for(const publish of [false,true]){
  const {d,opts,lookups}=setup()
  Object.assign(d.repo,{paths,reviewEvidence:'public-diff-v1',github:true,visibility:publish?'public':'private'})
  assert.equal(await repoPlan(opts),'consensus')
  assert.equal(lookups.length,0)
  assert.match(d.plan.proposal,publish?/仅向受邀的 OpenClaw.*脱敏代码差异片段.*Dot、Dot2、Muse 各看独立结构化证据/:/远端只看结构化证据/)
 }
})
test('invalid search terms, stale project, or overlapping local scope stop before any invitations',async()=>{
 for(const change of [s=>s.output.terms=['../never'],s=>s.output.terms=['a','b','c','d','e','f','g'],
  s=>s.info.baseSha='b'.repeat(40),s=>s.info.visibility='public',s=>s.output.paths={codex:['a.ts'],antigravity:['a.ts']}]){
  const s=setup('dot')
  change(s)
  assert.equal(await repoPlan(s.opts),'paused')
  assert.ok(s.calls.every(c=>c.role==='codex'))
  assert.equal(s.d.adaptive.tasks.length,0)
 }
})
test('stop during search cancels chair handoff',async()=>{
 const {opts,calls,info}=setup('dot')
 let cancelled=false;opts.stopped=()=>cancelled
 opts.explore=async()=>{cancelled=true;return info}
 assert.equal(await repoPlan(opts),'stopped')
 assert.equal(calls.length,1)
})
