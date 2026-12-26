// RESUMED replays the Discord session. On a fresh READY (including after a
// restart), reconcile the configured parent and eligible discussions via REST.
import {RequestMethod} from '@discordjs/rest'
import {Routes} from 'discord-api-types/v10'
import {normalizeWireDiscordMessage} from './build/discord-client.js'
import {prLookup,contextualPR} from './pr-lookup.mjs'
import {parse} from './intent.mjs'
import {bind,nativeOwner} from './workspace.mjs'
import {locate} from './project-context.mjs'

import {inRecoveryWindow} from './recovery-window.mjs'

const controls=/^(?:[!/]|(?:停止|叫停|停止讨论|停止本串|停止全部|全部停止|stop|approve|reject|批准|同意|确认|拒绝|开工|合并|模型设置|设置模型|继续|续聊|调整|改为|重试发布|本机项目|项目列表)(?:$|[\s!！。:：]))/iu

function plain(raw,afterMs,readyMs,project=false){
  const ref=raw.message_reference,target=raw.referenced_message
  const direct=raw.type===0&&!ref&&!target
  const reply=project&&raw.type===19&&(ref?.type??0)===0&&snowflake(ref?.message_id)&&
    ref.channel_id===raw.channel_id&&target?.id===ref.message_id&&target.channel_id===raw.channel_id&&
    BigInt(ref.message_id)<BigInt(raw.id)
  return (direct||reply)&&raw.edited_timestamp===null&&!raw.thread&&
    !raw.application_id&&!raw.poll&&!raw.sticker_items?.length&&!raw.components?.length&&
    Array.isArray(raw.attachments)&&(project||!raw.attachments.length)&&!raw.mention_everyone&&!raw.mention_roles?.length&&
    Array.isArray(raw.mentions)&&typeof raw.content==='string'&&typeof raw.timestamp==='string'&&
    inRecoveryWindow(Date.parse(raw.timestamp),afterMs,readyMs)
}

// Do not let a stop that was timely on the first scan expire while REST
// retries. Never extend the window for work, approvals or other controls.
function plainStop(raw,afterMs,readyMs){
  const created=Date.parse(raw.timestamp)
  return created<=readyMs&&plain(raw,Math.max(afterMs,created-300000),created)
}

