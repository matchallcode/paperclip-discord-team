import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {peerContext} from './project-context.mjs'
import {chunkDiscordMessage} from './build/redaction.js'

function fixture(t){
 const db=new DatabaseSync(':memory:')
 db.exec(`create table team_discussion(message text primary key,thread text,payload text,state text,at integer);
 create index team_thread on team_discussion(thread,at);
 create table team_steer(message text primary key,thread text,origin text,state text,payload text)`)
 t.after(()=>db.close())
 let seq=123456789012345678n
 const next=()=>String(++seq)
 const names={codex:'Codex',antigravity:'Antigravity',dot:'OpenAI Dot'}
 const bots=Object.fromEntries(Object.keys(names).map(role=>[role,{botUserId:next(),enabled:true}]))
 const thread=next(),scope={guild:next(),parent:next(),initiator:next()}
 const target={alias:'demo',pin:'a'.repeat(64),multi:true}
 const local={...target,ownerTools:true,role:'codex'}
 const id=s=>createHash('sha256').update(s).digest('hex')
 let at=0
 const pages=[]
 const read=(extra={})=>peerContext({db,config:{bots},thread,id,names,
   discord:{request:async()=>pages},d:{...scope,local},...extra})
 const save=db.prepare('insert or replace into team_discussion values(?,?,?,?,?)')
 const insert=(message,d,state='done')=>save.run(message,thread,JSON.stringify(d),state,++at)
 const parallel={...scope,target,roles:['codex','antigravity'],parallelRead:true,text:'并行核验',sent:{},receipts:{},answers:{}}
 const reply=(message,d,key,role,body)=>{
  d.sent[key]=true
  d.answers[key]='private-internal-note'
  for(const part of chunkDiscordMessage({headerPrefix:'**'+names[role]+'**',body,issueId:id(message+':'+key),commentId:key,threadId:thread,revision:1,maxLength:1999})){
   const receipt=next()
   d.receipts[key+':'+part.chunkIndex]=receipt
   pages.push({channel_id:thread,guild_id:scope.guild,type:0,author:{bot:true,id:bots[role].botUserId},edited_timestamp:null,id:receipt,content:part.content})
  }
 }
 return {next,scope,local,target,read,insert,parallel,reply,pages,db,thread,bots}
}

test('parallel analysis and latest independent review follow the project via verified public receipts',async t=>{
 const {next,scope,read,target,insert,parallel,reply}=fixture(t)
 const msg=next()
 reply(msg,parallel,'parallel:codex','codex','analysis')
 reply(msg,parallel,'parallel:antigravity','antigravity','first\n'+'line\n'.repeat(500)+'second · keep the old API')
 insert(msg,parallel)
 const task=next()
 const d={...scope,target,repo:target,adaptive:{participants:['dot']},moduleReview:{attempt:1},
  development:{status:'passed',result:{ok:true},approvedBy:scope.initiator},
  text:'review',sent:{},receipts:{},answers:{}}
 reply(task,d,'decision:dot:0','dot','obsolete')
 reply(task,d,'decision:dot:1','dot','review completed')
 insert(task,d)
 const result=await read()
 assert.equal(result.through,task)
 assert.equal(result.count,3)
 assert.equal(result.peerSession,undefined)
 const turns=JSON.parse(result.text)
 assert.deepEqual(turns.map(t=>t.role),['codex','antigravity','dot'])
 assert.match(turns[1].answer,/second · keep the old API/)
 assert.equal(turns[2].answer,'review completed')
 assert.doesNotMatch(result.text,/private-internal-note|obsolete/)
 insert(task,{...d,repo:{...target,pin:'changed'}})
 assert.equal((await read()).count,2)
})

test('parallel body proof must match the current bot and exact delivered text to skip the wire',async t=>{
 const {next,read,insert,parallel,reply,bots}=fixture(t)
 const message=next(),key='parallel:codex'
 reply(message,parallel,key,'codex','confirmed')
 parallel.answers[key]='confirmed'
 parallel.parallelDelivery={[key]:{bot:bots.codex.botUserId,digest:createHash('sha256').update('confirmed').digest('hex')}}
 insert(message,parallel)
 const offline={discord:{request:async()=>{throw Error('offline')}}}
 assert.equal(JSON.parse((await read(offline)).text)[0].answer,'confirmed')
 parallel.answers[key]='spoof'
 insert(message,parallel)
 assert.equal((await read(offline)).text,undefined)
 assert.equal(JSON.parse((await read()).text)[0].answer,'confirmed')
 parallel.answers[key]='confirmed'
 bots.codex.botUserId=next()
 assert.equal((await read()).text,undefined)
})

test('shared history ignores other projects, stale scope, pending tasks and unverifiable receipts',async t=>{
 const {next,scope,read,insert,parallel,reply,pages,thread}=fixture(t)
 const message=next()
 reply(message,parallel,'parallel:codex','codex','answer')
 for(const change of [{guild:next()},{parent:next()},{initiator:next()},
  {target:{...parallel.target,pin:'new'}},{target:{...parallel.target,alias:'other'}},{sent:{}}]){
  insert(message,{...parallel,...change})
  assert.equal(await read(),undefined)
 }
 insert(message,parallel,'running')
 assert.equal(await read(),undefined)
 insert(message,parallel)
 for(const change of [{webhook_id:next()},{author:{id:next(),bot:true}},{edited_timestamp:'now'},
  {channel_id:next()},{guild_id:next()},{content:pages[0].content+'x'}]){
  const result=await read({discord:{request:async()=>[{...pages[0],...change}]}})
  assert.equal(result.text,undefined)
  assert.equal(result.missing,1)
 }
 assert.notEqual(thread,scope.parent)
})

test('10k owner turns keep a bounded window, the project anchor, the peer session and only scoped supplements',async t=>{
 const {db,thread,next,scope,local,bots,insert,read}=fixture(t)
 const extra=db.prepare('insert into team_steer values(?,?,?,?,?)')
 let linked
 db.exec('begin')
 for(let i=0;i<10000;i++){
  const role=i===3?'antigravity':'codex'
  const message=next(),text='task '+i
  if(i===33)linked=message
  insert(message,{...scope,local:{...local,role,prompt:text},text,
    development:{status:'completed',approvedBy:scope.initiator,authorization:'owner-native',
       result:{session:'s'+i,delivered:{bot:bots[role].botUserId,answer:'confirmed'}}},
    sent:{['native:'+role]:true},receipts:{['native:'+role+':0']:next()}})
  if(i===9999){
   for(const {prompt,...change} of [{prompt:'valid'},{prompt:'leak',parent:next()}])
    extra.run(next(),thread,message,'sent',JSON.stringify({...scope,...change,local:{...local,prompt}}))
  }
 }
 db.exec('commit')
 const result=await read()
 assert.equal(result.count,14)
 assert.equal(result.peerSession,'s3')
 const turns=JSON.parse(result.text)
 assert.equal(turns[0].request,'task 0')
 assert.equal(turns[2].request,'task 9988')
 assert.equal(turns.at(-1).request,'task 9999\n追加：valid')
 const old=await read({d:{...scope,local:{...local,prompt:'查看任务 '+linked}}})
 assert.equal(old.count,15)
 assert.equal(JSON.parse(old.text)[2].request,'task 33')
 assert.equal((await read({d:{...scope,local:{...local,alias:'other',prompt:'查看任务 '+linked}}})),undefined)
})
