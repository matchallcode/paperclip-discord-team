// Pending owner input only. Promote into the ordinary discussion ledger and
// route through its existing executor once the preceding turn has completed.
import {bind,nativeOwner,approvedScope} from './workspace.mjs'
import {locate} from './project-context.mjs'

const snow=x=>typeof x==='string'&&/^\d{17,20}$/.test(x)
const waiting="('queued','steer','offered')"
export function steering(runtime,schedule,send){
 const {config,store:{db}}=runtime
 const {guildId:g,parentChannelId:parent,allowedHumanDiscordUserIds:owners}=config.discord
 db.exec(`CREATE TABLE IF NOT EXISTS team_steer(
     message TEXT PRIMARY KEY,thread TEXT NOT NULL,origin TEXT NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL);
     CREATE INDEX IF NOT EXISTS steer_thread ON team_steer(thread,state);`)
 const seen=id=>!!db.prepare('SELECT 1 FROM team_steer WHERE message=?').get(id)
 const latest=t=>db.prepare('SELECT * FROM team_discussion WHERE thread=? ORDER BY at DESC,rowid DESC LIMIT 1').get(t)
 const notify=(t,text)=>send('paperclip',t,text).catch(()=>{})
 const valid=(d,u,l)=>{
  try{
   return approvedScope(d)&&d.guild===g&&d.parent===parent&&d.initiator===u&&owners.includes(u)&&
    d.local.ownerTools===true&&!d.local.githubReview&&l.ownerTools===true&&!l.githubReview&&l.network===true&&
    l.alias===d.local.alias&&l.pin===d.local.pin&&bind(l.alias,runtime.projectFile)===l.pin&&
    nativeOwner(d,l.role,runtime.ownerFile)&&!!config.bots[l.role]&&config.bots[l.role].enabled!==false
  }catch{return false}
 }
 async function add(m,old,l,models,mode){
  const t=m.channelId,u=m.author.id
  if(![t,m.id,u,old.message].every(snow)||m.guildId!==g||old.thread!==t||m.author.bot||m.webhookId||
     m.editedTimestamp||m.edited_timestamp||BigInt(m.id)<=BigInt(old.message)||!models[l.role])return false
  if(seen(m.id))return true
  const current=latest(t)
  if(current?.message!==old.message||current.state!=='running')return false
  const d=JSON.parse(current.payload)
  if(!valid(d,u,l))return false
  const role=l.role,choice=models[role],prior=d.models[role]
  // An explicit queue entry is a barrier. Preserve the user's order even if
  // the next message is addressed to the currently active role.
  const queued=db.prepare("SELECT 1 FROM team_steer WHERE thread=? AND state='queued'").get(t)
  const instant=role==='codex'&&role===d.local.role&&mode!=='排队'&&!queued&&!l.uploads?.length&&
    prior?.model===choice.model&&prior?.effort===choice.effort
  const payload=JSON.stringify({guild:g,parent,initiator:u,local:{...l,session:null},models:{[role]:choice}})
  if(db.prepare('INSERT OR IGNORE INTO team_steer VALUES (?,?,?,?,?)')
     .run(m.id,t,old.message,instant?'steer':'queued',payload).changes){
   await notify(t,instant?'已收到补充指令。优先追加到 Codex 当前轮，未投递则排队。':'已排队，第 '+db.prepare("select count(*) n from team_steer where thread=? and state='queued' and cast(message as integer)<=cast(? as integer)").get(t,m.id).n+' 位，当前轮成功后自动接续。发「撤回排队」取消最后一条未投递项。')
  }
  return true
 }
 function withdraw(m){
  const row=latest(m.channelId)
  if(!row||!snow(m.id)||!snow(m.author.id))return false
  const item=db.prepare("SELECT * FROM team_steer WHERE thread=? AND state='queued' AND cast(message as integer)<cast(? as integer) AND json_extract(payload,'$.initiator')=? ORDER BY cast(message as integer) DESC LIMIT 1").get(m.channelId,m.id,m.author.id)
  if(!item||!valid(JSON.parse(row.payload),m.author.id,JSON.parse(item.payload).local))return false
  return db.prepare("UPDATE team_steer SET state='withdrawn' WHERE message=? AND state='queued'").run(item.message).changes===1
 }
 function cancel(id,scope){
  if(!snow(id))return
  db.prepare(`UPDATE team_steer SET state='stopped' WHERE (?='*' OR thread=?) AND state IN ${waiting}
      AND CAST(message AS INTEGER)<CAST(? AS INTEGER)`).run(scope,scope,id)
 }
 function drain(t){
  if(!snow(t)||db.isOpen===false)return
  const next=db.prepare(`SELECT * FROM team_steer WHERE thread=? AND state IN ${waiting} ORDER BY CAST(message AS INTEGER) LIMIT 1`).get(t)
  if(!next)return
  const row=latest(t)
  if(row?.state==='running'||row?.state==='pending')return
  const origin=db.prepare('SELECT * FROM team_discussion WHERE message=? AND thread=?').get(next.origin,t)
  const data=JSON.parse(next.payload),{local,initiator}=data
  const home=locate(db,data,local)
  if(next.state==='offered'||row?.state!=='done'||origin?.state!=='done'||home?.thread!==t||home.busy||
     !valid(JSON.parse(row.payload),initiator,local)||!valid(JSON.parse(origin.payload),initiator,local)||
     !snow(row.message)||BigInt(row.message)>=BigInt(next.message)){
   db.prepare(`UPDATE team_steer SET state='attention' WHERE thread=? AND state IN ${waiting}`).run(t)
   void notify(t,'上轮未正常结束、项目授权变化或插话回执不明，队列已暂停，未重复执行。请核对后重新发送。')
   return
  }
  local.session=home.sessions?.[local.role]??null
  Object.assign(data,{roles:[local.role],text:local.prompt,plan:{version:1,proposal:'排队续聊 · '+local.alias+'\n'+local.prompt},
    answers:{},sent:{},receipts:{},fail:{},issues:{},projectContext:home.context,sourceChannel:t})
  const at=Math.max(Date.now(),row.at)
  db.exec('BEGIN IMMEDIATE')
  try{
   const advanced=db.prepare("UPDATE team_steer SET state='dispatched' WHERE message=? AND state IN ('steer','queued')").run(next.message)
   if(!advanced.changes){db.exec('ROLLBACK');return}
   db.prepare("INSERT INTO team_discussion(message,thread,payload,state,at) VALUES(?,?,?,'running',?)")
    .run(next.message,t,JSON.stringify(data),at)
   db.exec('COMMIT')
  }catch(e){db.exec('ROLLBACK');throw e}
  schedule({thread:t,message:next.message,state:'running',data,at})
 }
 function recover(){
  for(const {thread} of db.prepare(`SELECT DISTINCT thread FROM team_steer WHERE state IN ${waiting}`).all())drain(thread)
 }
 return {seen,add,drain,cancel,recover,withdraw}
}
