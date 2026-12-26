// Discord UI for App Server user questions. A native question never becomes
// an automatic tool grant, even when ordinary owner commands are pre-approved.
import {randomUUID} from 'node:crypto'
import {redactText} from './build/redaction.js'

const safe=(s,limit)=>typeof s==='string'&&s.trim()&&s.length<=limit&&
 !/[\p{Cc}\p{Cf}]|\x60\x60\x60|\/Users\/|password|api[_-]?key|secret|token|authorization|私钥|验证码|密钥|密码|口令|https?:\/\//iu.test(s.replaceAll('\n',''))&&
 !redactText(s).redacted

export function questionCards(discord){
 const waiting=new Map()
 async function ask({thread,guild,owner,valid},{body,labels,free},signal){
  if(!safe(body,1550)||!Array.isArray(labels)||labels.length>10||
     labels.some(v=>!safe(v,80)||v.includes('\n'))||typeof free!=='boolean'||
     !(labels.length||free)||!valid()||signal.aborted)return null
  const key=randomUUID(),expires=Date.now()+590000
  const buttons=[...labels,'取消询问'].map((label,i)=>({type:2,label,style:i<labels.length?1:4,custom_id:'team:ask:'+key+':'+i}))
  const components=[]
  for(let i=0;i<buttons.length;i+=5)components.push({type:1,components:buttons.slice(i,i+5)})
  const content='**Codex · 原生询问** · <t:'+Math.floor(expires/1000)+':R> 到期\n```\n'+body+'\n```'+
   (free?'\n可直接回复本卡「回答 内容」。请勿输入密码、密钥或验证码。':'')
  const card=(await discord.postMessage('paperclip',thread,{content,components})).id
  if(!card)return null
  return new Promise(resolve=>{
   const cancel=()=>finish(null)
   const timer=setTimeout(cancel,Math.max(1,expires-Date.now()))
   function finish(value){
    if(!waiting.delete(card))return false
    clearTimeout(timer)
    signal.removeEventListener('abort',cancel)
    if(signal.aborted||Date.now()>=expires||!valid())value=null
    resolve(value)
    discord.editMessage('paperclip',thread,card,{content:value===null?'原生询问已取消或过期。':'原生询问已答复。',components:[]}).catch(()=>{})
    return value!==null
   }
   waiting.set(card,{thread,guild,owner,key,labels,free,finish})
   signal.addEventListener('abort',cancel,{once:true})
   if(signal.aborted||!valid()||Date.now()>=expires)cancel()
  })
 }
 async function handle(ix){
  if(ix.receivedByBot!=='paperclip')return
  const entry=waiting.get(ix.messageId)
  const action=Number(ix.customId.split(':').at(-1))
  let result='无权操作或原生询问已失效。'
  if(entry&&entry.thread===ix.channelId&&entry.guild===ix.guildId&&entry.owner===ix.userId&&
     Number.isInteger(action)&&action>=0&&action<=entry.labels.length&&
     ix.customId==='team:ask:'+entry.key+':'+action){
   const cancel=action===entry.labels.length
   if(entry.finish(cancel?null:action))result='本次选择已记录。'
   else if(cancel)result='已取消询问。'
  }
  await discord.respondToInteraction('paperclip',ix.interactionId,ix.interactionToken,{content:result,ephemeral:true}).catch(()=>{})
 }
 async function reply(m,bot){
  const value=/^回答[：:\s]+([\s\S]*)$/u.exec(m.content?.trim())?.[1]
  if(!m.referencedMessage?.id||value===undefined)return false
  const entry=waiting.get(m.referencedMessage.id)
  // Suppress stale replies instead of treating them as new instructions.
  if(entry&&entry.free&&bot==='paperclip'&&m.type===19&&!m.webhookId&&!m.author?.bot&&
     m.guildId===entry.guild&&m.channelId===entry.thread&&m.author?.id===entry.owner&&
     !m.editedTimestamp&&!m.edited_timestamp&&safe(value,1024))entry.finish(value)
  return true
 }
 return {ask,handle,reply}
}
