import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {dashboard} from './dashboard.mjs'

const parent='123456789012345671',owner='123456789012345672',thread='123456789012345673'
const other='123456789012345674',message='123456789012345675',guild='123456789012345676'
const sid='11111111-aaaa-bbbb-cccc-111111111111',digest='d'.repeat(64)
function fixture(t){
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 db.exec('CREATE TABLE team_discussion(message TEXT PRIMARY KEY,thread TEXT,payload TEXT,state TEXT,at INTEGER)')
 let seq=0
 function put(data={},state='running',target=thread,key=message){
  const d={initiator:owner,parent,guild,text:'DO_NOT_DISPLAY',repo:{alias:'team'},...data}
  db.prepare('INSERT OR REPLACE INTO team_discussion VALUES(?,?,?,?,?)').run(key,target,JSON.stringify(d),state,++seq)
 }
 return {db,put,show:(text,options={})=>dashboard({db,text,owner,parent,thread,...options})}
}

test('only the requesting owner in the configured parent can inspect a task',t=>{
 const {show,put,db}=fixture(t)
 put({})
 put({initiator:other,repo:{alias:'foreign'}},'running',other,other)
 put({parent:other,repo:{alias:'wrongparent'}},'running',parent,parent)
 const list=show('任务列表',{thread:parent})
 assert.match(list,/team · 讨论中/)
 assert.ok(list.includes('https://discord.com/channels/'+guild+'/'+thread))
 assert.doesNotMatch(list,/DO_NOT_DISPLAY|wrongparent|foreign/)
 assert.match(show('状态',{owner:other}),/暂无你的任务/)
 assert.match(show('进度',{thread:other}),/暂无你的任务/)
 assert.equal(show('状态',{owner:undefined}),null)
 assert.equal(show('帮我查看状态'),null)
 assert.equal(db.prepare('select count(*) n from team_discussion').get().n,3)
})

test('vote, repair and approval status are derived from verified event fields',t=>{
 const {put,show}=fixture(t)
 const adaptive={phase:'vote',version:2,participants:['codex','antigravity','muse'],
  ballots:[{role:'codex',version:1,vote:'yes'},{role:'muse',version:2,vote:'yes'},{role:'muse',version:2,vote:'yes'}]}
 put({adaptive})
 assert.match(show('!status'),/P2 同意 1\/3/)
 put({adaptive:{...adaptive,status:'paused'}},'done')
 assert.match(show('状态'),/暂停待处理/)
 put({development:{status:'executing'},moduleReview:{repairs:1,pendingRepair:true}})
 assert.match(show('任务面板'),/返修/)
 put({adaptive,plan:{reviewers:['muse']},moduleReview:{criteria:{muse:'hidden'},decisions:{muse:'FIX'}}},'attention')
 assert.match(show('状态'),/需修订 · Muse/)
 put({adaptive:{...adaptive,participants:['codex','antigravity','grok']},plan:{reviewers:['grok']},
   moduleReview:{criteria:{grok:'hidden'},decisions:{grok:'FIX'}}},'attention')
 assert.match(show('状态'),/需修订 · Grok/)
 assert.doesNotMatch(show('状态'),/hidden/)
 put({merge:{status:'pending'}},'pending')
 assert.match(show('状态'),/等待合并确认/)
 put({merge:{status:'merged',result:{mergeSha:'f'.repeat(40)}}},'done')
 assert.match(show('状态'),/已合并[\s\S]+f{12}/)
})

test('test metrics exclude logs, invalid values, and obsolete candidates',t=>{
 const {put,show}=fixture(t)
 const suite={ok:true,suites:3,digest,counts:[{vitest:[17]},{node:[5,2],node_fail:[0],node_skipped:[1]},{unittest:[3],stderr:'sensitive'}]}
 put({moduleReview:{candidate:{digest},suite}})
 assert.match(show('!tests'),/Vitest 通过 17[\s\S]+Node 通过 5\+2 · 失败 0 · 跳过 1[\s\S]+unittest 运行 3/)
 assert.doesNotMatch(show('测试结果'),/sensitive|DO_NOT_DISPLAY/)
 suite.digest='b'.repeat(64)
 put({moduleReview:{candidate:{digest},suite}})
 assert.match(show('测试结果'),/暂无已核验/)
})

