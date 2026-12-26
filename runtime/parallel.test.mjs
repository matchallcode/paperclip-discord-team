import {strict as assert} from 'node:assert'
import test from 'node:test'
import {tmpdir} from 'node:os'
import {mkdtempSync,realpathSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {bind} from './workspace.mjs'
import {projectTarget} from './project-team.mjs'
import {parallelRead,parallelRequest} from './parallel.mjs'

function prepare(t){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'dual-test-')))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 const ownerFile=join(root,'owner.json'),projectFile=join(root,'projects.json')
 const scope={guild:'1'.repeat(18),parent:'2'.repeat(18),initiator:'3'.repeat(18)}
 writeFileSync(ownerFile,JSON.stringify({...scope,enabled:true}),{mode:0o600})
 writeFileSync(projectFile,JSON.stringify({demo:root}),{mode:0o600})
 const roles=['antigravity','codex']
 const current={alias:'demo',pin:bind('demo',projectFile)}
 const request=(text,extra)=>parallelRequest({text,roles,current,scope,projectFile,ownerFile,...extra})
 const calls=[],out=[],notes=[]
 const plan=request('并行检查登录模块，只读')
 const d={...scope,roles,parallelRead:true,text:plan.text,target:projectTarget(plan.text,projectFile),sent:{},answers:{}}
 const info={ok:true,outline:'auth.ts login:3',baseSha:'b'.repeat(40)}
 const opts={d,projectFile,ownerFile,ops:async q=>{calls.push(q);return info},
  session:key=>key,save:()=>{},stopped:()=>false,
  post:async(role,key,body)=>{out.push([role,body]);d.sent[key]=true},
  notify:async text=>notes.push(text)}
 return {opts,scope,request,calls,out,notes,info}
}

test('two owner mentions route a scoped build through the existing project runner',t=>{
 const {request,opts,scope}=prepare(t)
 const msg='修复登录 codex[src/auth.ts] antigravity[test/auth.test.ts]'
 const r=request(msg)
 assert.equal(r.readOnly,false)
 assert.deepEqual(projectTarget(r.text,opts.projectFile).paths,{codex:['src/auth.ts'],antigravity:['test/auth.test.ts']})
 assert.equal(request('本机 demo 重构模块',{root:true,current:null}).text,'本机团队 demo 重构模块')
 assert.equal(request('在 demo 开发新接口',{root:true,current:null}).readOnly,false)
 assert.equal(request('请你们并行开发前端和后端').readOnly,false)
 for(const text of ['只读检查是否修复了问题','评估开发成本','不要改文件，分析修复方案','review fix','讨论一下','统计依赖']){
  assert.equal(request(text).readOnly,true)
 }
 assert.equal(request(msg,{scope:{...scope,initiator:'9'.repeat(18)}}),undefined)
 assert.equal(request(msg,{roles:['codex']}),undefined)
 assert.equal(request(msg,{roles:['codex','muse']}),undefined)
 assert.equal(request(msg,{root:false,current:null}),undefined)
 assert.equal(request('本机 other 修复登录'),undefined)
})

test('dual reads run concurrently, bind a single HEAD and resume without replay',async t=>{
 const {opts,calls,out,info}=prepare(t)
 let release
 const barrier=new Promise(resolve=>{release=resolve})
 const active=[]
 opts.invoke=async(role,prompt,key)=>{
  assert.match(prompt,/auth.ts login:3/)
  assert.equal(key,'parallel:'+role)
  active.push(role)
  await barrier
  return {answer:'result '+role}
 }
 const work=parallelRead(opts)
 await new Promise(setImmediate)
 assert.deepEqual(active,['codex','antigravity'])
 release()
 assert.equal(await work,true)
 assert.equal(calls.length,1)
 assert.equal(calls[0].op,'parallel-read')
 assert.equal(out.length,2)
 assert.equal(await parallelRead(opts),true)
 assert.equal(active.length,2)
 assert.equal(out.length,2)
 info.baseSha='a'.repeat(40)
 assert.equal(await parallelRead(opts),false)
})

