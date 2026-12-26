import {skipWired} from './task-policy.mjs'
// One GitHub snapshot, independent reviewers. Never send a local report or
// native history to another provider. A review receipt isn't a merge vote.
import {createHash} from 'node:crypto'
import {recoverRead,diagnosePR} from './recovery-advice.mjs'
import {prLookup,contextualPR} from './pr-lookup.mjs'
import {grokContext} from './grok-context.mjs'
import {redactText} from './build/redaction.js'

export function reviewRef(text,aliases,current){
 const request=text.replace(/^(?:请)?(?:一起|共同|分别|独立|联合|并行)+\s*/u,'')
 return prLookup(request,aliases)??contextualPR(request,current)
}

const same=(a,b)=>b?.ok===true&&['repo','number','base','head','count'].every(k=>a[k]===b[k])
// Advisory evidence is isolated from each reviewer's input, approvals and
// native history. An oversized snapshot goes straight to full native reviews.
async function preflight(advisor,alias,snap,title,check){
 const body=snap.preview
 if(snap.oversized||body?.length>33000)return '快照超过本地预审预算，交由原生审查分批核对。'
 if(!body?.trim()||redactText(body).redacted)return
 const digest=createHash('sha256').update(body).digest('hex').slice(0,12)
 const batches=[]
 for(let start=0;start<body.length;){
  let end=Math.min(start+11002,body.length)
  if(end<body.length&&/[\uDC00-\uDFFF]/.test(body[end]))end--
  batches.push(body.slice(start,end))
  start=end
 }
 const notes=[]
 for(const [i,batch] of batches.entries()){
  if(!check())return
  const label='第 '+(i+1)+'/'+batches.length+' 批'
  const result=await advisor.analyze('preflight',alias,title+' · '+label+' · 批次可能跨文件或续段。仅报告可验证的风险、相对位置和测试建议，控制在 180 字内，不摘录源码。\n'+batch)
  if(result?.source!=='local'||!result.text?.trim()||redactText(result.text).redacted)return
  const text=result.text.trim()
  notes.push(label+' · '+(text.length>420?text.slice(0,410)+'…（节选）':text))
 }
 return '快照 '+digest+' · 全部 '+batches.length+' 批已返回 · '+snap.withheld+' 个文件含脱敏或不可见内容。仅作线索，不计入审查回执。\n'+notes.join('\n')
}

