import {randomUUID,createHash} from 'node:crypto'
import {redactText} from './build/redaction.js'

// No prompts, hidden reasoning, tool payloads or console output in the timeline.
export function timeline(discord,role,thread,name,stopped){
 let mid,seq=0,last=0
 const lines=[]
 return async (label,final=false)=>{
  if(!label||label.length>110||redactText(label).redacted||/[\r\n`@<>]/.test(label))return
  lines.push(++seq+' · '+label)
  const full=lines.length>=14
  if(!final&&(stopped()||(!full&&Date.now()-last<1300)))return
  last=Date.now()
  const content='**'+name+' · '+(final||full?'执行记录':'实时进度')+'**\n'+lines.join('\n')
  try{
   if(mid)await discord.editMessage(role,thread,mid,{content})
   else if(!stopped())mid=(await discord.postMessage(role,thread,{content})).id
  }catch{} // Progress is best-effort and cannot authorize or retry work.
  if(full){mid=undefined;last=0;lines.length=0}
 }
}

export function commandCards(discord){
 const pending=new Map()
 async function handle(ix){
  if(ix.receivedByBot!=='paperclip')return
  const [, ,action,key]=ix.customId.split(':')
  const entry=pending.get(key)
  let ok=false
  if(entry&&['once','deny'].includes(action)&&ix.customId==='team:cmd:'+action+':'+key&&
     entry.card===ix.messageId&&ix.channelId===entry.thread&&entry.guild===ix.guildId&&
     ix.userId===entry.owner&&Date.now()<entry.expiry&&entry.valid()){
   ok=entry.finish(action==='once',action==='once'?'已允许一次':'已拒绝')
  }
  await discord.respondToInteraction('paperclip',ix.interactionId,ix.interactionToken,
    {content:ok?'已记录本次选择。':'审批已失效或无权操作。',ephemeral:true}).catch(()=>{})
 }
 async function ask({thread,guild,owner,alias,name,valid,record},{kind,detail},signal){
  if(!['command','edit'].includes(kind)||typeof detail!=='string'||!detail.trim()||detail.length>1200||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|```|\/Users\/|(?:password|api[_-]?key|secret|token|authorization)\s*[=: ]/iu.test(detail)||
    redactText(detail).redacted||signal?.aborted||!valid())return false
  const key=randomUUID(),expiry=Date.now()+165000
  const digest=createHash('sha256').update(detail).digest('hex')
  const body=name+' · '+alias+' · '+digest.slice(0,12)+'\n```\n'+detail+'\n```'
  const card=(await discord.postMessage('paperclip',thread,{content:(kind==='edit'?'**文件审批**':'**命令审批**')+' · 仅本次 · <t:'+Math.floor(expiry/1000)+':R> 失效\n'+body,
   components:[{type:1,components:['仅允许这一次','拒绝'].map((label,i)=>({type:2,style:i?4:3,label,custom_id:'team:cmd:'+(i?'deny':'once')+':'+key}))}]})).id
  if(!card)return false
  return new Promise(resolve=>{
   const cancel=()=>finish(false,'已失效')
   const timer=setTimeout(cancel,Math.max(1,expiry-Date.now()))
   function finish(allowed,status){
    if(!pending.delete(key))return false
    signal?.removeEventListener('abort',cancel)
    clearTimeout(timer)
    try{record({card,kind,digest,status,at:Date.now()})}catch{allowed=false;status='记录失败，已拒绝'}
    resolve(allowed)
    discord.editMessage('paperclip',thread,card,{content:status+'\n'+body,components:[]}).catch(()=>{})
    return true
   }
   pending.set(key,{card,thread,guild,owner,expiry,valid,finish})
   signal?.addEventListener('abort',cancel,{once:true})
   if(signal?.aborted||!valid()||Date.now()>=expiry)cancel()
  })
 }
 return {ask,handle}
}
