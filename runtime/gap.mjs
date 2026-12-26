// Gateway RESUME owns normal reconnects. A process restart has no Discord
// session to resume, so inspect just the newest page of the configured parent.
import {RequestMethod} from '@discordjs/rest'
import {Routes} from 'discord-api-types/v10'
import {normalizeWireDiscordMessage} from './build/discord-client.js'
import {parse} from './intent.mjs'

export function inRecoveryWindow(createdMs,afterMs,readyMs){
  return [createdMs,afterMs,readyMs].every(x=>Number.isSafeInteger(x)&&x>=0)
    && afterMs<createdMs && createdMs<=readyMs && readyMs-afterMs<=300000
}

const controls=/^(?:[!/]|(?:停止|叫停|停止讨论|停止本串|停止全部|全部停止|stop|approve|reject|批准|同意|确认|拒绝|开工|合并|模型设置|设置模型|继续|续聊|调整|改为|重试发布|本机项目|项目列表)(?:$|[\s!！。:：]))/iu

export async function recoverParent(runtime,afterMs,readyMs,closed=()=>false){
  const {config,discord,coordinator,store:{db}}=runtime
  const {guildId,parentChannelId:parent,allowedHumanDiscordUserIds:owners}=config.discord
  const role='paperclip'
  if(!config.bots[role].hasMessageContentIntent||!inRecoveryWindow(readyMs,afterMs,readyMs))return 0
  // listChannelMessages omits edits and attachments. Check the wire data
  // before passing it through the very same normalizer as Gateway events.
  const channel=await discord.request(role,RequestMethod.Get,Routes.channel(parent))
  if(channel.id!==parent||channel.guild_id!==guildId||channel.type!==0)throw Error('gap_parent')
  const page=await discord.request(role,RequestMethod.Get,Routes.channelMessages(parent),
    {query:new URLSearchParams({limit:'100'})})
  if(!Array.isArray(page)||page.length>100)throw Error('gap_page')
  const pending=[]
  let stop=0n
  for(const raw of page){
    if(raw?.channel_id!==parent||(raw.guild_id!=null&&raw.guild_id!==guildId)||
       !owners.includes(raw.author?.id)||raw.author.bot||raw.author.system||raw.webhook_id||
       typeof raw.id!=='string'||!/^\d{17,20}$/.test(raw.id)||typeof raw.content!=='string'||
       !Array.isArray(raw.mentions)||!raw.mentions.every(u=>typeof u?.id==='string'))continue
    const message=normalizeWireDiscordMessage({...raw,guild_id:guildId})
    const {roles,text}=parse(message,config.bots)
    // A later stop also supersedes work the live router never saw.
    if(/^(?:!stop\s+all|全部停止|停止全部)[！!。]?$/i.test(text)&&BigInt(raw.id)>stop)stop=BigInt(raw.id)
    if(raw.type!==0||raw.edited_timestamp!==null||raw.thread||raw.message_reference||raw.referenced_message||
       raw.application_id||raw.poll||raw.sticker_items?.length||raw.components?.length||
       !Array.isArray(raw.attachments)||raw.attachments.length||raw.mention_everyone||raw.mention_roles?.length||
       typeof raw.timestamp!=='string'||!inRecoveryWindow(Date.parse(raw.timestamp),afterMs,readyMs)||
       !roles.length||!text||/<[@#]/.test(text)||controls.test(text.replace(/^[\[【][^\]】]+[\]】]\s*/,'').normalize('NFKC')))continue
    pending.push(message)
  }
  const seen=db.prepare('SELECT 1 FROM team_discussion WHERE message=? UNION ALL SELECT 1 FROM team_control WHERE message=?')
  let count=0
  for(const message of pending.sort((a,b)=>Number(BigInt(a.id)-BigInt(b.id)))){
    if(closed())break
    if(BigInt(message.id)<=stop||seen.get(message.id,message.id))continue
    await coordinator.handleInboundMessage({receivedByBot:role,receiverHasMessageContentIntent:true,message})
    if(seen.get(message.id,message.id))count++
  }
  return count
}

export function startupGap(runtime,bootMs){
  const {guildId,parentChannelId}=runtime.config.discord
  const db=runtime.store.db,key='startup:v1:'+guildId+':'+parentChannelId
  // A fresh installation may only recover messages since process start.
  db.prepare("INSERT OR IGNORE INTO team_control VALUES(?,'startup','checkpoint',?)").run(key,bootMs)
  const last=db.prepare('SELECT at FROM team_control WHERE message=?').get(key).at
  const mark=db.prepare('UPDATE team_control SET at=? WHERE message=?')
  let closed=false,timer,complete=false,attempts=0
  async function tick(supervisor){
    try{
      const session=supervisor.getSession('paperclip')
      if(!session||supervisor.getManagementHealth().status!=='online')return
      if(!complete){
        if(!(await session.waitForReady(60000)).ok||closed||session!==supervisor.getSession('paperclip'))return
        const ready=Date.now()
        const after=Math.max(ready-300000,Number.isSafeInteger(last)&&last>=0&&last<=bootMs?last:bootMs)
        const count=await recoverParent(runtime,after,ready,()=>closed)
        if(closed)return
        complete=true
        console.log('startup_parent_gap recovered='+count)
        mark.run(ready,key)
      }else mark.run(Date.now(),key)
    }catch{
      if(!closed){
        if(++attempts>=3)complete=true
        console.warn('startup_parent_gap unavailable')
      }
    }finally{
      if(!closed)timer=setTimeout(tick,15000,supervisor).unref()
    }
  }
  return {start:tick,stop(){closed=true;clearTimeout(timer)}}
}