export async function jointReview({d,advisor,notify,stopped,session,post,invoke,save,ops,valid,enqueue,progress,runQwen}){
 const c=d.projectConsult,{alias,pin}=d.target
 const lookup=reviewRef(d.text,[alias],alias)
 const check=()=>!stopped()&&valid()&&lookup&&lookup.alias===alias&&c.lookup.alias===alias&&
  lookup.number===c.lookup.number&&(d.roles.length>=2||d.roles[0]==='qwen')&&new Set(d.roles).size===d.roles.length
 if(!check())throw Error('scope')
 const input={alias,pin,multi:true}
 const readPin=(number,stage='pr-pin')=>recoverRead({d,advisor,notify,save,stopped:()=>!check(),stage,
  read:()=>ops({...input,op:'review-pin',number},{stopped})})
 const snap=await readPin(c.snapshot?.number??lookup.number)
 if(!check()||!snap?.ok||!Number.isSafeInteger(snap.number)||snap.number<=0||
    (lookup.number!==null&&snap.number!==lookup.number)||!Number.isSafeInteger(snap.count)||snap.count<1||
    !/^[\w.-]+\/[\w.-]+$/.test(snap.repo)||![snap.head,snap.base].every(s=>/^[a-f0-9]{40}$/.test(s))||
    (c.snapshot&&!same(c.snapshot,snap)))throw Error('revision')
 const {repo,number,base,head,count}=snap
 const expected=c.snapshot={repo,number,base,head,count}
 save()
 const title=repo+' PR #'+number+' · '+base.slice(0,12)+' → '+head.slice(0,12)+' · '+count+' 文件'
 await notify('**独立只读审查** '+title+'\n本机按固定提交读取差异和仓库上下文。'+
  (d.roles.includes('grok')?'Grok 只读取单独核准的完整文本差异。':'')+'各自回报，不自动合并。')
 async function preview(){
  if(!check())return
  if(!c.preflight){
   let note
   if(count>100)note='超过 100 个文件，交由原生审查分批核对。'
   else try{
    const data=await ops({...input,op:'review-pin',number,expected,preflight:true},{stopped})
    if(!check())return
    if(same(expected,data))note=await preflight(advisor,alias,data,title,check)
   }catch{ /* disclose unavailability without interrupting independent reviews */ }
   if(!check())return
   c.preflight=note||'本地预审未取得完整结果，原生审查继续。'
   save()
  }
  if(check())await notify('**本地预审** '+title+'\n'+c.preflight)
 }
 async function review(role){
  const key='review:'+role
  if(d.sent[key])return
  if(!check())throw Error('changed')
  if(!d.answers[key]){
   let answer,withheld=0
   if(role==='grok'){
    const brief=await grokContext({target:d.target,lookup:{alias,number},text:'审查 PR #'+number,stopped,
     onScope:scope=>{if(c.scope&&c.scope!==scope)throw Error('changed');c.scope=scope;save()}},
     async(...args)=>{
      const r=await ops(...args)
      if(!same(expected,r))throw Error('revision')
      return r
     })
    if(!check())throw Error('changed')
    const r=await invoke(role,'请按以下资料独立审查，不委派，不调用外部工具。\n'+brief,session(key))
    if(!r?.answer)throw Error('incomplete')
    answer=r.answer
    if(r.issueId)d.issues[key]=r.issueId
   }else{
    if(!['codex','antigravity','qwen'].includes(role))throw Error('unapproved')
    const result=await enqueue('agent:'+role,()=>{
     if(!check())throw Error('changed')
     // Only the snapshot from the pinned Python reader reaches Pi. A local
     // checkout or a previous conversation may target a different revision.
     const reviewBatch=role!=='qwen'?undefined:async(prompt,signal)=>{
      const cancelled=()=>{
       try{return signal.aborted||!check()}catch{return true}
      }
      if(cancelled()||skipWired(d.text)||redactText(prompt).redacted)throw Error('scope')
      const run=runQwen??(await import('./qwen-pi.mjs')).runQwen
      const result=await run({alias,pin,prompt,context:'[]',mode:'review',priority:2,snapshotOnly:true,
       stopped:cancelled,progress:label=>progress(role,label)})
      if(cancelled()||!result?.answer?.trim()||redactText(result.answer).redacted)throw Error('incomplete')
      return result.answer
     }
     return ops({...input,op:'review-local',number,role,developer:role,expected,choice:d.models?.[role]??{}},
      {stopped,reviewBatch,post:(_,__,label)=>progress(role,label)})
    })
    if(!result?.ok||result.head!==head||result.base!==base||result.count!==count)throw Error('incomplete')
    withheld=result.withheld??0
    answer=result.answer
   }
   if(!check()||typeof answer!=='string'||!answer.trim()||redactText(answer).redacted)throw Error('invalid')
   d.answers[key]='**'+title+'**\n'+(role==='grok'?'证据范围 · 完整文本差异与相邻行':'证据范围 · 全部文件及仓库关联上下文'+(withheld?'，其中 '+withheld+' 个文件含脱敏或不可见内容，未覆盖全部源码。':''))+'\n'+answer.trim()
   save()
  }
  if(!check())throw Error('changed')
  await post(role,key,d.answers[key])
 }
 // One local model slot. Keep its requests serial without delaying reviewers.
 async function advice(){
  if(d.roles.includes('qwen')||skipWired(d.text)||!advisor?.localEnabled?.())return
  try{await preview()}finally{
   if(check()&&advisor.readChecks===true)await diagnosePR({d,advisor,save,stopped:()=>!check(),notify,snap})
  }
 }
 await Promise.allSettled([...d.roles.map(review),advice()])
 if(!check()||!same(expected,await readPin(number,'pr-recheck'))||!check())throw Error('revision')
 const missing=d.roles.filter(r=>!d.sent['review:'+r])
 if(missing.length){
  await notify('审查未完成 · 缺少 '+missing.join('、')+' 的有效回执。请检查权限、材料大小或运行状态。已送达的意见仅对应上述版本。')
  return false
 }
 await notify('**审查收齐 '+d.roles.length+'/'+d.roles.length+'** · '+title+'\n已复核基线与提交版本。请查看各成员报告中的问题和测试建议。收齐不代表批准合并。')
 return true
}
