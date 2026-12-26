// Use the existing discussion ledger. A project identity includes its directory
// binding and initiating owner. Never recycle a task ID, vote or approval.
import {redactText} from './build/redaction.js'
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
  if(d.local&&row.state==='done'&&r?.session&&!d.local.githubReview&&!sessions[d.local.role])
    sessions[d.local.role]=r.session
  const pr=Number.isSafeInteger(r?.number)?' PR #'+r.number:''
  const head=/^[0-9a-f]{40}$/.test(r?.head)?' '+r.head.slice(0,12):''
  const note=(d.merge?.status==='merged'?'已合并':d.merge?.status==='pending'?'等待合并确认':row.state)+pr+head
  history.push([note,d.text?.slice(0,170),d.plan?.proposal?.slice(0,90),d.ci?.summary?.slice(0,80),d.adaptive?.reason].filter(Boolean).join(' · '))
 }
 const context=redactText(history.slice(0,4).reverse().join('\n')).text.slice(-1100)
 return {thread,context,sessions,busy:recent.some(x=>['pending','running'].includes(x.state))}
}
