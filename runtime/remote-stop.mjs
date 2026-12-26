// Private fd 3 connects a single dispatch to its existing team_discussion row.
// The provider's stdout, command output and message text cannot acknowledge Stop.
const receipts={
 grok:'Paperclip 已停止本轮 Grok 授权，无法确认 Grok 云电脑已停止。若显示需恢复，请先检查 Grok 任务，再解除恢复挂起并重新验证连接。',
 paperclip:'Paperclip 已确认本轮运行结束，云电脑内独立启动的进程仍需另行核实。',
 worker:'主服务器已确认本轮 OpenClaw 临时服务停止。',
 pending:'已提交远端取消请求，未收到完整停止回执，远端可能仍在运行。',
 unknown:'已停止本地跟进，未能确认远端停止，远端可能仍在运行。'
}

export function watchRemote(child,stopped,notify,{interval=300,timeout=45000}={}){
 const fd=child.stdio[3]
 let sent=false,closed=false,deadline,body=''
 const finish=()=>{
  if(closed)return
  closed=true
  clearInterval(timer)
  clearTimeout(deadline)
  if(sent)Promise.resolve().then(()=>notify?.(Object.hasOwn(receipts,body)?receipts[body]:receipts.unknown)).catch(()=>{})
 }
 fd.on('error',()=>{})
 fd.on('data',chunk=>{if(sent&&body.length<40)body+=chunk.toString('ascii')})
 const timer=setInterval(()=>{
  if(sent||closed)return
  try{if(!stopped?.())return}catch{return}
  sent=true
  fd.write('S')
  deadline=setTimeout(()=>{
   body='unknown'
   finish()
   child.kill('SIGKILL')
  },timeout)
 },interval)
 child.once('close',finish)
}

// The native Grok Stop route requires an operator session. Keep that session
// inside the installed operator module and never fall back to an agent-wide stop.
export async function stopGrok({company,agent,binding,issue,run,user},operator){
 const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
 if(![company,agent,binding,issue,run].every(id=>typeof id==='string'&&uuid.test(id))||!user)return 'unknown'
 await operator.login()
 const get=async path=>(await operator.call(path)).value
 if((await get('/auth/get-session')).user.id!==user)return 'unknown'
 const path='/companies/'+company+'/agents/'+agent+'/grok-binding'
 const state=await get(path)
 const b=state.binding
 if(b?.id!==binding||b.companyId!==company||b.agentId!==agent||b.providerKind!=='grok_bot')return 'unknown'
 // A queued run may not yet have a claim. A stale request cannot fence a
 // successor, even when the assignment changes after this read.
 if(b.assignment?.runId===run&&state.currentTask?.id!==issue)return 'unknown'
 const {value}=await operator.call(path+'/stop','POST',{expectedRunId:run})
 return value?.stopped===true&&value.remoteTerminationConfirmed===false?'grok':'unknown'
}
