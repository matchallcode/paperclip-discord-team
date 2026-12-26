// The provider owns the task. A local poll window is not the task's lifetime.
// Persist the dispatch boundary before starting a child, even if it crashes
// before the first receipt. Every subsequent attempt must be a lookup.
export const remoteRole=r=>['muse','dot','dot2','grok'].includes(r)
const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
const pending=/^(?:muse|dot2?|grok)_pending_timeout$/
const transient=/^(?:(?:muse|dot2?|grok)_)?(?:timeout|http_5\d\d|http_429|unavailable)$/
export const recoverable=error=>pending.test(error)||transient.test(error)||/^(?:muse|dot2?|grok)_result_missing$/.test(error)
export function restoreCalls(d,session){
 const a=d.adaptive
 for(const j of a?.jobs||[]){
  if(!remoteRole(j.role)||!a.calls?.[j.key]||d.sent?.[j.key]||d.answers?.[j.key])continue
  const issueId=d.issues?.[j.key]
  ;(d.remoteCalls??={})[session(j.key)]??={role:j.role,startedAt:a.calls[j.key],active:true,
    ...(uuid(issueId)?{issueId}:{})}
 }
}

export async function followRemote({d,role,sid,recover,call,save,stopped,progress}){
 const calls=d.remoteCalls??={}
 const prior=calls[sid]
 if(prior&&(prior.role!==role||prior.issueId!==undefined&&!uuid(prior.issueId)))return {error:'remote_scope'}
 const state=calls[sid]??={role,startedAt:Date.now(),recoveries:0}
 const onIssue=value=>{
  if(!uuid(value)||state.issueId&&state.issueId!==value)throw Error('remote_scope')
  if(!state.issueId){state.issueId=value;save()}
 }
 onIssue.progressState=state.progressState
 onIssue.checkpoint=value=>{
  if(stopped()||!state.issueId)return
  const before=state.progressState
  if(value.remaining<(before?.remaining??80)||value.seen.some(k=>
    !['slow_worker','timeout','retry'].includes(k)&&!before?.seen.includes(k)))state.lastProgressAt=Date.now()
  state.progressState=onIssue.progressState=value
  save()
 }
 let lookup=!!prior||recover,failures=0,rapid=0
 for(;;){
  if(stopped())return {error:'stopped'}
  state.active=true
  if(lookup)state.recoveries=(state.recoveries||0)+1
  save()
  const attemptAt=Date.now()
  let result
  try{result=await call(lookup,lookup?state.issueId:undefined,onIssue)}
  catch{result={error:'unavailable'}}
  if(stopped())return {error:'stopped'}
  if(result?.issueId!=null){
   try{onIssue(result.issueId)}catch{result={error:'remote_scope'}}
  }
  const waiting=pending.test(result?.error)
  if(waiting)failures=0
  else if(!transient.test(result?.error)||++failures>3){
   state.active=false
   save()
   return state.issueId?{...result,issueId:state.issueId}:result
  }
  // A normal timeout follows a full 20-minute poll. Network/child errors
  // receive bounded backoff; never place another order to resolve ambiguity.
  if(!lookup&&!state.progressState?.seen.includes('timeout'))progress('等待远端结果，继续跟踪原工单，可发送「状态」或「停止」')
  lookup=true
  // Defend against an adapter repeatedly returning an immediate timeout.
  rapid=waiting&&Date.now()-attemptAt<1000?rapid+1:0
  if(!waiting||rapid>2){
   const steps=waiting?120:4*2**(failures-1)
   for(let i=0;i<steps&&!stopped();i++)await new Promise(resolve=>setTimeout(resolve,250))
   if(stopped()&&state.issueId){
    // The previous child has exited. Reconnect read-only for its stop receipt.
    try{await call(true,state.issueId,onIssue)}catch{}
    return {error:'stopped'}
   }
  }
 }
}
