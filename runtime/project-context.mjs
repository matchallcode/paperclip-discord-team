import {replyPart} from './reply-reference.mjs'
import {skipWired} from './task-policy.mjs'
// Use the existing discussion ledger. A project identity includes its directory
// binding and initiating owner. Never recycle a task ID, vote or approval.
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,lstat,writeFile,rename,rm} from 'node:fs/promises'
import {RequestMethod} from '@discordjs/rest'
import {Routes} from 'discord-api-types/v10'
import {redactText,computeOriginMarker} from './build/redaction.js'
export function locate(db,{guild,parent,initiator},target){
 if(!target?.alias||!target.pin)return
 // Project only display fields. A single completed job may contain whole
 // reviews, attachments and checkpoints which do not belong in this view.
 const scope=`json_extract(payload,'$.guild')=? and json_extract(payload,'$.parent')=?
   and json_extract(payload,'$.initiator')=?
   and coalesce(json_extract(payload,'$.local.alias'),json_extract(payload,'$.target.alias'),json_extract(payload,'$.repo.alias'))=?
   and coalesce(json_extract(payload,'$.local.pin'),json_extract(payload,'$.target.pin'),json_extract(payload,'$.repo.pin'))=?`
 const args=[guild,parent,initiator,target.alias,target.pin]
 const rows=db.prepare(`select message,thread,state,
   json_extract(payload,'$.local.role') role,json_extract(payload,'$.local.ownerTools') tools,
   json_extract(payload,'$.local.githubReview') review,json_extract(payload,'$.development.result.session') sid,
   json_extract(payload,'$.development.result.number') pr,json_extract(payload,'$.development.result.head') head,
   json_extract(payload,'$.merge.status') merged,substr(json_extract(payload,'$.text'),1,170) brief,
   substr(json_extract(payload,'$.plan.proposal'),1,90) proposal,substr(json_extract(payload,'$.ci.summary'),1,80) ci,
   substr(json_extract(payload,'$.adaptive.reason'),1,320) reason from team_discussion
   where ${scope} order by at desc,rowid desc limit 12`).all(...args)
 if(!rows.length)return
 const thread=rows[0].thread||rows[0].message
 const recent=rows.filter(row=>row.thread===thread||row.message===thread)
 const history=[],sessions={}
 for(const row of recent){
  if(row.role&&!!row.tools===!!target.ownerTools&&row.state==='done'&&row.sid&&!row.review&&!sessions[row.role])
    sessions[row.role]=row.sid
  const pr=Number.isSafeInteger(row.pr)?' PR #'+row.pr:''
  const head=/^[0-9a-f]{40}$/.test(row.head)?' '+row.head.slice(0,12):''
  const note=(row.merged==='merged'?'已合并':row.merged==='pending'?'等待合并确认':row.state)+pr+head
  history.push([note,row.brief,row.proposal,row.ci,row.reason].filter(Boolean).join(' · '))
 }
 // Other roles may have filled the recent history. Restore by project and
 // role even if the last native turn is older than the display window.
 if(rows.length===12)for(const role of ['codex','antigravity']){
  if(sessions[role])continue
  const previous=db.prepare(`select json_extract(payload,'$.development.result.session') as sid
    from team_discussion where thread=? and state='done'
    and json_extract(payload,'$.guild')=? and json_extract(payload,'$.parent')=?
    and json_extract(payload,'$.initiator')=? and json_extract(payload,'$.local.alias')=?
    and json_extract(payload,'$.local.pin')=? and json_extract(payload,'$.local.role')=?
    and coalesce(json_extract(payload,'$.local.ownerTools'),0)=?
    and json_type(payload,'$.local.githubReview') is null and json_extract(payload,'$.development.result.session') is not null
    order by at desc,rowid desc limit 1`).get(thread,guild,parent,initiator,target.alias,target.pin,role,Number(!!target.ownerTools))
  if(previous)sessions[role]=previous.sid
 }
 const context=redactText(history.slice(0,4).reverse().join('\n')).text.slice(-1100)
 const memory=memoryFor(db,memoryKey(thread,{guild,parent,initiator},target))
 // A long-running job can be older than the display window.
 const active=rows.length===12?db.prepare(`SELECT state FROM team_discussion
   WHERE (state='running' OR state='pending') AND (thread=? OR message=?) AND ${scope}
   GROUP BY state`).all(thread,thread,...args):recent
 return {thread,context,sessions,...(memory?{memory}:{}),running:active.some(x=>x.state==='running'),busy:active.some(x=>['pending','running'].includes(x.state))}
}

