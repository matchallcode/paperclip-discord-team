import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {setupUI} from './modelui.mjs'
function fixture(){
  const db=new DatabaseSync(':memory:'),guildId='g',parent='p',owners=['u','v'],records=[],prefs={},acks=[]
  let seq=0,card
  const catalog={codex:{astra:['low','medium','high','xhigh','max','ultra','persistent']},antigravity:{neon:['low','high'],orchestrator:['auto']}}
  function validate(payload){
    assert.ok(payload.content.length<2000&&payload.components.length<=5)
    for(const row of payload.components){
      assert.ok(row.type===1&&row.components.length<=5)
      for(const b of row.components)assert.ok(b.type===2&&b.custom_id.length<=100&&b.label.length<=80)
    }
  }
  const discord={
    async postMessage(bot,t,p){assert.equal(bot,'paperclip');assert.equal(t,parent);validate(p);return card={...p,id:String(++seq)}},
    async editMessage(bot,t,id,p){assert.equal(id,card.id);validate(p);card={id,...p}},
    async respondToInteraction(bot,id,token,p){assert.ok(p.ephemeral);acks.push(p.content)}
  }
  const runtime={db,discord,guildId,parent,owners,catalog,getDefaults:u=>prefs[u]||{},setDefaults:(u,item,id)=>{
    records.push(id);prefs[u]=item;return true
  }}
  const ui=setupUI(runtime)
  const event=(label,extra={})=>{
    const b=card.components.flatMap(r=>r.components).find(b=>b.label===label)
    assert.ok(b,'missing button '+label)
    return {kind:'component',customId:b.custom_id,userId:'u',channelId:parent,guildId,receivedByBot:'paperclip',
            interactionId:String(++seq),interactionToken:'fake',messageId:card.id,...extra}
  }
  return {db,records,prefs,acks,runtime,ui,event,click:label=>ui.handle(event(label))}
}
test('choice persists each member separately; reset and back paths',async()=>{
  const {ui,prefs,click,records}=fixture()
  await ui.show('u')
  for(const b of ['设置 Codex','astra','返回模型列表','返回','设置 Codex','astra'])await click(b)
  assert.equal(records.length,0)
  for(const b of ['持续 · persistent','设置 反重力','orchestrator','自动 · auto'])await click(b)
  assert.deepEqual(prefs.u,{codex:{model:'astra',effort:'persistent'},antigravity:{model:'orchestrator',effort:'auto'}})
  for(const b of ['设置 Codex','恢复 Codex 默认'])await click(b)
  assert.deepEqual(prefs.u,{antigravity:{model:'orchestrator',effort:'auto'}})
  assert.equal(records.length,3)
})
test('owner, bot, parent, guild, card, nonce, duplicate and non-model buttons',async()=>{
  const {ui,click,event,records,acks}=fixture()
  assert.equal(await ui.show('unauthorized'),undefined)
  await ui.show('u');await click('设置 Codex');await click('astra')
  const x=event('高 · high')
  for(const bad of [{userId:'v'},{userId:'z'},{guildId:'other'},{channelId:'other'},{messageId:'other'},{customId:x.customId+'x'}]){
    await ui.handle({...x,...bad});assert.match(acks.at(-1),/权限/)
  }
  assert.equal(await ui.handle({...x,receivedByBot:'codex'}),false)
  assert.equal(await ui.handle({...x,customId:'team:merge:abc'}),false)
  assert.equal(records.length,0)
  await Promise.all([ui.handle(x),ui.handle(x)])
  assert.deepEqual(records,[x.interactionId])
})
test('stale cards, concurrent command changes, expiry, and restart',async()=>{
  const {db,ui,click,event,records,runtime,prefs}=fixture()
  async function prepare(){await ui.show('u');await click('设置 反重力');await click('neon');return event('低 · low')}
  const old=await prepare(),newer=await prepare()
  await ui.handle(old)
  prefs.u={codex:{model:'astra',effort:'low'}}
  await ui.handle(newer)
  const expired=await prepare()
  db.exec('UPDATE team_model_panel SET expires=0')
  await ui.handle(expired)
  assert.equal(records.length,0)
  const fresh=await prepare()
  await setupUI(runtime).handle(fresh)
  assert.deepEqual(records,[fresh.interactionId])
  assert.equal(prefs.u.codex.effort,'low')
})
