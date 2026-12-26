import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {catalog,parseChoice,preferences} from './modelprefs.mjs'
import {effortLabel} from './modelui.mjs'

test('every model panel tier can be selected by its localized label',()=>{
  for(const [role,models] of Object.entries(catalog)){
    for(const [model,tiers] of Object.entries(models)){
      for(const effort of tiers){
        const name=effortLabel(role,effort,tiers)
        assert.deepEqual(parseChoice(role+'='+model+':'+name,{}),{[role]:{model,effort}})
      }
    }
  }
})
test('NEON accepts both localized xhigh spellings without remapping other models',()=>{
  const expected={antigravity:{model:'gemini-4-neon',effort:'xhigh'}}
  for(const name of ['极高','超高','xhigh']){
    assert.deepEqual(parseChoice('反重力＝gemini-4-neon：'+name,{}),expected)
    assert.deepEqual(parseChoice('agy=gemini-4-neon-xhigh:'+name,{}),expected)
  }
  assert.equal(parseChoice('codex=gpt-6.3-astra:极高',{}).codex.effort,'ultra')
  assert.throws(()=>parseChoice('agy=gemini-4-carbon:极高',{}))
  assert.throws(()=>parseChoice('agy=gemini-4-neon-high:极高',{}))
})
test('saved defaults apply on plain messages, one-shot overrides do not persist',()=>{
  const db=new DatabaseSync(':memory:')
  const runtime={db,discord:{},guildId:'g',parent:'p',owners:['u']}
  const expected=parseChoice('codex=gpt-6.3-astra:中 反重力=gemini-4-neon:极高',{})
  preferences(runtime)
  db.prepare('INSERT INTO team_models VALUES(?,?,?)').run('u',JSON.stringify(expected),'1')
  const prefs=preferences(runtime)
  const select=text=>prefs.select(text,prefs.getDefaults('u')).models
  assert.equal(select('【反重力=gemini-4-neon:低】单次').antigravity.effort,'low')
  assert.deepEqual(select('按默认设置讨论'),expected)
  db.close()
})
