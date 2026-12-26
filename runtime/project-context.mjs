// Use the existing discussion ledger. A project identity includes its directory
// binding and initiating owner. Never recycle a task ID, vote or approval.
import {RequestMethod} from '@discordjs/rest'
import {Routes} from 'discord-api-types/v10'
import {redactText,computeOriginMarker} from './build/redaction.js'
export function locate(db,{guild,parent,initiator},target){
 if(!target?.alias||!target.pin)return
 const rows=db.prepare(`select message,thread,state,payload from team_discussion
   where json_extract(payload,'$.guild')=? and json_extract(payload,'$.parent')=?
   and json_extract(payload,'$.initiator')=?
   and coalesce(json_extract(payload,'$.local.alias'),json_extract(payload,'$.target.alias'),json_extract(payload,'$.repo.alias'))=?
   and coalesce(json_extract(payload,'$.local.pin'),json_extract(payload,'$.target.pin'),json_extract(payload,'$.repo.pin'))=?
   order by at desc,rowid desc limit 12`).all(guild,parent,initiator,target.alias,target.pin)
 if(!rows.length)return
 const thread=rows[0].thread||rows[0].message
 const recent=rows.filter(row=>row.thread===thread||row.message===thread)
 const history=[],sessions={}
 for(const row of recent){
  const d=JSON.parse(row.payload),r=d.development?.result
  if(d.local&&!!d.local.ownerTools===!!target.ownerTools&&row.state==='done'&&r?.session&&!d.local.githubReview&&!sessions[d.local.role])
    sessions[d.local.role]=r.session
  const pr=Number.isSafeInteger(r?.number)?' PR #'+r.number:''
  const head=/^[0-9a-f]{40}$/.test(r?.head)?' '+r.head.slice(0,12):''
  const note=(d.merge?.status==='merged'?'已合并':d.merge?.status==='pending'?'等待合并确认':row.state)+pr+head
  history.push([note,d.text?.slice(0,170),d.plan?.proposal?.slice(0,90),d.ci?.summary?.slice(0,80),d.adaptive?.reason].filter(Boolean).join(' · '))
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
 return {thread,context,sessions,running:recent.some(x=>x.state==='running'),busy:recent.some(x=>['pending','running'].includes(x.state))}
}

// Only share final text actually posted by the peer. Do not retain a second copy
// of the answer, private ACP history, model reasoning or raw tool arguments.
const snowflake=s=>typeof s==='string'&&/^\d{17,20}$/.test(s)
function excerpt(text,budget){
 const clean=redactText(text).text.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,' ')
 if(Buffer.byteLength(JSON.stringify(clean))<=budget)return clean
 const chars=Array.from(clean)
 for(let n=Math.floor(budget/2);n>0;n=Math.floor(n*0.8)){
  const clipped=chars.slice(0,n).join('')+'\n[…节选…]\n'+chars.slice(-n).join('')
  if(Buffer.byteLength(JSON.stringify(clipped))<=budget)return clipped
 }
}
export async function peerContext({db,discord,config,names,id,thread,d}){
 const {guild,parent,initiator,local}=d
 const role=local.role==='codex'?'antigravity':'codex'
 const bot=config.bots[role]
 if(!snowflake(thread)||!local.ownerTools||!bot||bot.enabled===false)return
 const history=db.prepare(`select message,payload from team_discussion
   where thread=? and state='done' and json_extract(payload,'$.guild')=?
   and json_extract(payload,'$.parent')=? and json_extract(payload,'$.initiator')=?
   and json_extract(payload,'$.local.alias')=? and json_extract(payload,'$.local.pin')=?
   and json_extract(payload,'$.local.ownerTools')=1 and json_type(payload,'$.local.githubReview') is null
   and json_extract(payload,'$.development.authorization')='owner-native'
   and json_extract(payload,'$.development.status')='completed'
   and json_extract(payload,'$.development.approvedBy')=?
   order by at desc,rowid desc limit 12`).all(thread,guild,parent,initiator,local.alias,local.pin,initiator)
 const pending=[],key='native:'+role
 for(const {message,payload} of history){
  const h=JSON.parse(payload),r=h.development.result
  if(!snowflake(message)||!r?.session)continue
  if(h.local.role===local.role&&local.session===r.session&&r.peerThrough)break
  if(h.local.role!==role||h.sent?.[key]!==true||h.local.prompt!==h.text||typeof h.text!=='string')continue
  const receipts=Object.keys(h.receipts||{}).filter(k=>k.startsWith(key+':'))
    .map((_,i)=>h.receipts[key+':'+i])
  if(!receipts.length||receipts.length>45||!receipts.every(snowflake))continue
  pending.push({message,request:h.text,receipts})
 }
 if(!pending.length)return
 let page
 try{
  page=await discord.request(role,RequestMethod.Get,Routes.channelMessages(thread),
    {query:new URLSearchParams({limit:'100',around:pending[0].receipts.at(-1)})})
 }catch{return}
 if(!Array.isArray(page)||page.length>100)return
 const wire=new Map(page.filter(m=>m?.channel_id===thread&&(m.guild_id==null||m.guild_id===guild)&&
   m.author?.id===bot.botUserId&&m.author.bot===true&&!m.webhook_id&&m.type===0&&
   m.edited_timestamp===null&&typeof m.content==='string').map(m=>[m.id,m.content]))
 const turns=[]
 for(const {message,request,receipts} of pending){
  const parts=receipts.map((receipt,i)=>{
   const raw=wire.get(receipt)
   const prefix='**'+names[role]+'**'+(receipts.length>1?' ('+(i+1)+'/'+receipts.length+')':'')+'\n'
   const suffix='\n'+computeOriginMarker(id(message+':'+key),key,thread,1,i)
   if(raw?.startsWith(prefix)&&raw.endsWith(suffix))return raw.slice(prefix.length,-suffix.length)
  })
  if(!parts.every(Boolean))continue
  const turn={message,role,request:excerpt(request,1600),answer:excerpt(parts.join('\n'),9600)}
  if(Buffer.byteLength(JSON.stringify([turn,...turns]))>12288)break
  turns.unshift(turn)
 }
 if(turns.length)return {through:turns.at(-1).message,text:JSON.stringify(turns)}
}
