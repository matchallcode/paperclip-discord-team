import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {peerContext,rememberProject,locate} from './project-context.mjs'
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

test('rolling advisory memory is bounded, scoped to local owner sessions and never sent to a cloud consultation',async t=>{
 const {db,scope,local,target,bots,thread,next,insert,read}=fixture(t)
 let prompt
 const advisor={analyze:async(kind,alias,text)=>{
  assert.equal(kind,'memory');assert.equal(alias,local.alias);assert.ok(text.length<=12000)
  prompt=text
  return {source:'local',text:'remembered'+'x'.repeat(800)}
 }}
 const run=async(text,change={})=>{
  const message=next()
  insert(message,{...scope,local:{...local,prompt:text},text,development:{status:'completed',approvedBy:scope.initiator,
   authorization:'owner-native',result:{session:'test',delivered:{bot:bots.codex.botUserId,answer:'visible'+'z'.repeat(25000)+'tail'}}},
   sent:{'native:codex':true},receipts:{'native:codex:0':next()},...change})
  await rememberProject({db,config:{bots},advisor,row:{message,thread,state:'done'}})
 }
 await run('not delivered',{sent:{}})
 assert.equal(prompt,undefined)
 await run('first')
 assert.match(prompt,/visible.*tail/)
 await run('second')
 assert.match(prompt,/remembered/)
 const note=locate(db,scope,local).memory
 assert.ok(note.length<660)
 const handoff=await read({d:{...scope,local:{...local,role:'antigravity'}}})
 assert.equal(JSON.parse(handoff.text).at(-1).answer,note)
 assert.equal(handoff.count,2)
 assert.equal(db.prepare('select count(*) as n from team_project_memory').get().n,1)
 for(const change of [{initiator:next()},{guild:next()},{parent:next()},{local:{...local,pin:'other'}}])
  assert.equal(await read({d:{...scope,local,...change}}),undefined)
 assert.equal(await read({teamOnly:true,d:{...scope,target,projectConsult:{},roles:['grok']}}),undefined)
})

test('local PR memory accepts delivered reports only and rejects superseded, cloud or late updates',async t=>{
 const {db,scope,target,bots,thread,next,insert,parallel}=fixture(t)
 const input={...parallel,parallelRead:false,projectConsult:{teamReview:true},sent:{'review:codex':true},
  receipts:{'review:codex:0':next()},answers:{'review:codex':'published','review:antigravity':'undelivered'}}
 const run=analyze=>{
  const message=next()
  insert(message,input)
  return rememberProject({db,config:{bots},advisor:{analyze},row:{message,thread,state:'done'}})
 }
 let resume
 const late=run(()=>new Promise(resolve=>{resume=resolve}))
 await run(async(_,__,text)=>{
  assert.match(text,/published/);assert.doesNotMatch(text,/undelivered/)
  return {source:'local',text:'recent'}
 })
 resume({source:'local',text:'old'})
 await late
 await run(async()=>({source:'cloud',text:'cloud'}))
 assert.match(locate(db,scope,target).memory,/recent$/)
 await run(async()=>{
  db.exec("update team_discussion set state='stopped' where rowid=(select max(rowid) from team_discussion)")
  return {source:'local',text:'stale'}
 })
 assert.match(locate(db,scope,target).memory,/recent$/)
})

test('memory retains at most 256 bindings and drops unmatched parallel responses',async t=>{
 const {db,scope,target,bots,thread,next,insert,parallel}=fixture(t)
 const id=s=>createHash('sha256').update(s).digest('hex')
 const key='parallel:codex'
 let calls=0
 const advisor={analyze:async()=>({source:'local',text:'note '+(++calls)})}
 for(let i=0;i<258;i++){
  const message=next()
  insert(message,{...parallel,target:{...target,pin:'binding'+i},sent:{[key]:true},receipts:{[key+':0']:next()},
   answers:{[key]:'posted'},parallelDelivery:{[key]:{bot:bots.codex.botUserId,digest:id(i?'posted':'other')}}})
  await rememberProject({db,config:{bots},advisor,id,row:{message,thread,state:'done'}})
 }
 assert.equal(calls,257)
 assert.equal(db.prepare('select count(*) as n from team_project_memory').get().n,256)
 assert.equal(locate(db,scope,{...target,pin:'binding1'}).memory,undefined)
 assert.match(locate(db,scope,{...target,pin:'binding257'}).memory,/note 257$/)
})

test('merge notices can race summary generation, Mac-only requests never leave',async t=>{
 const {db,scope,target,bots,thread,next,insert}=fixture(t)
 const write=async text=>{
  const message=next()
  insert(message,{...scope,target,repo:target,text,merge:{status:'merged',notice:{}},
   development:{status:'passed',approvedBy:scope.initiator,result:{ok:true,number:7}}})
  const advisor={analyze:async()=>{
   db.prepare("update team_discussion set payload=json_set(payload,'$.merge.notice.sent','ok','$.notices',json('{}')) where message=?").run(message)
   return {text:'checked',source:'local'}
  }}
  await rememberProject({db,config:{bots},advisor,row:{message,thread,state:'done'}})
 }
 await write('仅本机检查')
 assert.equal(locate(db,scope,target).memory,undefined)
 await write('检查')
 assert.match(locate(db,scope,target).memory,/checked/)
})

test('a verified project discussion follows the owner locally without evicting project work or leaking into cloud briefs',async t=>{
 const {next,scope,read,target,insert,parallel,reply}=fixture(t)
 const first=next()
 reply(first,parallel,'parallel:codex','codex','independent work')
 insert(first,parallel)
 for(let i=0;i<3;i++){
  const msg=next(),key='1:dot'
  const d={...scope,target,roles:['dot'],text:'user',projectDiscussion:true,answers:{},receipts:{},sent:{},
   adaptive:{participants:['dot'],posts:{[key]:{body:'**观点** cached text'}}}}
  reply(msg,d,key,'dot','**观点** result '+i)
  insert(msg,d)
 }
 const result=JSON.parse((await read()).text)
 assert.deepEqual(result.map(r=>r.answer),['independent work','**观点** result 1','**观点** result 2'])
 const brief=await read({teamOnly:true,d:{...scope,target,roles:['grok'],projectConsult:{}}})
 assert.doesNotMatch(brief?.text??'',/result|cached text/)
})
