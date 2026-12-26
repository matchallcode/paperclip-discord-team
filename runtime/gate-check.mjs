import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
const {id,bots,owner,other,db,acks,edits,executions,runtime,calls,sent,team,fallback,flags,
  tick,row,send,cards,task,propose,click}=harness()
const first=await propose()
assert.ok(calls.includes('antigravity'))
assert.ok(sent.some(m=>m.role==='codex'&&m.allowed_mentions?.users.includes(bots.antigravity.botUserId)))
await click(first,0,{customId:'pdt:approval:legacy'})
assert.equal(fallback.length,1)
for(const override of [{userId:id()},{userId:other},{userId:bots.codex.botUserId},{receivedByBot:'codex'},{guildId:id()},{channelId:id()},{messageId:id()},{customId:first.buttons[0].custom_id+'x'}]){
  await click(first,0,override)
  await tick()
  assert.equal(executions.length,0,JSON.stringify(override))
}
await send('确认开发',first.t,false)
assert.equal(executions.length,0)
const duplicate=id()
await Promise.all([click(first,0,{interactionId:duplicate}),click(first,0,{interactionId:duplicate}),click(first)])
await tick()
assert.equal(executions.length,1)
const result=JSON.parse(row(first.t).payload).development
assert.equal(result.status,'passed')
assert.equal(result.approvedBy,owner)
assert.equal(result.result.tests,5)
assert.equal(executions[0].input.session,first.t)
assert.equal(executions[0].input.developer,team.developer)
assert.equal(executions[0].input.tester,team.tester)
assert.ok(executions[0].input.proposal.includes('add(a,b)'))
await click(first)
await tick()
assert.equal(executions.length,1)
assert.ok(acks.some(a=>a.ix===duplicate&&a.role==='paperclip'&&a.payload.ephemeral))
assert.ok(edits.some(x=>x.m===first.card.id&&x.payload.components?.length===0))
console.log('PASS one mention, recruitment, unanimous votes, owner/card/thread/guild/sender binding, concurrent and replayed clicks, upstream fallback')

const expired=await propose()
db.prepare("UPDATE team_discussion SET payload=json_set(payload,'$.development.expires',?) WHERE message=?").run(Date.now()-1,expired.t)
await click(expired)
await tick()
assert.equal(row(expired.t).state,'expired')
assert.ok(edits.some(e=>e.m===expired.card.id && e.payload.components?.length===0))
assert.equal(executions.length,1)

const stale=await propose()
runtime.resumeTeam()
await tick()
assert.equal(row(stale.t).state,'pending')
const frozen=row(stale.t).payload
for(const mutate of [
  d=>d.parent=id(),
  d=>d.guild=id(),
  d=>d.text+='变更需求',
  d=>d.plan.developer='antigravity',
  d=>d.plan.proposal+='附加任务',
  d=>d.adaptive.ballots.pop(),
  d=>d.adaptive.ballots[0].vote='revise'
]){
  const altered=JSON.parse(frozen)
  mutate(altered)
  db.prepare('UPDATE team_discussion SET payload=? WHERE message=?').run(JSON.stringify(altered),stale.t)
  await click(stale)
  await tick()
  assert.equal(row(stale.t).state,'pending')
  assert.equal(executions.length,1)
}
db.prepare('UPDATE team_discussion SET payload=? WHERE message=?').run(frozen,stale.t)
const question=await send('只讨论一个替代方案',stale.t)
assert.equal(row(question).state,'done')
assert.equal(row(stale.t).state,'pending')
assert.equal(row(stale.t).payload,frozen)

await click(stale)
await tick()
assert.equal(executions.length,2)
console.log('PASS pending recovery, expiry, frozen scope, plan and votes, follow-up preserves approval')
const cancelled=await propose()
await click(cancelled,1)
await click(cancelled)
await tick()
assert.equal(executions.length,2)
const stopped=await propose()
await send('停止',stopped.t,false)
await click(stopped)
await tick()
assert.equal(executions.length,2)
const active=await propose()
flags.latch=Promise.withResolvers()
await click(active)
await tick()
assert.equal(executions.length,3)
assert.equal(executions.at(-1).stopped(),false)
await send('停止',active.t,false)
assert.equal(executions.at(-1).stopped(),true)
flags.latch.resolve()
await tick()
await click(active)
await tick()
assert.equal(executions.length,3)
console.log('PASS cancel button, text stop pending and in flight, stale confirmation after cancellation')

flags.veto=true
const unresolved=await send(task)
assert.notEqual(JSON.parse(row(unresolved).payload).adaptive.status,'consensus')
assert.equal(cards(unresolved).length,0)
const chat=await send('只讨论如何开发一个加法函数')
assert.equal(cards(chat).length,0)
assert.equal(executions.length,3)
console.log('PASS no approval or execution for unresolved ballots or discussion-only requests')
db.close()
