import {diagnoseFailure} from './recovery-advice.mjs'
import {holdMerge} from './task-policy.mjs'
import {projects} from './workspace.mjs'
import {checkCI} from './ci-watch.mjs'
import {finalReport} from './progress-card.mjs'

export function policyFor(target,file=new URL('./team-projects.json',import.meta.url)){
 try{
  const profile=projects(file)[target.alias]
  if(!profile||profile.autonomy!=='until-merge'||!profile.repo)return
  return {enabled:true,alias:target.alias,pin:target.pin,repo:profile.repo,commands:profile.commands,native:profile.native??[],...(profile.agentMerge===true?{agentMerge:true}:{})}
 }catch{return}
}
export function authorized(d,file){
 const p=d.autonomy,r=d.repo
 return !!(p?.enabled&&r?.multi&&r.github&&p.repo===r.repo&&p.alias===r.alias&&p.pin===r.pin&&
   JSON.stringify(p.commands)===JSON.stringify(r.commands)&&JSON.stringify(p.native)===JSON.stringify(r.native)&&
   JSON.stringify(p)===JSON.stringify(policyFor(r,file)))
}
export async function report(d,message,notify){
 const pages=[]
 let page=''
 for(const line of finalReport(d,message).split('\n')){
  const parts=line.match(/.{1,850}/gu)||['']
  for(const s of parts){
   if(page.length+s.length>1840){pages.push(page);page=''}
   page+=s+'\n'
  }
 }
 if(page)pages.push(page)
 for(const [i,p] of pages.entries())await notify('**交付报告 '+(i+1)+'/'+pages.length+'**\n'+p)
}
export async function supervise({advisor,d,message,run,save,valid,stopped=()=>!valid(),card,notify,check=checkCI,sleep=ms=>new Promise(r=>setTimeout(r,ms))}){
 const g=d.development
 let result=g.result
 for(;;){
  if(!valid())return
  if(!result||g.repairCI){
   const failure=g.repairCI
   const handled=failure&&d.moduleReview?.repairHistory?.some(x=>x.feedback?.head===failure.head)
   result=await run(handled?undefined:failure)
   if(!result||!valid())return
   if(!result.ok||!Number.isSafeInteger(result.number)||result.url!=='https://github.com/'+d.repo.repo+'/pull/'+result.number||
      !/^[a-f0-9]{40}$/.test(result.head)||failure&&(result.head===failure.head||result.number!==g.result.number))throw Error('bad_pr')
   g.result=result;delete g.repairCI;g.status='passed'
   d.ci={started:Date.now(),head:result.head};save()
  }
  if(d.ci?.head!==result.head)throw Error('ci_head')
  const ci=d.ci
  const status=await check(d.repo.repo,result.number,result.head,ci,{save,valid})
  if(!valid())return
  ci.summary=status.summary;ci.status=status.status;save()
  await card('GitHub CI · '+status.status)
  if(!valid())return
  if(status.status==='passed'){
   await report(d,message,notify)
   if(!valid())return
   await card(d.autonomy?.agentMerge?'已交付 · 复核合并条件':'已交付 · 等待本人合并')
   return valid()?result:undefined
  }
  if(['failed','blocked'].includes(status.status)||status.summary?.startsWith('已请求重跑失败任务')){
   const action=status.status==='pending'?'等待 GitHub 既有重跑回执':status.status==='failed'&&(g.ciRepairs||0)<2?'在原预算内返修并重新互审、测试':'暂停，核对原提交与 CI'
   await diagnoseFailure({d,advisor,save,stopped:()=>!valid(),notify},'ci:'+status.status+':'+result.head.slice(0,12),status.summary,action)
   if(!valid())return
  }
  if(status.status==='failed'&&(g.ciRepairs||0)<2){
   g.ciRepairs=(g.ciRepairs||0)+1
   g.repairCI={head:result.head,summary:status.summary}
   ;(g.ciHistory??=[]).push(ci)
   save()
   await card('CI 返修 · '+g.ciRepairs)
   continue
  }
  if(status.status!=='pending'||Date.now()-ci.started>3*3600000){
   await notify('CI 暂停 · '+result.url+' '+status.summary)
   await report(d,message,notify)
   return
  }
  // Release the thread promptly after a stop without increasing GitHub polling.
  for(let i=0;i<25&&!stopped();i++)await sleep(1000)
 }
}

// The vote belongs to reviewers, never forge an owner interaction.
export function agentApproval(d,file,now=Date.now()){
 const {development:g,ci,moduleReview:review,plan,autonomy}=d
 const result=g?.result, reviewers=plan?.reviewers
 return !!(autonomy?.agentMerge===true&&authorized(d,file)&&
   g?.authorization==='owner-project-policy'&&g.status==='passed'&&g.expires>now&&
   g.approvedBy===d.initiator&&result?.ok&&/^[a-f0-9]{40}$/.test(result.head)&&
   Number.isSafeInteger(result.number)&&result.number>0&&result.url==='https://github.com/'+d.repo.repo+'/pull/'+result.number&&
   ci?.status==='passed'&&ci.head===result.head&&review?.suite?.ok===true&&review.candidate?.digest&&review.suite.digest===review.candidate.digest&&
   Array.isArray(reviewers)&&reviewers.length&&reviewers.every(r=>['claw','muse','dot','dot2','grok'].includes(r)&&
   d.adaptive?.participants?.includes(r)&&review.decisions?.[r]==='PASS')&&
   !d.mergeHeld&&!holdMerge(d.text)&&!holdMerge(d.rawText))
}
