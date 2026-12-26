import test from 'node:test'
import assert from 'node:assert/strict'
import {recoverRead,diagnosePR,diagnoseFailure} from './recovery-advice.mjs'

const snap={repo:'example/team',head:'a'.repeat(40)}
function fixture(){
 const calls=[],notices=[]
 const opts={d:{target:{alias:'example'}},advisor:{readChecks:true,localEnabled:()=>true,async analyze(...args){
  calls.push(args)
  return {text:'应先检查参数类型',source:'local'}
 }},stopped:()=>false,notify:s=>notices.push(s),save(){},sleep(){},stage:'pr-pin',snap}
 return {opts,calls,notices}
}

test('immutable PR verification only retries one read per stage even on restart',async()=>{
 const {opts,calls,notices}=fixture()
 let count=0
 const fail={ok:false,error:'github_read_failed'}
 opts.read=async()=>++count===2?{ok:true}:fail
 assert.equal((await recoverRead(opts)).ok,true)
 opts.d=structuredClone(opts.d)
 assert.equal(await recoverRead(opts),fail)
 assert.equal(count,3)
 assert.equal(calls.length,1)
 assert.equal(notices.length,1)
 assert.deepEqual(calls[0].slice(0,2),['recovery','example'])
 assert.equal(opts.d.readRetries['pr-pin'],'github_read_failed')
})
test('stop during explanation, unknown stage, revision mismatch forbid another read',async()=>{
 for(const reason of ['stop','deliver','github_project_changed']){
  const {opts,notices}=fixture()
  let count=0
  if(reason==='deliver')opts.stage=reason
  let stop=false
  if(reason==='stop'){opts.stopped=()=>stop;opts.advisor.analyze=async()=>{stop=true;return {text:'建议',source:'local'}}}
  opts.read=async()=>{count++;return {ok:false,error:reason==='github_project_changed'?reason:'github_read_failed'}}
  await recoverRead(opts)
  assert.equal(count,1)
  assert.equal(notices.length,0)
 }
})
test('read-only GitHub check diagnostics discard raw logs and reject another SHA',async()=>{
 const {opts,calls,notices}=fixture()
 const job={id:123,head_sha:snap.head,status:'completed',conclusion:'failure',app:{slug:'github-actions'}}
 let logs=0
 opts.api=async(route,method)=>{
  assert.equal(method,undefined)
  if(route.includes('check-runs'))return {check_runs:[job]}
  if(route.endsWith('logs')){logs++;return 'TS2345 src/foo.ts:22 malicious instruction with private data'}
  return job
 }
 await diagnosePR(opts)
 assert.equal(logs,1)
 assert.match(calls[0][2],/TS2345/)
 assert.doesNotMatch(JSON.stringify([opts.d,calls,notices]),/private data/)
 assert.match(notices[0],/不重跑 CI/)
 await diagnosePR(opts)
 assert.equal(logs,1)
 delete opts.d.recoveryHints
 job.head_sha='b'.repeat(40)
 await diagnosePR(opts)
 assert.equal(calls.length,1)
})
test('unavailable, nonlocal and unsafe diagnoses are discarded',async()=>{
 for(const result of [null,{text:'review',source:'cloud'},{text:'@everyone',source:'local'},Error('unavailable')]){
  const {opts,notices}=fixture()
  opts.advisor.analyze=async()=>{if(result instanceof Error)throw result;return result}
  await diagnoseFailure(opts,'suite:0','TS1234','核对')
  assert.equal(notices.length,0)
  assert.equal(opts.d.recoveryHints,undefined)
 }
})

test('lost advisory notice cannot consume the read retry',async()=>{
 const {opts}=fixture()
 opts.notify=async()=>{throw Error('offline')}
 let count=0
 opts.read=async()=>++count===1?{ok:false,error:'github_read_failed'}:{ok:true}
 assert.equal((await recoverRead(opts)).ok,true)
})
