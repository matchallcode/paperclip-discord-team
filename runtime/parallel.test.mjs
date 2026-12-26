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