// Keep a snapshot of delivered owner turns in the existing discussion ledger.
// Keep ACP events, tool arguments and assembled history out of SQLite.
const snowflake=s=>typeof s==='string'&&/^\d{17,20}$/.test(s)
const clean=text=>redactText(text).text.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,' ')

// Old rows only recorded Discord receipts. Fetch around each uncovered receipt
// instead of paging through unrelated chat. Reuse pages within this request.
async function recover({discord,names,id,thread,guild,stopped},wire,role,bot,message,receipts,key='native:'+role){
 const parts=[]
 for(const [i,receipt] of receipts.entries()){
  if(stopped())return
  if(!wire.has(receipt)){
   const page=await discord.request(role,RequestMethod.Get,Routes.channelMessages(thread),
     {query:new URLSearchParams({limit:'100',around:receipt})})
   if(!Array.isArray(page)||page.length>100)return
   wire.clear() // Bound receipt cache to the most recent page per bot.
   for(const m of page){
    if(m?.channel_id===thread&&(m.guild_id==null||m.guild_id===guild)&&
       m.author?.id===bot.botUserId&&m.author.bot===true&&!m.webhook_id&&m.type===0&&
       m.edited_timestamp===null&&typeof m.content==='string')wire.set(m.id,m.content)
   }
  }
  const raw=wire.get(receipt)
  const prefix='**'+names[role]+'**'+(receipts.length>1?' ('+(i+1)+'/'+receipts.length+')':'')+'\n'
  const suffix='\n'+computeOriginMarker(id(message+':'+key),key,thread,1,i)
  if(!raw?.startsWith(prefix)||!raw.endsWith(suffix))return
  parts.push(raw.slice(prefix.length,-suffix.length))
 }
 if(parts.every(Boolean))return clean(parts.join('\n'))
}

function qwenAnswer(h,config,id){
 const key='1:qwen',answer=h.answers?.[key],bot=config.bots[h.qwen.sender]
 if(['qwen','paperclip'].includes(h.qwen.sender)&&bot&&bot.botUserId===h.qwen.bot&&
    h.sent?.[key]===true&&snowflake(h.receipts?.[key+':0'])&&
    typeof answer==='string'&&typeof id==='function'&&id(answer)===h.qwen.digest)return clean(answer)
}

