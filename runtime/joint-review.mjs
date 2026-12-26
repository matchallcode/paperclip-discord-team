// One GitHub snapshot, independent reviewers. Never send a local report or
// native history to another provider. A review receipt isn't a merge vote.
import {prLookup,contextualPR} from './pr-lookup.mjs'
import {grokContext} from './grok-context.mjs'
import {redactText} from './build/redaction.js'

export function reviewRef(text,aliases,current){
 const request=text.replace(/^(?:请)?(?:一起|共同|分别|独立|联合|并行)+\s*/u,'')
 return prLookup(request,aliases)??contextualPR(request,current)
}

const same=(a,b)=>b?.ok===true&&['repo','number','base','head','count'].every(k=>a[k]===b[k])
export async function jointReview({d,notify,stopped,session,post,invoke,save,ops,valid,enqueue,progress}){
 const c=d.projectConsult,{alias,pin}=d.target
 const lookup=reviewRef(d.text,[alias],alias)
 const check=()=>!stopped()&&valid()&&lookup&&lookup.alias===alias&&c.lookup.alias===alias&&
  lookup.number===c.lookup.number&&d.roles.length>=2&&new Set(d.roles).size===d.roles.length
 if(!check())throw Error('scope')
 const input={alias,pin,multi:true}
 const readPin=number=>ops({...input,op:'review-pin',number},{stopped})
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
    if(!['codex','antigravity'].includes(role))throw Error('unapproved')
    const result=await enqueue('agent:'+role,()=>{
     if(!check())throw Error('changed')
     return ops({...input,op:'review-local',number,role,developer:role,expected,choice:d.models?.[role]??{}},
      {stopped,post:(_,__,label)=>progress(role,label)})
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
 await Promise.allSettled(d.roles.map(review))
 if(!check()||!same(expected,await readPin(number))||!check())throw Error('revision')
 const missing=d.roles.filter(r=>!d.sent['review:'+r])
 if(missing.length){
  await notify('审查未完成 · 缺少 '+missing.join('、')+' 的有效回执。请检查权限、材料大小或运行状态。已送达的意见仅对应上述版本。')
  return false
 }
 await notify('**审查收齐 '+d.roles.length+'/'+d.roles.length+'** · '+title+'\n已复核基线与提交版本。请查看各成员报告中的问题和测试建议。收齐不代表批准合并。')
 return true
}