test('only scoped paths are shown with no absolute, out-of-scope or mention values',t=>{
 const {put,show}=fixture(t)
 const files=['src/lib.ts','../other.py','/Users/unknown/key','@everyone','private/note.md','ignored.ts']
 put({plan:{paths:{codex:files}},moduleReview:{candidate:{hashes:Object.fromEntries(files.slice(0,-1).map(f=>[f,digest]))}}})
 assert.match(show('!diff'),/src\/lib.ts/)
 assert.doesNotMatch(show('差异摘要'),/other|Users|@|private|ignored/)
 put({plan:{paths:{codex:Array.from({length:500},(_,i)=>'src/module'+i+'.ts')}}})
 assert.ok(show('!diff').length<=1900)
 assert.match(show('!diff'),/已截断/)
})

test('handoff uses the correct Mac directory without disclosing the session ID',t=>{
 const {show,put}=fixture(t)
 put({moduleReview:{candidate:{sessions:{codex:sid,antigravity:sid}}}})
 const body=show('会话接手')
 assert.ok(body.includes(message))
 assert.match(body,/codex-desktop.command/)
 assert.match(body,/antigravity-hub.command/)
 assert.match(body,/antigravity-resume.command/)
 assert.ok(!body.includes(sid))
 assert.doesNotMatch(show('会话接手',{thread:parent}),/\.command/)
 put({local:{role:'codex'},development:{result:{session:sid,handoff:true}}})
 assert.ok(show('!handoff').includes(thread))
 put({local:{role:'codex'},development:{result:{session:sid,handoff:false}}})
 assert.doesNotMatch(show('!handoff'),/\.command/)
})

test('plain channel and thread queries stay read-only even with a direct bot mention',async t=>{
 const {harness}=await import('./offline-fixture.mjs')
 const h=harness()
 t.after(()=>h.db.close())
 const {t:channel}=await h.propose()
 const n=h.calls.length
 for(const [request,where,mention] of [['任务列表',undefined,false],['任务面板',channel,false],['进度',channel,true]]){
  const before=h.sent.length
  const mid=await h.send(request,where,mention)
  assert.equal(h.sent.length,before+1,request)
  assert.equal(h.sent.at(-1).role,'paperclip')
  assert.match(h.sent.at(-1).content,/任务面板/)
  assert.equal(h.row(mid),undefined)
  assert.equal(h.calls.length,n)
 }
})

test('recent list ranks only the latest turn of each thread and keeps the newest eight',t=>{
 const {show,put}=fixture(t)
 for(let n=0;n<=8;n++){
  const id=String(BigInt(thread)+100n+BigInt(n))
  put({repo:{alias:'group'+n}},'done',id,id)
 }
 put({repo:{alias:'newest'}},'done',String(BigInt(thread)+100n),message)
 const list=show('任务列表',{thread:parent})
 assert.doesNotMatch(list,/group0|group1/)
 assert.match(list,/newest[\s\S]+group8[\s\S]+group2/)
 assert.equal(list.match(/https:\/\/discord.com/g).length,8)
})

test('completed steps are scoped to current candidate and current head',t=>{
 const {put,show}=fixture(t)
 const data={adaptive:{status:'consensus'},development:{status:'passed',result:{head:digest}},
  ci:{status:'passed',head:digest},moduleReview:{candidate:{digest},suite:{ok:true,digest}}}
 put(data,'done')
 assert.match(show('任务面板'),/已完成 · 共识、候选、完整测试、CI/)
 data.ci.head=data.moduleReview.suite.digest='b'.repeat(64)
 put(data,'done')
 assert.doesNotMatch(show('任务面板'),/已完成 · .*完整测试|已完成 · .*CI/)
})