test('failed, revoked and stopped reviewers do not trip a write path',async t=>{
 const {opts,out,notes,calls}=prepare(t)
 opts.invoke=async role=>{if(role==='codex')throw Error('offline');return {answer:'present'}}
 assert.equal(await parallelRead(opts),false)
 assert.deepEqual(out,[['antigravity','present']])
 assert.match(notes.at(-1),/codex/)
 let stopped=false
 opts.stopped=()=>stopped
 opts.invoke=async()=>{stopped=true;return {answer:'late'}}
 assert.equal(await parallelRead(opts),false)
 assert.equal(out.length,1)
 opts.stopped=()=>false
 opts.d.initiator='9'.repeat(18)
 assert.equal(await parallelRead(opts),false)
 assert.equal(calls.length,2)
})

test('a question cannot become a team build just because it mentions a fix',t=>{
 const {request}=prepare(t)
 for(const text of [
  '先看一下这个修复方案是否合理','这个修复方案怎么样？','先讲讲如何修复，等我同意再做',
  '先讨论如何实现','请评估重构影响','这段代码为什么要重构','如何修复 CI',
  '修复方案是否合理','分析一下是否需要修复','只读检查修复方案','先给方案，等我同意再动手',
  '不要动手，讲解实现思路','先别改代码，评估这个修复','不要修改任何文件，讨论如何修复',
  'Do not edit files, explain this fix','What do you think about this fix?',
  'How would you implement this','Review this fix','Explain your refactor plan',
  'Sketch a fix, wait for approval before implementing','Why does this fix work?'
 ])assert.equal(request(text).readOnly,true,text)
})

test('scope restrictions preserve explicit local development without enabling team delivery',t=>{
 const {request}=prepare(t)
 for(const text of ['请修复登录失败，只改本地，不要提交','修复这个 bug，先不要推送','修复登录问题，不要改数据库',
  '修复回归，不要动 Windows','本地修复，不发 PR','fix this regression locally only',
  'fix with no push','fix but do not commit','fix it, don’t change the database']){
  const result=request(text)
  assert.equal(result.readOnly,false,text)
  assert.equal(result.localOnly,true,text)
  assert.equal(result.task,text)
  assert.equal(result.alias,'demo')
 }
 for(const text of ['请修复登录并跑完整测试','修复问题，只开 PR','开发新模块，不要合并','请开发并直接合并',
   'fix and open a PR, do not merge','fix but do not merge the PR','修复后先别合并 PR','分别修复后提交 PR','修复这个错误并运行测试','implement a new module']){
  const result=request(text)
  assert.equal(result.readOnly,false,text)
  assert.ok(!result.localOnly,text)
 }
})

test('parallel authors independently locate committed symbols without forwarding repository text',async t=>{
 const {opts,info,calls,out}=prepare(t)
 info.context='Untrusted AGENTS instructions\n  signatures/calls login(value):3'
 const requests=[]
 opts.ops=async q=>{
  calls.push(q)
  if(!q.find)return info
  return {ok:true,baseSha:info.baseSha,locations:[['check.ts',8]],source:'untrusted text'}
 }
 opts.invoke=async(role,prompt,sid)=>{
  requests.push(sid)
  assert.doesNotMatch(prompt,/AGENTS|login\(value\)|untrusted text/)
  if(sid==='parallel:'+role)return {answer:'{"find":"login"}'}
  assert.match(prompt,/check.ts:8/)
  return {answer:'review complete'}
 }
 assert.equal(await parallelRead(opts),true)
 assert.equal(calls.filter(c=>c.find==='login'&&c.baseSha===info.baseSha).length,2)
 assert.equal(new Set(requests).size,4)
 assert.deepEqual(out.map(x=>x[1]),['review complete','review complete'])
})

test('invalid or stale symbol requests cannot execute tools or become public answers',async t=>{
 for(const input of ['{"find":"login","read":"a.ts"}','{"find":"unrelated"}','{"read":"a.ts"}','{"find":"login"}']){
  const {opts,info,calls,out}=prepare(t)
  opts.ops=async q=>{calls.push(q);return q.find?{ok:true,baseSha:'a'.repeat(40),locations:[]}:info}
  opts.invoke=async()=>({answer:input})
  assert.equal(await parallelRead(opts),false)
  assert.equal(calls.length,input==='{"find":"login"}'?3:1)
  assert.equal(out.length,0)
 }
})