export async function recoverParent(runtime,afterMs,readyMs,closed=()=>false,routeStop=false,stopAfter=afterMs){
  const {config,discord,coordinator,store:{db}}=runtime
  const {guildId,parentChannelId:parent,allowedHumanDiscordUserIds:owners}=config.discord
  const role='paperclip'
  if(!config.bots[role].hasMessageContentIntent||!inRecoveryWindow(readyMs,afterMs,readyMs))return 0
  // listChannelMessages omits edits and attachments. Check the wire data
  // before passing it through the very same normalizer as Gateway events.
  const channel=await discord.request(role,RequestMethod.Get,Routes.channel(parent))
  if(channel.id!==parent||channel.guild_id!==guildId||channel.type!==0)throw Error('gap_parent')
  const page=await recentPage(discord,parent,stopAfter,closed)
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
    if(routeStop&&!raw.mentions.length&&BigInt(raw.id)===stop&&plainStop(raw,stopAfter,readyMs)){
      pending.push(message)
      continue
    }
    if(!plain(raw,afterMs,readyMs))continue
    if(!roles.length||!text||/<[@#]/.test(text)||controls.test(text.replace(/^[\[【][^\]】]+[\]】]\s*/,'').normalize('NFKC')))continue
    pending.push(message)
  }
  const seen=db.prepare('SELECT 1 FROM team_discussion WHERE message=? UNION ALL SELECT 1 FROM team_control WHERE message=?')
  let count=0
  for(const message of pending.sort((a,b)=>Number(BigInt(a.id)-BigInt(b.id)))){
    if(closed())break
    if(BigInt(message.id)<stop||seen.get(message.id,message.id))continue
    await coordinator.handleInboundMessage({receivedByBot:role,receiverHasMessageContentIntent:true,message})
    if(seen.get(message.id,message.id))count++
  }
  return count
}

// Only existing discussions can receive missed controls. Never interpret
// messages as component clicks or invent a new authenticated event source.
const snowflake=value=>typeof value==='string'&&/^\d{17,20}$/.test(value)
const threadStop=/^(?:!?stop|停止|叫停|停止讨论|停止本串)[！!。]?$/i
// A structured Qwen stop is the same owner control as a plain thread stop.
// Keep Paperclip as the real REST receiver, even if the model bot is offline.
function ownerStop(raw,config){
  if(!raw.mentions.length)return threadStop.test(raw.content.trim())?raw:null
  const bot=config.bots.qwen
  if(!bot||bot.enabled===false||raw.mentions.length!==1||raw.mentions[0]?.id!==bot.botUserId)return
  const {roles,text}=parse(raw,config.bots)
  if(roles.length===1&&roles[0]==='qwen'&&threadStop.test(text))return {...raw,mentions:[],content:text}
}

function recoverable(row,d,now){
  if(row.state==='running')return true
  if(row.state==='done')return d.adaptive?.status==='paused'&&now-row.at<86400000||!!(d.local?.pin||d.target?.pin)
  if(row.state==='pending')return (d.merge||d.development)?.expires>now
  return row.state==='attention'&&d.repo&&!d.merge&&
    d.development?.status==='resumable'&&d.development.approvedBy===d.initiator&&d.development.expires>now
}
function threadRows(runtime){
  const db=runtime.store.db
  return db.prepare(`select * from team_discussion d where d.thread is not null
    and (state in ('running','pending','attention') or (state='done' and (
      (at>? and json_extract(payload,'$.adaptive.status')='paused') or
      json_extract(payload,'$.local.pin') is not null or json_extract(payload,'$.target.pin') is not null)))
    and d.rowid=(select rowid from team_discussion where thread=d.thread order by at desc,rowid desc limit 1)
    order by at desc`).all(Date.now()-86400000)
}

// A completed discussion is a live project home only while the exact directory,
// owner and latest canonical thread still match. Do not replay a previous
// workspace's commands after an alias moves.
function projectHome(runtime,t,d){
  const project=d.target||d.local
  try{
    return project?.pin&&nativeOwner(d,'codex',runtime.ownerFile)&&
      bind(project.alias,runtime.projectFile)===project.pin&&
      locate(runtime.store.db,d,project)?.thread===t
  }catch{return false}
}

function projectRequest(raw,config,d,start,end){
  if(!plain(raw,start,end,true)||raw.attachments.length>10||
     !raw.mentions.every(u=>snowflake(u?.id)))return
  const message=normalizeWireDiscordMessage({...raw,guild_id:d.guild})
  const {roles,text,fixedRoles}=parse(message,config.bots)
  if(raw.type===19){
    const target=raw.referenced_message
    if(!roles.length||target.webhook_id||target.author?.bot!==true||
       target.author.id!==config.bots[roles[0]].botUserId||
       [target,raw.message_reference].some(ref=>ref.guild_id!=null&&ref.guild_id!==d.guild))return
  }
  const queue=/^(?:追加|补充|排队)[\s:：]+(\S[\s\S]*)$/u.exec(text)
  const prompt=(queue?.[1]??text).normalize('NFKC').replace(/^\[[^\]]+\]\s*/,'')
  // On restart only recover an explicit single-bot PR lookup. Never
  // reinterpret cloud tools, attachments or a follow-up as review consent.
  const alias=(d.target||d.local)?.alias
  // A missed explicit, numbered PR read is safe to recover. Free-form
  // coordination may start development and must never be replayed here.
  if(!raw.mentions.length&&!raw.attachments.length&&alias&&raw.type===0&&
     /^协调[ ：:]+(?:一起)?审查\s*PR\s*#?[1-9]\d*$/iu.test(text)&&
     contextualPR(text.replace(/^协调[ ：:]+(?:一起)?/u,''),alias))return {message,queue:false}
  if(roles[0]==='qwen'){
    if(roles.length!==1||raw.mentions.length!==1||raw.attachments.length||queue||fixedRoles||raw.type!==0||!alias)return
    const ref=prLookup(text,[alias])??contextualPR(text,alias)
    if(ref?.alias===alias&&Number.isSafeInteger(ref.number))return {message,queue:false,qwen:true}
    return
  }
  if(roles[0]==='grok'&&(queue||raw.attachments.length||!alias||
     !(prLookup(text,[alias])??contextualPR(text,alias))))return
  if(fixedRoles||roles.length!==raw.mentions.length||roles.length>1||
     roles.some(role=>!['codex','antigravity','grok'].includes(role))||
     (!roles.length&&(!d.local?.ownerTools||(!raw.attachments.length&&!queue)))||
     (queue&&!d.local?.ownerTools)||(!prompt&&!raw.attachments.length)||
     /<[@#]/.test(prompt)||controls.test(prompt)||
     /^(?:确认|开工|批准|同意|允许|审批|拒绝|合并|仅允许|重试|补证|本机团队|团队|讨论|回答|暂停|撤回|继续开发|停止|叫停|排队|追加|补充|approve|reject|merge)/iu.test(prompt))return
  return {message,queue:!!queue}
}

async function recentPage(discord,t,afterMs,closed){
  // Busy team threads can emit more than 100 progress events during startup.
  // Walk backwards; never dispatch a retry from a partial read of the window.
  const messages=[]
  let before
  for(let page=0;page<5&&!closed();page++){
    const query=new URLSearchParams({limit:'100'})
    if(before)query.set('before',before)
    const rows=await discord.request('paperclip',RequestMethod.Get,Routes.channelMessages(t),{query})
    if(!Array.isArray(rows)||rows.length>100)throw Error('gap_thread_page')
    messages.push(...rows)
    if(rows.length<100||Date.parse(rows.at(-1).timestamp)<=afterMs)return messages
    const next=rows.at(-1)?.id
    if(!snowflake(next)||before&&BigInt(next)>=BigInt(before))break
    before=next
  }
  if(closed())return []
  throw Error('gap_thread_limit')
}

export async function recoverThreads(runtime,afterMs,readyMs,closed=()=>false,rows=threadRows(runtime),stopAfter=afterMs){
  const {config,discord,coordinator,store:{db}}=runtime
  const {guildId,parentChannelId:parent,allowedHumanDiscordUserIds:owners}=config.discord
  const role='paperclip'
  if(!config.bots[role].hasMessageContentIntent||!inRecoveryWindow(readyMs,afterMs,readyMs))return 0
  const current=db.prepare('select message,state,payload from team_discussion where thread=? order by at desc,rowid desc limit 1')
  const seen=db.prepare('select 1 from team_discussion where message=? union all select 1 from team_control where message=?')
  let count=0
  let failures=0
  for(const row of rows){
    if(closed())break
    const t=row.thread,d=JSON.parse(row.payload)
    if(!snowflake(t)||!snowflake(row.message)||d.guild!==guildId||d.parent!==parent||
       !owners.includes(d.initiator)||!recoverable(row,d,Date.now()))continue
    const project=row.state==='done'&&projectHome(runtime,t,d)
    if(row.state==='done'&&!project&&!(d.adaptive?.status==='paused'&&Date.now()-row.at<86400000))continue
    let page
    try{
      const channel=await discord.request(role,RequestMethod.Get,Routes.channel(t))
      if(channel.id!==t||channel.guild_id!==guildId||channel.parent_id!==parent||
         ![11,12].includes(channel.type)||channel.thread_metadata?.archived!==false||channel.thread_metadata.locked){
        if(current.get(t)?.state==='running')failures++
        continue
      }
      page=await recentPage(discord,t,stopAfter,closed)
    }catch(err){
      // Ignore removed, inactive channels, but do not resume a running job blind.
      if(![403,404].includes(err?.status)||current.get(t)?.state==='running')failures++
      continue
    }
    // An owner correction or edit supersedes an earlier retry, even if the
    // correction isn't itself eligible for recovery. A stop always wins.
    const ownerPage=[]
    let latest,stop
    for(const raw of page){
      if(!snowflake(raw?.id)||raw.channel_id!==t||raw.guild_id!=null&&raw.guild_id!==guildId||
         raw.author?.id!==d.initiator||raw.author.bot||raw.author.system||raw.webhook_id||
         BigInt(raw.id)<=BigInt(row.message))continue
      if(project)ownerPage.push(raw)
      if(!latest||BigInt(raw.id)>BigInt(latest.id))latest=raw
      if(plainStop(raw,stopAfter,readyMs)&&(!stop||BigInt(raw.id)>BigInt(stop.id))){
        const control=ownerStop(raw,config)
        if(control)stop=control
      }
    }
    // Only an explicit queue suffix may accompany a fresh owner request.
    // A later edit, unsupported message or stop suppresses any older request.
    if(project&&!stop&&latest){
      const pending=[]
      const start=Math.max(afterMs,Date.now()-300000,row.at-1)
      for(const raw of ownerPage.sort((a,b)=>Number(BigInt(b.id)-BigInt(a.id)))){
        const request=projectRequest(raw,config,d,start,readyMs)
        if(!request)break
        pending.unshift(request)
        if(!request.queue)break
      }
      if(pending.length){
        const queued=db.prepare('select 1 from team_steer where message=?')
        let expected=row.message
        for(const {message,qwen} of pending){
          // Single-Qwen turns belong to its dedicated receiver. Authenticate the
          // same message through that bot and recheck the ledger after the GET.
          if(qwen){
            if(pending.length!==1||closed()||seen.get(message.id,message.id))break
            let raw
            try{raw=await discord.request('qwen',RequestMethod.Get,Routes.channelMessage(t,message.id))}
            catch(e){
              if(![403,404].includes(e?.status))failures++
              break
            }
            if(raw?.id!==message.id||raw.channel_id!==t||raw.guild_id!=null&&raw.guild_id!==guildId||
               raw.author?.id!==d.initiator||raw.author.bot||raw.author.system||raw.webhook_id||
               raw.content!==message.content||!projectRequest(raw,config,d,start,readyMs)?.qwen)break
          }
          const live=current.get(t)
          if(closed()||live?.message!==expected||!projectHome(runtime,t,d)||
             expected===row.message&&(live.state!==row.state||live.payload!==row.payload)||
             !['running','done'].includes(live.state)||Date.parse(message.timestamp)<=Date.now()-300000||
             seen.get(message.id,message.id)||queued.get(message.id))break
          await coordinator.handleInboundMessage({receivedByBot:qwen?'qwen':role,
            receiverHasMessageContentIntent:qwen?!!config.bots.qwen.hasMessageContentIntent:true,message})
          if(current.get(t)?.message===message.id)expected=message.id
          else if(!queued.get(message.id))break
          count++
        }
        continue
      }
    }
    const raw=stop||latest
    if(!raw||(!stop&&!plain(raw,Math.max(afterMs,Date.now()-300000),readyMs))||raw.mentions.length||closed()||
       Date.parse(raw.timestamp)<row.at||seen.get(raw.id,raw.id))continue
    const live=current.get(t)
    if(live?.message!==row.message||live.state!==row.state||live.payload!==row.payload||!recoverable(row,d,Date.now()))continue
    const text=raw.content.trim(),g=d.development
    if(!stop){
      if(row.state==='attention'){
        if(!/^(?:重试发布|!retry publish)$/i.test(text)||!(Date.parse(raw.timestamp)>=g.approvedAt)||
           g.retryMessage&&(!snowflake(g.retryMessage)||BigInt(raw.id)<=BigInt(g.retryMessage)))continue
      }else if(row.state==='pending'){
        if(d.merge||g?.status!=='pending'||!/^(?:!steer|调整|改为)[\s:：]+\S/i.test(text)||
           g.card&&(!snowflake(g.card)||BigInt(raw.id)<=BigInt(g.card)))continue
      }else if(row.state!=='done'||d.adaptive?.status!=='paused'||Date.now()-row.at>=86400000||!/^(?:!continue|继续|继续讨论)$/i.test(text))continue
    }
    const message=normalizeWireDiscordMessage({...raw,guild_id:guildId})
    await coordinator.handleInboundMessage({receivedByBot:role,receiverHasMessageContentIntent:true,message})
    count++
  }
  if(failures)throw Error('gap_thread_unavailable')
  return count
}

export function startupGap(runtime,bootMs){
  const {guildId,parentChannelId}=runtime.config.discord
  const db=runtime.store.db,key='startup:v1:'+guildId+':'+parentChannelId
  // A fresh installation may only recover messages since process start.
  db.prepare("INSERT OR IGNORE INTO team_control VALUES(?,'startup','checkpoint',?)").run(key,bootMs)
  const last=db.prepare('SELECT at FROM team_control WHERE message=?').get(key).at
  const mark=db.prepare('UPDATE team_control SET at=? WHERE message=?')
  // Snapshot before runCliStart connects. Never reschedule live arrivals.
  const running=new Map(db.prepare("select message,payload from team_discussion where state='running'").all()
    .map(row=>[row.message,row.payload]))
  let checkpoint=Number.isSafeInteger(last)&&last>=0&&last<=bootMs?last:bootMs
  let closed=false,timer,complete=false,scannedSession,scannedGeneration,stopAfter,failures=0
  // Only advance past an outage after REST has successfully reconciled it.
  // Keep scanning after failures; a retry count is not evidence of no stop.
  function resume(){
    runtime.resumeTeam?.(running)
    complete=true
    running.clear()
  }
  async function tick(supervisor){
    clearTimeout(timer)
    try{
      const session=supervisor.getSession('paperclip')
      if(closed||!session||supervisor.getManagementHealth().status!=='online')return
      if(session!==scannedSession||session.readyGeneration!==scannedGeneration){
        if(!(await session.waitForReady(60000)).ok)return
        const generation=session.readyGeneration
        const interrupted=()=>closed||session!==supervisor.getSession('paperclip')||
          generation!==session.readyGeneration||supervisor.getManagementHealth().status!=='online'
        if(interrupted())return
        const ready=Date.now()
        const after=Math.max(ready-300000,Math.min(checkpoint,ready))
        // Include conversations started after boot, but never re-schedule
        // live work; only the original startup snapshot can be resumed.
        stopAfter??=Math.min(checkpoint,ready)
        const rows=threadRows(runtime)
        const count=await recoverParent(runtime,after,ready,interrupted,true,stopAfter)
        if(interrupted())return
        const threads=await recoverThreads(runtime,after,ready,interrupted,rows,stopAfter)
        if(interrupted())return
        if(!complete)resume()
        console.log('startup_parent_gap recovered='+count+' thread_controls='+threads)
        mark.run(ready,key)
        checkpoint=ready
        failures=0
        stopAfter=undefined
        scannedSession=session
        scannedGeneration=generation
      }else{
        const now=Date.now()
        mark.run(now,key)
        checkpoint=now
      }
    }catch{
      if(!closed&&failures++%20===0)console.warn('startup_parent_gap unavailable; recovery deferred')
    }finally{
      if(!closed)timer=setTimeout(tick,15000,supervisor).unref()
    }
  }
  return {start:tick,stop(){closed=true;clearTimeout(timer)}}
}
