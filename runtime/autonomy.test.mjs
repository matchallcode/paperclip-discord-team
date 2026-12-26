import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {locate} from './project-context.mjs'
import {supervise,policyFor,authorized} from './autonomy.mjs'
const scope={initiator:'owner',guild:'guild',parent:'parent'},target={alias:'project',pin:'binding'}
test('project context follows binding and owner, never carries over authority',()=>{
 const db=new DatabaseSync(':memory:')
 db.exec('create table team_discussion(message text,thread text,state text,payload text,at integer)')
 const append=(state,n)=>db.prepare('insert into team_discussion values(?,?,?,?,?)').run(String(n),'thread',state,JSON.stringify({...scope,target,text:'test',development:{approvedBy:'privateid',result:{number:n}},merge:{status:'pending'}}),n)
 append('done',1);append('pending',2)
 const home=locate(db,scope,target)
 assert.equal(home.busy,true)
 assert.equal(home.thread,'thread')
 assert.match(home.context,/PR #2/)
 assert.doesNotMatch(home.context,/privateid/)
 for(const k of Object.keys(scope))assert.equal(locate(db,{...scope,[k]:'other'},target),undefined)
 assert.equal(locate(db,scope,{...target,pin:'different'}),undefined)
 db.close()
})
test('revoking a project policy invalidates approval',()=>{
 const dir=mkdtempSync(tmpdir()+'/policy-'),file=dir+'/profiles'
 try{
 const p={repo:'org/repo',commands:[['test']],native:[],autonomy:'until-merge'}
 writeFileSync(file,JSON.stringify({project:p}),{mode:0o600})
 const d={repo:{...target,...p,multi:true,github:true},autonomy:policyFor(target,file)}
 assert.ok(authorized(d,file))
 writeFileSync(file,'{}')
 assert.ok(!authorized(d,file))
 }finally{rmSync(dir,{recursive:true})}
})
test('recover monitoring without another publish and only hand off on green CI for latest head',async()=>{
 const result={ok:true,head:'a'.repeat(40),number:12,url:'https://github.com/org/repo/pull/12'}
 const d={repo:{repo:'org/repo'},development:{result},ci:{head:result.head,started:Date.now()},plan:{},models:{}}
 let called=0,checked=0,reported=0
 const r=await supervise({d,message:'123',valid:()=>true,save(){},card(){},notify(){reported++},sleep(){},
  async check(repo,n,h){checked++;return {status:checked===1?'pending':checked===2?'failed':'passed',summary:'CI'}},
  async run(f){assert.equal(f.head,result.head);called++;return {...result,head:'b'.repeat(40)}}})
 assert.equal(called,1);assert.equal(checked,3);assert.ok(reported);assert.equal(d.ci.head,r.head);assert.equal(d.merge,undefined)
})

import {contextualPR} from './pr-lookup.mjs'
test('resolve a bare review only in one bound project',()=>{
 for(const text of ['审查 PR #609','review #609','审核一下 PR609'])
  assert.deepEqual(contextualPR(text,'demo'),{alias:'demo',number:609})
 assert.deepEqual(contextualPR('审核最新 PR','demo'),{alias:'demo',number:null})
 for(const text of ['review other PR 1','review PR #0','review PR 1 and merge','review PR 2\nstop'])
  assert.equal(contextualPR(text,'demo'),undefined)
})

import {agentApproval} from './autonomy.mjs'
test('agent merge is opt-in, reviewer-bound, head-bound and revocable',()=>{
 const dir=mkdtempSync(tmpdir()+'/review-'),file=dir+'/profiles'
 try{
  const profile={repo:'org/repo',commands:[['test']],native:[],autonomy:'until-merge',agentMerge:true}
  writeFileSync(file,JSON.stringify({project:profile}),{mode:0o600})
  const head='a'.repeat(40)
  const d={repo:{...target,...profile,multi:true,github:true},autonomy:policyFor(target,file),initiator:'user',
   text:'开发并测试',plan:{reviewers:['claw']},adaptive:{participants:['codex','antigravity','claw']},
   moduleReview:{suite:{ok:true,digest:head},decisions:{claw:'PASS'},candidate:{digest:head}},ci:{head,status:'passed'},
   development:{authorization:'owner-project-policy',approvedBy:'user',expires:Date.now()+50000,status:'passed',
    result:{ok:true,number:1,head,url:'https://github.com/org/repo/pull/1'}}}
  assert.ok(agentApproval(d,file))
  const invited=structuredClone(d)
  invited.plan.reviewers.push('grok')
  invited.adaptive.participants.push('grok')
  assert.equal(agentApproval(invited,file),false)
  invited.moduleReview.decisions.grok='FIX'
  assert.equal(agentApproval(invited,file),false)
  invited.moduleReview.decisions.grok='PASS'
  assert.ok(agentApproval(invited,file))
  for(const text of ['修复并自动合并','开发并测试','请帮我开发，CI 通过后合并','fix and merge after CI','等测试通过后合并','开发并等待 CI 通过后合并'])
   assert.ok(agentApproval({...d,text},file),text)
  for(const text of ['先不要直接合并','只开 PR','等人工确认后再合并','禁止自行合并','暂时不允许合并',
   '只发 PR','仅创建一个ＰＲ','只提个PR','只需要开一个拉取请求','先别自动合并','合并前需要确认',
   '等待我批准','我确认后再合并','我自己合并','合并由我确认','暂停合并','别擅自 merge','不要直接 MERGE',
   '禁止提交','暂时不要 push','只改本地','no merge','do not merge','do not auto-merge',
   'open a PR only','just create a PR','only open a pull request','hold off on merging',
   'wait for my confirmation','merge after manual approval','let me merge','never merge',
   'no push','do not commit','don’t merge','do not publish'])
   assert.equal(agentApproval({...d,text},file),false,text)
  assert.equal(agentApproval({...d,mergeHeld:true},file),false)
  assert.equal(agentApproval({...d,rawText:'只开 PR'},file),false)
  for(const change of [{ci:{head:'b'.repeat(40),status:'passed'}},{ci:{head,status:'pending'}},{initiator:'other'},
    {moduleReview:{...d.moduleReview,suite:{ok:false,digest:head}}},
    {moduleReview:{...d.moduleReview,suite:{ok:true,digest:'c'.repeat(40)}}},
    {text:'先不要合并'},{plan:{reviewers:[]}},{moduleReview:{...d.moduleReview,decisions:{claw:'FIX'}}}]){
   assert.equal(agentApproval({...d,...change},file),false)
  }
  writeFileSync(file,'{}')
  assert.equal(agentApproval(d,file),false)
 }finally{rmSync(dir,{recursive:true})}
})

test('CI watch keeps the same live authorization and stops before reporting after a card update',async()=>{
 const result={ok:true,head:'a'.repeat(40),number:12,url:'https://github.com/org/repo/pull/12'}
 const d={repo:{repo:'org/repo'},development:{result},ci:{head:result.head,started:Date.now()},plan:{},models:{}}
 let live=true
 const valid=()=>live
 const r=await supervise({d,message:'123',valid,save(){return {changes:1}},card(){live=false},notify:assert.fail,
  async check(repo,n,h,ci,options){
   assert.equal(options.valid,valid)
   return {status:'passed',summary:'CI'}
  }})
 assert.equal(r,undefined)
})

test('a stopped project releases its CI wait without another poll',async()=>{
 const result={ok:true,head:'a'.repeat(40),number:12,url:'https://github.com/org/repo/pull/12'}
 const d={repo:{repo:'org/repo'},development:{result},ci:{head:result.head,started:Date.now()},plan:{},models:{}}
 let live=true,polls=0,elapsed=0
 const r=await supervise({d,message:'123',valid:()=>live,stopped:()=>!live,save(){},card(){},notify:assert.fail,
  async check(){polls++;return {status:'pending',summary:'CI'}},
  async sleep(ms){elapsed+=ms;live=false}})
 assert.equal(r,undefined)
 assert.equal(polls,1)
 assert.equal(elapsed,1000)
})
