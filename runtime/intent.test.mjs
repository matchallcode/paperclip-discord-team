import test from 'node:test'
import assert from 'node:assert/strict'
import {parse} from './intent.mjs'
import {parseRepo} from './repo.mjs'
import {repoPlan} from './repoplan.mjs'
import {plan} from './planner.mjs'
import {discuss} from './adaptive.mjs'

const bots={codex:{botUserId:'1'},antigravity:{botUserId:'2'},muse:{botUserId:'3'}}
const names={codex:'Codex',antigravity:'Antigravity',muse:'Muse'}
const parsed=content=>parse({content,mentions:[{id:'1'},{id:'2'},{id:'3'}]},bots)
const spec='开发：example/demo，src/x.ts、tests/x.test.ts。'
const options=(d,team)=>{
  const prompts=[]
  return {d,names,prompts,session:key=>key,save(){},notify(){},stopped:()=>false,post(){},
    async invoke(r,text){
      prompts.push([r,text])
      const answer={open:team?JSON.stringify(team):'独立意见。【委派 @Codex：验证】',draft:'add(x,y) 相加',vote:'【同意 P1】',task:'已检查'}
      return {answer:answer[d.adaptive.phase]}
    }}
}
const repo={repo:'example/demo',source:'src/x.ts',test:'tests/x.test.ts'}
test('separators and a canonical GitHub URL preserve identical project scope',()=>{
  for(const text of [spec,'开发:example/demo src/x.ts tests/x.test.ts','开发 example/demo src/x.ts tests/x.test.ts','开发：https://github.com/example/demo/ src/x.ts tests/x.test.ts'])
    assert.deepEqual(parseRepo(text),repo)
  for(const text of [spec+' other/foo', '开发：example/demo src/x.ts', '开发 https://github.com/example/demo/pull/1 src/x.ts tests/x.test.ts'])
    assert.deepEqual(parseRepo(text),{invalid:true})
  assert.equal(parseRepo('实现 Python 加法'),null)
})
test('owner order wins and unverified mentions never bind an assignment',()=>{
  assert.deepEqual(parsed('<@!2> 负责实现，<@1> 负责测试').roles,['antigravity','codex'])
  assert.deepEqual(parse({content:'<@1> 负责实现',mentions:[]},bots).roles,[])
  assert.deepEqual(parsed('<@2> 开发一个小程序').roles,['antigravity'])
})
for(const planner of [plan,repoPlan])for(const [dev,qa] of [['codex','antigravity'],['antigravity','codex']]){
  test(planner.name+' honors '+dev+' and refuses reversed assignments',async()=>{
    const d=parsed('<@'+bots[dev].botUserId+'> 负责实现，<@'+bots[qa].botUserId+'> 负责测试。'+spec)
    if(planner===repoPlan)d.repo={...repo,base:'main',baseSha:'a'.repeat(40)}
    const assignments={[dev]:'实现',[qa]:'测试'}
    const reversed=options(structuredClone(d),{developer:qa,tester:dev,assignments})
    assert.equal(await planner(reversed),'paused')
    assert.equal(reversed.d.plan,undefined)
    assert.ok(reversed.prompts.every(([r])=>r===dev))
    const opts=options(d,{developer:dev,tester:qa,assignments})
    assert.equal(await planner(opts),'consensus')
    assert.equal(d.plan.lead,dev)
    assert.equal(d.plan.developer,dev)
    assert.equal(d.plan.tester,qa)
    assert.match(opts.prompts[0][1],new RegExp('developer='+dev))
  })
}
test('conflicting roles stop before recruiting',async()=>{
  const opts=options(parsed('<@2> 负责实现，<@1> 负责实现。'))
  assert.equal(await plan(opts),'paused')
  assert.equal(opts.prompts.length,0)
})
test('no delegation still permits discussion and voting even if an agent tries to delegate',async()=>{
  for(const flag of ['无需委派','不要互相派单','禁止委派','No delegation']){
    const opts=options(parsed('<@2> <@1> 简短答复并形成共识。'+flag))
    assert.equal(await discuss(opts),'consensus')
    assert.deepEqual(opts.d.adaptive.tasks,[])
    assert.doesNotMatch(opts.prompts[0][1],/请向一名同伴/)
  }
})
test('no delegation blocks automatic recruitment in development',async()=>{
  const opts=options(parsed('<@1> 开发小工具，无需委派'))
  assert.equal(await plan(opts),'paused')
  assert.equal(opts.prompts.length,0)
  assert.deepEqual(opts.d.adaptive.tasks,[])
})

test('explicit two-person assignment survives dispatch, owner approval and execution',async t=>{
  const {harness}=await import('./offline-fixture.mjs')
  const h=harness()
  t.after(()=>h.db.close())
  const {guildId,parentChannelId}=h.runtime.config.discord
  const dev=h.bots.antigravity.botUserId,qa=h.bots.codex.botUserId
  Object.assign(h.team,{developer:'antigravity',tester:'codex',assignments:{antigravity:'实现',codex:'测试'}})
  const message={id:h.id(),guildId,channelId:parentChannelId,author:{id:h.owner,bot:false},
    timestamp:new Date().toISOString(),mentions:[{id:qa},{id:dev}],content:'<@'+dev+'> 负责实现，<@'+qa+'> 负责测试。开发一个 Python 加法函数'}
  await h.runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot:'paperclip',message})
  await h.tick()
  const data=JSON.parse(h.row(message.id).payload)
  assert.deepEqual(data.fixedRoles,{developer:'antigravity',tester:'codex'})
  assert.equal(h.calls[0],'antigravity')
  assert.equal(h.executions.length,0)
  const [card]=h.cards(message.id)
  await h.click({t:message.id,card,buttons:card.components[0].components})
  await h.tick()
  assert.equal(h.executions.length,1)
  assert.equal(h.executions[0].input.developer,'antigravity')
  assert.equal(h.executions[0].input.tester,'codex')
})
