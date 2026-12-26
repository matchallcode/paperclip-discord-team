import {nativeOwner,bind,projects} from './workspace.mjs'
import {dashboard} from './dashboard.mjs'
import {createHash} from 'node:crypto'

const states={ok:'已同步',busy:'原会话占用中',running:'同步中',unavailable:'暂不可用',uncertain:'回执待核对',error:'同步失败',degraded:'部分同步',unpaired:'未配对',pending:'等待同步'}
const count=x=>Number.isSafeInteger(x)&&x>0?x:0
export function describeSync(snapshot,t,fault,now=Date.now()/1000){
 const p=snapshot?.stats?.projects?.[t], w=p?.writeback||{}
 const stale=!snapshot?.at||now-snapshot.at>120||p?.at&&now-p.at>180
 const state=fault||snapshot?.stats?.writeback?.errors?'同步进程异常':stale?'状态已过期':!p?'尚未配对':states[p.state]||'待核对'
 const last=count(Math.floor(p?.lastSuccess||0))
 const pending=count(w.busy)+count(w.unavailable)+count(w.pending)
 return ['**原生同步** · '+state+(last?' · 上次成功 <t:'+last+':R>':''),
 '回填待处理 '+pending+' · 待核对 '+count(w.uncertain)+' · 已跳过 '+count(w.skipped)+' · 已写入 '+count(w.accepted),
 '失效附件 '+count(p?.invalidAttachments)+' · 本轮错误 '+count(p?.errors)].join('\n')
}
export function projectCards(runtime,names,stop){
 const {config,discord,store:{db}}=runtime
 const {guildId:g,parentChannelId:parent,allowedHumanDiscordUserIds:owners}=config.discord
 db.exec('CREATE TABLE IF NOT EXISTS team_project_card(thread TEXT PRIMARY KEY,owner TEXT,card TEXT,digest TEXT)')
 const find=t=>db.prepare('select * from team_project_card where thread=?').get(t)
 const busy=new Set()
 function current(t,u){
  const row=db.prepare('select * from team_discussion where thread=? order by at desc,rowid desc limit 1').get(t)
  if(!row||!owners.includes(u))return
  const d=JSON.parse(row.payload)
  if(d.guild!==g||d.parent!==parent||d.initiator!==u||!d.local?.ownerTools||
   !nativeOwner(d,d.local.role,runtime.ownerFile)||bind(d.local.alias,runtime.projectFile)!==d.local.pin)return
  return row
 }
 function sync(t){
  let snapshot
  try{snapshot=projects(runtime.syncFile||new URL('./native-sync-status.json',import.meta.url))}catch{}
  return describeSync(snapshot,t,runtime.syncFault)
 }
 async function show(t,u,manual=false){
  if(busy.has(t))return
  busy.add(t)
  try{
   const row=current(t,u), prior=find(t)
   if(!row||prior&&prior.owner!==u||!prior&&!manual)return
   const summary=dashboard({db,text:'任务面板',owner:u,thread:t,parent}).split('\n').slice(1,3).join('\n').replace('开发与互审中','本机执行中')
   const bots=Object.entries(names).map(([role,name])=>{
    const s=discord.getBotStatus(role)
    return (s.state==='online'&&s.verified?'🟢':s.enabled?'🟠':'⚪')+name
   }).join('  ')
   const active=['running','pending'].includes(row.state)
   const buttons=[['刷新状态','view'],['查看回填','queue'],['重新同步','sync'],...(active?[['停止本轮','stop']]:[])]
   const components=[{type:1,components:buttons.map(([label,a])=>({type:2,label,style:a==='stop'?4:2,custom_id:'team:project:'+a+':'+row.message}))}]
   const text=['**项目状态** · '+summary,sync(t),'**Discord 连接** · 不代表模型额度',bots].join('\n')
   // Keep the timestamp of the last visible change instead of editing every heartbeat.
   const digest=createHash('sha256').update(JSON.stringify([text.replace(/<t:\d+:R>/g,'近期'),components])).digest('hex')
   if(!manual&&prior?.digest===digest)return
   const payload={content:text,components}
   let card=prior?.card
   if(card){
    try{await discord.editMessage('paperclip',t,card,payload)}
    catch(e){if(!manual||Number(e.body?.code??e.discordCode??e.code)!==10008)throw e;card=null}
   }
   if(!card)card=(await discord.postMessage('paperclip',t,payload)).id
   db.prepare('insert or replace into team_project_card values(?,?,?,?)').run(t,u,card,digest)
  }finally{busy.delete(t)}
 }
 async function handle(ix){
  if(ix.receivedByBot!=='paperclip')return
  const {channelId:t,userId:u}=ix
  const action=/^team:project:(view|queue|sync|stop):(\d{17,20})$/.exec(ix.customId)
  let row
  try{if(action&&ix.guildId===g&&find(t)?.card===ix.messageId&&find(t)?.owner===u)row=current(t,u)}catch{}
  const ok=row&&(action[1]!=='stop'||row.message===action[2])
  const reply=content=>discord.respondToInteraction('paperclip',ix.interactionId,ix.interactionToken,{content,ephemeral:true}).catch(()=>{})
  if(!ok)return reply('状态卡已过期或无权操作，请在项目串发送「项目状态」。')
  if(action[1]==='queue')return reply(sync(t))
  if(action[1]==='stop'){
   if(!['running','pending'].includes(row.state))return reply('本轮已结束。')
   const result=stop({id:ix.interactionId,channelId:t},false)
   await reply('已请求停止本轮。')
   await result
  }else if(action[1]==='sync'){
   const started=runtime.refreshNative?.()
   await reply(started?'已请求后台同步，不会重复派发任务。':'后台同步正在运行或未启用。')
  }else await reply('正在更新原卡。')
  await show(t,u,true)
 }
 async function refresh(){
  for(const row of db.prepare('select * from team_project_card').all())
   await show(row.thread,row.owner).catch(()=>console.warn('Project card refresh failed.'))
 }
 return {handle,show,refresh}
}
