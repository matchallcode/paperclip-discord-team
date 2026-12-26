import test from 'node:test'
import assert from 'node:assert/strict'
import {checkCI} from './ci-watch.mjs'

function fixture() {
  const repo='example/team',sha='a'.repeat(40),source={full_name:repo}
  const pull={number:10,state:'open',head:{sha,repo:source,ref:'feature'},base:{repo:source}}
  const run={id:45,head_sha:sha,head_repository:source,head_branch:'feature',event:'pull_request',
    run_attempt:1,status:'completed',conclusion:'success'}
  const data={runs:{total_count:1,workflow_runs:[run]},stats:{total_count:0,statuses:[],state:'pending'},
    checks:{total_count:1,check_runs:[{head_sha:sha,status:'completed',conclusion:'skipped'}]},
    pull,run,posts:[],state:{},log:'ECONNRESET',time:100}
  async function api(route,method){
    if(method==='POST'){
      assert.ok(data.saved.retries[45])
      data.posts.push(route)
      if(data.lost) throw Error('lost reply')
      return
    }
    if(route.endsWith('/pulls/10')) return pull
    if(route.includes('/actions/runs?')) return data.runs
    if(route.includes('/check-runs?')) return data.checks
    if(route.includes('/status?')) return data.stats
    if(route.endsWith('/runs/45')) return run
    if(route.includes('/jobs?')) return {total_count:1,jobs:[{run_id:45,head_sha:sha,id:9,conclusion:'failure'}]}
    if(route.endsWith('/jobs/9/logs')) return data.log
    throw Error(route)
  }
  data.poll=()=>checkCI(repo,10,sha,data.state,{api,now:()=>data.time,save(){data.saved=structuredClone(data.state)}})
  return data
}

test('successful head needs actual Actions and complete checks',async()=>{
  const f=fixture()
  assert.equal((await f.poll()).status,'passed')
  f.run.status='queued'
  assert.equal((await f.poll()).status,'pending')
  f.run.status='completed'
  f.checks.total_count=101
  assert.equal((await f.poll()).status,'blocked')
  f.checks.total_count=1
  f.runs={total_count:0,workflow_runs:[]}
  assert.equal((await f.poll()).status,'pending')
  f.time+=91*60_000
  assert.equal((await f.poll()).status,'blocked')
})
test('retry failed jobs only, persistent across restart, handle lost response',async()=>{
  const f=fixture()
  f.run.conclusion='failure'
  f.lost=true
  assert.equal((await f.poll()).status,'pending')
  f.state=f.saved
  assert.equal((await f.poll()).status,'pending')
  f.run.run_attempt=2
  assert.equal((await f.poll()).status,'blocked')
  f.run.conclusion='success'
  assert.equal((await f.poll()).status,'passed')
  assert.deepEqual(f.posts,['repos/example/team/actions/runs/45/rerun-failed-jobs'])
})
test('do not blindly replay post for rolled-back checkpoint or already rerun job',async()=>{
  const f=fixture()
  f.run.conclusion='failure'
  f.log="Cannot find module './rolldown-binding.wasi.cjs'"
  await Promise.all([f.poll(),f.poll()])
  assert.equal(f.posts.length,1)
  f.state={}
  f.run.run_attempt=2
  assert.equal((await f.poll()).status,'blocked')
  assert.equal(f.posts.length,1)
})
test('CI error gives identifiers only, no raw diagnostics or commands',async()=>{
  const f=fixture()
  f.run.conclusion='failure'
  f.log='src/team.ts(45,2): error TS1223: @everyone password=secretvalue ECONNRESET'
  const answer=await f.poll()
  assert.equal(answer.status,'failed')
  assert.match(answer.summary,/TS1223 src\/team.ts\(45,2\)/)
  assert.doesNotMatch(answer.summary,/everyone|secretvalue|ECONNRESET/)
  assert.equal(f.posts.length,0)
})
test('changed head, fork, external failure never rerun',async()=>{
  const f=fixture()
  f.stats={total_count:1,state:'failure',statuses:[{}]}
  assert.equal((await f.poll()).status,'blocked')
  f.run.conclusion='failure'
  f.run.head_repository={full_name:'user/fork'}
  assert.equal((await f.poll()).status,'blocked')
  f.pull.head.sha='b'.repeat(40)
  assert.equal((await f.poll()).status,'blocked')
  assert.equal(f.posts.length,0)
})
