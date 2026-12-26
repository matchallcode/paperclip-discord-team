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