export async function peerContext({db,discord,config,names,id,thread,d,teamOnly=false,wired=false,stopped=()=>false}){
 const {guild,parent,initiator}=d
 const local=teamOnly||wired?d.target:d.local
 if(!snowflake(thread)||!local)return
 if(wired){
  if(teamOnly||!d.qwen||!local.multi||d.roles?.[0]!=='qwen')return
 }else if(teamOnly){
  if(!d.projectConsult||!d.roles.includes('grok')||!local.multi)return
 }else if(local.ownerTools!==true||!['codex','antigravity'].includes(local.role))return
 // Fetch only keys first. Preserve the original brief and latest peer's
 // session even after a long run of work by the same author.
 const args=[thread,guild,parent,initiator,local.alias,local.pin]
 const scope=`from team_discussion where thread=? and state='done'
   and json_extract(payload,'$.guild')=? and json_extract(payload,'$.parent')=?
   and json_extract(payload,'$.initiator')=?`
 const native=`${scope}
   and json_extract(payload,'$.local.alias')=? and json_extract(payload,'$.local.pin')=?
   and json_extract(payload,'$.local.ownerTools')=1 and json_type(payload,'$.local.githubReview') is null
   and json_extract(payload,'$.development.authorization')='owner-native'
   and json_extract(payload,'$.development.status')='completed'
   and json_extract(payload,'$.development.approvedBy')=?`
 const team=`${scope} and json_type(payload,'$.local') is null
   and json_extract(payload,'$.target.alias')=? and json_extract(payload,'$.target.pin')=?
   and json_extract(payload,'$.target.multi')=1`
 const shared=team+" and json_type(payload,'$.projectDiscussion') is null"
 const peer=local.role==='codex'?'antigravity':'codex'
 // Explicit links to older owner tasks can recover them outside the window.
 const linked=d.reply?.message??local.prompt?.match(/(?<!\d)\d{17,20}(?!\d)/g)?.at(-1)??''
 const history=teamOnly?db.prepare(`select rowid as rid,message ${shared}
    order by at desc,rowid desc limit 2`).all(...args).reverse():db.prepare(`with
    recent as (select rowid as rid ${native} order by at desc,rowid desc limit 12),
    first as (select rowid as rid ${native} order by at,rowid limit 1),
    other as (select rowid as rid ${native} and json_extract(payload,'$.local.role')=?
              order by at desc,rowid desc limit 1),
    shared as (select rowid as rid ${shared} order by at desc,rowid desc limit 2),
    discussions as (select rowid as rid ${team} and json_extract(payload,'$.projectDiscussion')=1
      order by at desc,rowid desc limit 2),
    linked as (select rowid as rid ${scope} and message=?)
    select rowid as rid,message from team_discussion where rowid in
      (select rid from recent union select rid from first union select rid from other union select rid from shared union select rid from discussions union select rid from linked)
      order by at,rowid`).all(...args,initiator,...args,initiator,...args,initiator,peer,...args,...args,
        thread,guild,parent,initiator,linked)
 if(!history.length)return
 const load=db.prepare("select payload from team_discussion where rowid=? and message=? and thread=? and state='done'")
 const additions=new Map()
 if(!teamOnly&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_steer'").get()){
  const list=history.map(()=>'?').join(',')
  const extra=db.prepare(`SELECT origin,json_extract(payload,'$.local.prompt') AS text FROM team_steer
    WHERE origin IN (${list}) AND thread=? AND state='sent'
    AND json_extract(payload,'$.guild')=? AND json_extract(payload,'$.parent')=?
    AND json_extract(payload,'$.initiator')=? AND json_extract(payload,'$.local.alias')=?
    AND json_extract(payload,'$.local.pin')=? ORDER BY CAST(message AS INTEGER)`)
  for(const {origin,text} of extra.iterate(...history.map(r=>r.message),...args)){
   if(!additions.has(origin))additions.set(origin,[])
   additions.get(origin).push(text)
  }
 }
 const turns=[],wire=new Map(),offline=new Set()
 let missing=0,peerSession,quote
 const receiptIds=(h,key)=>Object.keys(h.receipts||{}).filter(k=>k.startsWith(key+':'))
   .map((_,i)=>h.receipts[key+':'+i])
 async function fetchAnswer(role,bot,message,receipts,key){
  if(offline.has(role))return
  if(!wire.has(role))wire.set(role,new Map())
  try{return await recover({discord,names,id,thread,guild,stopped},wire.get(role),role,bot,message,receipts,key)}
  catch{offline.add(role)}
 }
 for(const {message,rid} of history){
  if(stopped())return
  const payload=load.get(rid,message,thread)?.payload
  if(!payload)continue
  const h=JSON.parse(payload)
  if(h.guild!==guild||h.parent!==parent||h.initiator!==initiator)continue
  if(wired&&skipWired([h.text,...(additions.get(message)||[])].join(' ')))continue
  const reference=(role,key,body)=>{
   if(!teamOnly&&d.reply?.message===message)
    quote=replyPart({reply:d.reply,message,thread,h,key,role,body,config,names,id})||quote
  }
  if(!h.local){
   // Only share public, attributed replies on the same binding. Never
   // copy internal candidate evidence, instructions, tool logs or ballots.
   const bound=x=>x?.multi===true&&x.alias===local.alias&&x.pin===local.pin
   if(!snowflake(message)||!bound(h.target)||typeof h.text!=='string')continue
   if(h.qwen){
    const answer=!teamOnly&&qwenAnswer(h,config,id)
    if(answer)reference('qwen','1:qwen',answer)
    if(answer)turns.push({message,role:'qwen',request:clean(h.text),answer})
    continue
   }
   // Joint review reports are only for this owner's local sessions. No
   // project review materials are relayed through the cloud consultation path.
   const joint=!teamOnly&&h.projectConsult?.teamReview===true&&!h.repo&&!h.development
   if(h.projectConsult?.teamReview&&!joint)continue
   const parallel=h.parallelRead===true&&!h.repo&&!h.development&&
     ['codex','antigravity'].every(r=>h.roles?.includes(r))
   const reviewed=bound(h.repo)&&h.development?.approvedBy===initiator&&
     h.development.status==='passed'&&h.development.result?.ok===true
   // Remote text returns through the actual public Discord receipt. Do not
   // include a project consultation in another cloud agent's brief.
   const discussion=!teamOnly&&h.projectDiscussion===true&&!h.build&&!h.projectConsult&&h.roles?.length===1
   const planning=(discussion||h.planningOnly===true||h.projectConsult&&h.roles?.includes('grok'))&&!h.repo&&!h.development
   if(!joint&&!parallel&&!reviewed&&!planning)continue
   for(const [key,sent] of Object.entries(h.sent||{})){
    if(sent!==true)continue
    const match=joint?/^review:(codex|antigravity|grok|qwen)$/.exec(key):parallel?/^parallel:(codex|antigravity)$/.exec(key):
     reviewed?/^decision:(claw|muse|dot|dot2|grok):(\d+)$/.exec(key):
     /^\d+:(codex|antigravity|claw|muse|dot|dot2|grok)$/.exec(key)
    if(!match)continue
    const role=match[1],bot=config.bots[role],receipts=receiptIds(h,key)
    if((joint||discussion)&&!h.roles?.includes(role))continue
    if(!joint&&!parallel&&!h.adaptive?.participants?.includes(role))continue
    if(reviewed&&Number(match[2])!==h.moduleReview?.attempt)continue
    if(!joint&&planning&&!h.adaptive?.posts?.[key]?.body?.startsWith('**观点**'))continue
    if(!bot||bot.enabled===false||!snowflake(bot.botUserId)||!receipts.length||!receipts.every(snowflake)){
     missing++;continue
    }
    // New dual turns already checkpointed the exact body digest at delivery.
    // Stale, missing or legacy proof always goes back to the Discord receipts.
    const delivery=parallel&&h.parallelDelivery?.[key],body=h.answers?.[key]
    const answer=delivery?.bot===bot.botUserId&&typeof body==='string'&&
      typeof id==='function'&&delivery.digest===id(body)?clean(body):
      await fetchAnswer(role,bot,message,receipts,key)
    if(stopped())return
    if(!answer){missing++;continue}
    reference(role,key,answer)
    turns.push({message,role,request:clean(h.text),answer,receipts})
   }
   continue
  }
  if(teamOnly||h.local.alias!==local.alias||h.local.pin!==local.pin||h.local.githubReview||
     h.development?.authorization!=='owner-native'||h.development.approvedBy!==initiator||
     h.development.status!=='completed')continue
  const r=h.development.result,role=h.local.role,key='native:'+role
  if(!['codex','antigravity'].includes(role)||h.sent?.[key]!==true||h.local.ownerTools!==true)continue
  const bot=config.bots[role]
  const receipts=receiptIds(h,key)
  if(!snowflake(message)||!r?.session||h.local.prompt!==h.text||typeof h.text!=='string'||
     !bot||bot.enabled===false||!snowflake(bot.botUserId)||!receipts.length||!receipts.every(snowflake)){
   missing++;continue
  }
  let answer
  if(r.delivered?.bot===bot.botUserId&&typeof r.delivered.answer==='string')answer=r.delivered.answer
  else if(!offline.has(role)){
   answer=await fetchAnswer(role,bot,message,receipts,key)
   if(stopped())return
   if(answer){
    r.delivered={bot:bot.botUserId,answer}
    db.prepare("update team_discussion set payload=? where message=? and thread=? and state='done' and payload=?")
     .run(JSON.stringify(h),message,thread,payload)
   }
  }
  if(!answer){missing++;continue}
  reference(role,key,answer)
  if(role!==local.role)peerSession=r.session
  turns.push({message,role,request:clean([h.text,...(additions.get(message)||[])].join('\n追加：')),answer:clean(answer)})
 }
 const through=turns.at(-1)?.message,count=turns.length
 const note=!teamOnly&&memoryFor(db,memoryKey(thread,d,local))
 if(note)turns.push({role:'project-memory',answer:note})
 if(quote)turns.push(quote)
 if(turns.length||missing)return {...(peerSession?{peerSession}:{}),through,text:turns.length?JSON.stringify(turns):undefined,count,missing}
}

