import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {indexLedger,memoryQueue} from './project-maintenance.mjs'

test('maintenance scans only actionable rows and uses project index',t=>{
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 db.exec('create table team_discussion(message text primary key,thread text,state text,at integer,payload text)')
 indexLedger(db)
 indexLedger(db)
 const plan=where=>db.prepare('explain query plan select message from team_discussion where '+where).all().map(x=>x.detail).join()
 for(const state of ['pending','running','attention'])assert.match(plan("state='"+state+"'"),/team_active/)
 assert.match(plan("state='done' and json_extract(payload,'$.merge.notice') is not null and json_extract(payload,'$.merge.notice.sent') is null"),/team_notice/)
 assert.match(plan("coalesce(json_extract(payload,'$.local.alias'),json_extract(payload,'$.target.alias'),json_extract(payload,'$.repo.alias'))='demo' order by at desc"),/team_project/)
})

test('project notes retain just IDs, serialize distinct scopes and coalesce newer pending turns',async()=>{
 const gate=Promise.withResolvers(),seen=[]
 const enqueue=memoryQueue(async row=>{
  seen.push(row)
  if(row.message==='1'){await gate.promise;throw Error('Windows offline')}
 })
 const send=(message,pin)=>enqueue({message,thread:'t',state:'done',data:{target:{alias:'repo',pin},text:'large'}})
 const first=send('1','a')
 send('2','a');send('3','b');send('4','a')
 assert.equal(seen.length,1)
 gate.resolve()
 await first
 assert.deepEqual(seen.map(x=>x.message),['1','4','3'])
 assert.ok(seen.every(x=>!('data' in x)))
})

import {locate} from './project-context.mjs'
test('an older active job is not hidden by twelve newer deliveries or another project',t=>{
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 db.exec('create table team_discussion(message text primary key,thread text,state text,at integer,payload text)')
 indexLedger(db)
 const scope={guild:'g',parent:'p',initiator:'u'},target={alias:'demo',pin:'a'}
 const put=db.prepare('insert into team_discussion values(?,?,?,?,?)')
 for(let i=0;i<=13;i++)put.run(String(i),'thread',i<2?'running':'done',i,JSON.stringify({...scope,target:i===1?{...target,pin:'b'}:target}))
 assert.equal(locate(db,scope,target).running,true)
 db.exec("update team_discussion set state='stopped' where message='0'")
 assert.equal(locate(db,scope,target).busy,false)
})
