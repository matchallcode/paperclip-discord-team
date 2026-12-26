import {catalog} from './modelprefs.mjs'
import {nativeOwner,bind,projects} from './workspace.mjs'
import {cardPanel} from './dashboard.mjs'
import {redactText} from './build/redaction.js'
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
// Only render fixed labels, catalog entries and timestamps. Connection state
// does not establish whether an upstream model can currently accept a job.
function health(db,discord,names,t,scope,project){
 const latest=new Map()
 // Project ledgers can include large source reviews. Project only receipts,
 // never model messages, attachments or tool arguments.
 const rows=db.prepare(`SELECT state, at,
    json_extract(payload,'$.local.role') AS role,
    json_extract(payload,'$.development.status') AS status,
    json_extract(payload,'$.parallelRead') AS parallel,
    json_extract(payload,'$.routing.solo') AS solo,
    json_extract(payload,'$.models') AS models,
    json_extract(payload,'$.sent') AS sent,
    CASE WHEN state='running' THEN json_extract(payload,'$.remoteCalls') END AS remoteCalls,
    json_extract(payload,'$.fail') AS fail
   FROM team_discussion WHERE thread=? AND json_valid(payload)
    AND json_extract(payload,'$.guild')=? AND json_extract(payload,'$.parent')=?
    AND json_extract(payload,'$.initiator')=?
    AND coalesce(json_extract(payload,'$.local.alias'),json_extract(payload,'$.repo.alias'),json_extract(payload,'$.target.alias'))=?
    AND coalesce(json_extract(payload,'$.local.pin'),json_extract(payload,'$.repo.pin'),json_extract(payload,'$.target.pin'))=?
   ORDER BY at DESC,rowid DESC LIMIT 50`).all(t,scope.guild,scope.parent,scope.initiator,project.alias,project.pin)
 for(const row of rows){
  const models=JSON.parse(row.models||'{}'),sent=JSON.parse(row.sent||'{}'),fail=JSON.parse(row.fail||'{}')
  const outcomes=new Map()
  for(const [key,value] of Object.entries(sent)){
   if(value!==true)continue
   const match=/^(?:[0-9]+|parallel|criterion|decision|review):([a-z0-9]+)(?::[0-9]+)?$/.exec(key)
   if(match)outcomes.set(match[1],'已回复')
  }
  for(const key of Object.keys(fail)){
   const match=/^[0-9]+:([a-z0-9]+)$/.exec(key)
   if(match)outcomes.set(match[1],'调用失败')
  }
  if(row.state==='running')for(const call of Object.values(JSON.parse(row.remoteCalls||'{}'))){
   if(call?.active)outcomes.set(call.role,call.recoveries?'续查原工单中':call.issueId?'跟踪原工单中':'等待工单回执')
  }
  if(row.parallel){
   for(const role of ['codex','antigravity']){
    if(outcomes.has(role)||row.solo&&row.solo!==role)continue
    if(row.state==='running')outcomes.set(role,row.solo?'只读分析中':'并行分析中')
    else if(row.state==='attention')outcomes.set(role,'未确认交付')
    else if(row.state==='stopped')outcomes.set(role,'已停止跟进')
   }
  }
  if(row.role){
   if(row.status==='completed'&&sent['native:'+row.role]===true)outcomes.set(row.role,'已回复')
   else if(row.state==='attention')outcomes.set(row.role,'任务待核对')
   else if(row.state==='stopped')outcomes.set(row.role,'已停止跟进')
   else if(row.state==='running'&&row.status==='executing')outcomes.set(row.role,'执行中')
  }
  for(const [role,status] of outcomes){
   if(!Object.hasOwn(names,role)||latest.has(role))continue
   const choice=models[role],options=catalog[role]
   const model=options&&typeof choice?.model==='string'&&Object.hasOwn(options,choice.model)&&options[choice.model].includes(choice.effort)
     ?' · '+choice.model+'/'+choice.effort:''
   const time=count(Math.floor(row.at/1000))
   latest.set(role,status+(time?' <t:'+time+':R>':'')+model)
  }
 }
 return Object.entries(names).map(([role,name])=>{
  const s=discord.getBotStatus(role)
  const icon=s.state==='online'&&s.verified?'🟢':s.enabled?'🟠':'⚪'
  return icon+name+' · '+(latest.get(role)||'暂无记录')
 }).join('\n')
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
  if(d.guild!==g||d.parent!==parent||d.initiator!==u)return
  const project=d.local||d.repo||d.target
  if(!project||bind(project.alias,runtime.projectFile)!==project.pin)return
  if(d.local){
   if(d.local.ownerTools!==true||!nativeOwner(d,d.local.role,runtime.ownerFile))return
  }else{
   if(project.multi!==true||d.target&&(d.target.alias!==project.alias||d.target.pin!==project.pin))return
   const grant=db.prepare(`SELECT json_extract(payload,'$.local.role') AS role
    FROM team_discussion WHERE thread=? AND json_valid(payload)
     AND json_extract(payload,'$.guild')=? AND json_extract(payload,'$.parent')=?
     AND json_extract(payload,'$.initiator')=? AND json_type(payload,'$.local.ownerTools')='true'
     AND json_extract(payload,'$.local.alias')=? AND json_extract(payload,'$.local.pin')=?
    ORDER BY at DESC,rowid DESC LIMIT 1`).get(t,g,parent,u,project.alias,project.pin)
   if(!grant||!nativeOwner(d,grant.role,runtime.ownerFile))return
  }
  return {...row,project,scope:d}
 }
 function sync(t){
  let snapshot
  try{snapshot=projects(runtime.syncFile||new URL('./native-sync-status.json',import.meta.url))}catch{}
  return describeSync(snapshot,t,runtime.syncFault)
 }
 function mergeHeld(row){
  return row.scope.mergeHeld===true||runtime.isMergeHeld?.(row.message)===true
 }
 function canHold(row){
  return ['running','pending'].includes(row.state)&&row.scope.autonomy?.agentMerge===true&&
   typeof runtime.holdMerge==='function'&&!mergeHeld(row)
 }
 function coordinator(){
  try{
   const value=runtime.coordinatorStatus?.()
   if(typeof value==='string'&&value&&value.length<=120&&!/[\r\n@<>`]/.test(value)&&!redactText(value).redacted)return '**协调器** · '+value
  }catch{}
  return ''
 }
 function panel(row,action='任务面板'){
  return cardPanel(row,action)||'暂无本轮记录。'
 }
 function summary(row){
  const d=row.scope
  const lines=panel(row).split('\n').slice(1,-1)
  if(!lines[0])return '等待任务记录'
  if(d.local)lines[0]=lines[0].replace('开发与互审中','本机执行中')
  if(d.parallelRead&&row.state==='running')lines[0]=lines[0].replace('讨论中',d.routing?.solo?'只读分析中':'并行分析中')
  const ci=new Map([['pending','等待中'],['passed','通过'],['failed','失败'],['blocked','需核对']]).get(d.ci?.status)
  if(ci)lines.push('GitHub CI '+ci)
  if(!d.parallelRead&&mergeHeld(row)&&d.merge?.status!=='merged')lines.push('已暂停合并')
  return lines.join('\n')
 }
 async function show(t,u,manual=false){
  if(busy.has(t))return
  busy.add(t)
  try{
   const row=current(t,u), prior=find(t)
   if(!row||prior&&prior.owner!==u||!prior&&!manual)return
   const bots=health(db,discord,names,t,row.scope,row.project)
   const active=['running','pending'].includes(row.state)
   const buttons=[
    [...(active?[['停止本轮','stop']]:[]),...(canHold(row)?[['暂停合并','hold']]:[]),['刷新状态','view']],
    [['任务详情','details'],['差异摘要','diff'],['测试结果','tests']],
    [['查看回填','queue'],['重新同步','sync'],['会话接手','handoff']]
   ]
   const components=buttons.map(group=>({type:1,components:group.map(([label,a])=>({
    type:2,label,style:a==='stop'?4:2,custom_id:'team:project:'+a+':'+row.message
   }))}))
   const text=['**项目状态** · '+summary(row),coordinator(),sync(t),
    '**Discord 连接** · 本项目近 50 轮任务状态、发起时间及模型设置',bots,
    '实时模型额度未知，绿色仅表示 Discord 已连接。'].filter(Boolean).join('\n').slice(0,1950)
   // Keep the timestamp of the last visible change instead of editing every heartbeat.
   const digest=createHash('sha256').update(JSON.stringify([text.replace(/上次成功 <t:\d+:R>/g,'上次成功'),components])).digest('hex')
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
  const action=/^team:project:(view|queue|sync|stop|hold|details|tests|diff|handoff):(\d{17,20})$/.exec(ix.customId)
  let row
  try{if(action&&ix.guildId===g&&find(t)?.card===ix.messageId&&find(t)?.owner===u)row=current(t,u)}catch{}
  const ok=row&&(['view','queue','sync'].includes(action[1])||row.message===action[2])
  const reply=content=>discord.respondToInteraction('paperclip',ix.interactionId,ix.interactionToken,{content,ephemeral:true}).catch(()=>{})
  if(!ok)return reply('状态卡已过期或无权操作，请在项目串发送「项目状态」。')
  if(action[1]==='queue')return reply(sync(t))
  const detail={details:'任务面板',diff:'差异摘要',tests:'测试结果',handoff:'会话接手'}[action[1]]
  if(detail)return reply(panel(row,detail))
  if(action[1]==='hold'){
   if(!canHold(row))return reply('本轮无法暂停合并，请刷新状态。')
   let result
   try{result=runtime.holdMerge(t,u,row.message)}catch{}
   await reply(typeof result==='string'&&result?result:'未确认暂停，请核对合并状态。')
  }else if(action[1]==='stop'){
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