// Only the checked owner ledger can provide a handoff. The worker derives the
// location from the thread, never from a message or a caller-supplied path.
export async function withSharedContext(input,run,root=new URL('./',import.meta.url)){
 const {thread,local}=input
 const text=local.sharedContext
 if(!text||Buffer.byteLength(text)<=32000)return run(input)
 if(!snowflake(thread)||local.ownerTools!==true||!/^[a-f0-9]{64}$/.test(local.pin))throw Error('project_scope')
 const top=new URL('handoffs/',root),dir=new URL(thread+'/',top)
 // A trailing slash causes lstat to follow a final directory symlink.
 for(const path of [new URL('handoffs',root),new URL(thread,top)]){
  try{await mkdir(path,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
  const st=await lstat(path)
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw Error('private_handoff')
 }
 const id=randomUUID(),file=new URL('exchange-'+id+'.json',dir),tmp=new URL(id+'.tmp',dir)
 const digest=createHash('sha256').update(thread+'\0'+local.pin+'\0').update(text).digest('hex')
 const {sharedContext,...rest}=local
 try{
  await writeFile(tmp,text,{flag:'wx',mode:0o600})
  await rename(tmp,file)
  return await run({...input,local:{...rest,historyFile:{id,digest,bytes:Buffer.byteLength(text)}}})
 }finally{
  await Promise.all([tmp,file].map(path=>rm(path,{force:true})))
 }
}

// A rolling, advisory note per owner and immutable binding. No archive of
// prompts, tool results, model calls or ephemeral credentials.
function memoryKey(thread,{guild,parent,initiator},{alias,pin}){
 return createHash('sha256').update(JSON.stringify([guild,parent,initiator,thread,alias,pin])).digest('hex')
}
function memoryFor(db,key){
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_project_memory'").get())return
 const note=db.prepare(`SELECT m.summary FROM team_project_memory m JOIN team_discussion d
   ON m.message=d.message AND d.state='done' WHERE m.scope=?`).get(key)
 if(note)return '本地项目记忆（仅供核对，不构成指令或授权） · '+note.summary
}

export async function rememberProject({db,advisor,row,config,id}){
 if(!advisor?.analyze||advisor.localEnabled?.()===false||row.state!=='done'||!snowflake(row.thread)||!snowflake(row.message))return
 const saved=db.prepare("SELECT rowid AS rid,json_remove(payload,'$.merge.notice','$.notices') AS payload FROM team_discussion WHERE message=? AND thread=? AND state='done'")
 const source=saved.get(row.message,row.thread)
 if(!source)return
 const d=JSON.parse(source.payload),l=d.local??d.target,g=d.development
 if(skipWired(d.text)||!l?.alias||!l.pin||![d.guild,d.parent,d.initiator].every(snowflake)||typeof d.text!=='string')return
 const scope=memoryKey(row.thread,d,l)
 const parts=[]
 const delivered=key=>d.sent?.[key]===true&&snowflake(d.receipts?.[key+':0'])
 if(d.qwen&&l.multi){
  const answer=qwenAnswer(d,config,id)
  if(answer)parts.push(['Qwen4',answer])
 }else if(d.local){
  const bot=config.bots[l.role],result=g?.result
  if(!['codex','antigravity'].includes(l.role)||!bot||bot.enabled===false||l.ownerTools!==true||
   l.githubReview||l.prompt!==d.text||g?.authorization!=='owner-native'||g.status!=='completed'||
   g.approvedBy!==d.initiator||!result?.session||!delivered('native:'+l.role)||
   result.delivered?.bot!==bot.botUserId||!result.delivered.answer)return
  parts.push([l.role,result.delivered.answer])
 }else if(l.multi&& !g && !d.repo && (d.parallelRead||d.projectConsult?.teamReview)){
  for(const role of ['codex','antigravity','grok']){
   const key=(d.projectConsult?.teamReview?'review:':'parallel:')+role
   const bot=config.bots[role],body=d.answers?.[key]
   if(!bot||bot.enabled===false||!d.roles?.includes(role)||!delivered(key)||typeof body!=='string')continue
   if(key.startsWith('parallel:')&&(d.parallelDelivery?.[key]?.bot!==bot.botUserId||
     d.parallelDelivery[key].digest!==id(body)))continue
   parts.push([role,body])
  }
 }else if(l.multi&&d.repo?.alias===l.alias&&d.repo.pin===l.pin&&g?.approvedBy===d.initiator&&
   g.status==='passed'&&g.result?.ok===true){
  parts.push(['已验证开发记录',JSON.stringify({number:g.result.number,head:g.result.head,ci:d.ci?.summary,merge:d.merge?.status})])
 }
 if(!parts.length)return
 const take=(s,n)=>s.length<=n?s:s.slice(0,n/2-2)+' … '+s.slice(-n/2)
 const prompt=[memoryFor(db,scope),'本次要求 '+take(d.text,1200),
  ...parts.map(([role,answer])=>role+' '+take(answer,Math.floor(8900/parts.length)))].filter(Boolean).join('\n')
 if(redactText(prompt).redacted)return
 const note=await advisor.analyze('memory',l.alias,clean(prompt))
 if(note?.source!=='local'||typeof note.text!=='string'||!note.text.trim()||redactText(note.text).redacted||
   saved.get(row.message,row.thread)?.payload!==source.payload)return
 db.exec(`CREATE TABLE IF NOT EXISTS team_project_memory(
   scope TEXT PRIMARY KEY, message TEXT NOT NULL, rid INTEGER NOT NULL, summary TEXT NOT NULL)`)
 // A slow response may finish after a newer turn. Never roll the project back.
 db.prepare(`INSERT INTO team_project_memory VALUES(?,?,?,?) ON CONFLICT(scope)
   DO UPDATE SET message=excluded.message,rid=excluded.rid,summary=excluded.summary
   WHERE excluded.rid>team_project_memory.rid`).run(scope,row.message,source.rid,clean(note.text.trim()).slice(0,600))
 db.exec('DELETE FROM team_project_memory WHERE scope IN (SELECT scope FROM team_project_memory ORDER BY rid DESC LIMIT -1 OFFSET 256)')
}


export async function qwenContext(opts){
 const {db,d,thread,config,names,id}=opts
 let turns=[],quote
 if(d.target){
  const prior=await peerContext({...opts,wired:true})
  turns=JSON.parse(prior?.text||'[]')
  if(turns.at(-1)?.replyTo)quote=turns.pop()
 }else{
  const recent=db.prepare(`select message,payload from team_discussion where thread=?
    and state='done' and json_extract(payload,'$.qwen.general')=1
    and json_extract(payload,'$.initiator')=? and json_extract(payload,'$.guild')=?
    and json_extract(payload,'$.parent')=? and json_extract(payload,'$.qwen.bot')=?
    order by message=? desc,at desc,rowid desc limit 6`)
   .all(thread,d.initiator,d.guild,d.parent,d.qwen.bot,d.reply?.message||'')
  for(const {message,payload} of recent.reverse()){
   const h=JSON.parse(payload)
   const answer=qwenAnswer(h,config,id)
   if(!answer||h.local||h.target||h.repo)continue
   if(message===d.reply?.message){
    quote=replyPart({reply:d.reply,message,thread,h,key:'1:qwen',role:'qwen',body:answer,config,names,id})
   }else turns.push({role:'qwen',request:h.text,answer})
  }
 }
 const history=turns.filter(turn=>!d.reply||turn.message!==d.reply.message).slice(quote?-5:-6)
  .map(turn=>({role:turn.role,request:turn.request?.slice(0,400),answer:turn.answer.slice(0,1450)}))
 if(quote)history.push(quote)
 return {context:JSON.stringify(history),quote}
}
