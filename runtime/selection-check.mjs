import assert from 'node:assert/strict'
import {harness} from './offline-fixture.mjs'
import {parseChoice} from './modelprefs.mjs'
const expected={codex:{model:'gpt-6.3-astra',effort:'high'},antigravity:{model:'gemini-4-neon',effort:'medium'}}
assert.deepEqual(parseChoice('codex=gpt-6.3-astra:高 反重力=gemini-4-neon-medium',{}),expected)
for(const bad of ['agy=claude-opus-5-5:xhigh','agy=gemini-4-neon-low:high','codex=unknown:high','codex=gpt-6-luna:ultra','agy=../x:low','agy=default agy=default'])assert.throws(()=>parseChoice(bad,{}))
const {selected,operations,start,propose,db,click,tick,row,send}=harness({
  task:'[codex=gpt-6.3-astra:high agy=gemini-4-neon:medium] 请开发 example-org/demo src/pr-readiness.ts tests/pr-readiness.test.ts 一个模块',
  expected
})
const m=await start()
for(const [r,p] of selected)assert.deepEqual(p,expected[r])
assert.ok(selected.length>=5)
assert.ok(m.first.card.content.includes('gemini-4-neon / medium'))
assert.equal(operations[1],'build')
const n=await propose()
db.prepare("update team_discussion set payload=json_set(payload,'$.models.codex.effort','low') where message=?").run(n.t)
await click(n);await tick()
assert.equal(row(n.t).state,'pending')
const bad=await send('[agy=gemini-4-neon:max] 开发测试')
assert.ok(!row(bad))
console.log('PASS selection, approval, build forwarding, invalid input, tamper')
db.close()

// The default pair must be confirmed without an inline override. Run through
// planning, discussion and the build call using only the in-memory preference.
const defaults=parseChoice('codex=gpt-6.3-astra:中 反重力=gemini-4-neon:极高',{})
assert.deepEqual(defaults,{codex:{model:'gpt-6.3-astra',effort:'medium'},antigravity:{model:'gemini-4-neon',effort:'xhigh'}})
const f=harness({task:'开发 example-org/demo src/value.ts tests/value.test.ts 一个模块',expected:defaults})
f.db.prepare('INSERT INTO team_models (owner,payload,last_event) VALUES(?,?,?)').run(f.owner,JSON.stringify(defaults),f.id())
const approved=await f.start()
const receipts=Object.values(JSON.parse(f.row(approved.t).payload).confirmedModels)
for(const [role,choice] of Object.entries(defaults)){
  assert.ok(receipts.some(r=>r.role===role && r.model===choice.model && r.effort===choice.effort))
}
assert.deepEqual(f.operations,['inspect','build'])
f.db.close()
console.log('PASS stored defaults confirmed by both agents and forwarded to build')
