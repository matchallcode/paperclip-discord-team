import {randomUUID,createHash} from 'node:crypto'
import {redactText} from './build/redaction.js'
import {remoteRole} from './remote-follow.mjs'

// No prompts, hidden reasoning, tool payloads or console output in the timeline.
export function timeline(discord,role,thread,name,stopped,{saved,commit}={}){
 let mid,seq=0,last=0,timer,queue=Promise.resolve()
 const rolling=remoteRole(role)
 if(rolling&&saved?.thread===thread&&saved.role===role&&/^\d{17,20}$/.test(saved.mid)&&
    Number.isSafeInteger(saved.seq)&&Number.isSafeInteger(saved.start)&&Array.isArray(saved.lines)&&
    saved.lines.length<=14&&saved.lines.every(s=>typeof s==='string'&&s.length<140&&!/[\r\n`@<>]/.test(s)&&!redactText(s).redacted)){
  mid=saved.mid
  seq=saved.seq
 }
 const lines=mid?[...saved.lines]:[],start=mid?saved.start:Math.floor(Date.now()/1000)
 return (label,final=false)=>{
  queue=queue.then(()=>push(label,final))
  return queue
 }
 function checkpoint(){
  if(rolling&&mid&&!stopped())commit?.({role,thread,mid,seq,start,lines:[...lines]})
 }
 async function push(label,final){
  if(!label||label.length>110||redactText(label).redacted||/[\r\n`@<>]/.test(label))return
  lines.push(++seq+' · '+label)
  if(rolling&&lines.length>14)lines.shift()
  const full=!rolling&&lines.length>=14
  clearTimeout(timer)
  if(stopped()&&!final)return
  const delay=1300-(Date.now()-last)
  if(!final&&!full&&delay>0){
   // The upstream cursor can already be durable while Discord edits are
   // debounced. Recover that label too, even when the process stops here.
   try{checkpoint()}catch{}
   const expected=seq
   timer=setTimeout(()=>{
    queue=queue.then(()=>expected===seq&&!stopped()?flush(false,false):undefined)
   },delay).unref()
   return
  }
  await flush(final,full)
 }
 async function flush(final,full){
  last=Date.now()
  const age=rolling&&!final?' · <t:'+start+':R> 开始':''
  const content='**'+name+' · '+(final||full?'执行记录':'实时进度')+'**'+age+'\n'+lines.join('\n')
  try{
   if(mid)await discord.editMessage(role,thread,mid,{content})
   else if(!stopped())mid=(await discord.postMessage(role,thread,{content})).id
   checkpoint()
  }catch{} // Progress is best-effort and cannot authorize or retry work.
  if(full){mid=undefined;last=0;lines.length=0}
 }
}

export function commandCards(discord){
 const pending=new Map()
 async function handle(ix){
  if(ix.receivedByBot!=='paperclip')return
  const [, ,action,key]=ix.customId.split(':')
  const entry=pending.get(key)
  let ok=false
  if(entry&&['once','deny'].includes(action)&&ix.customId==='team:cmd:'+action+':'+key&&
     entry.card===ix.messageId&&ix.channelId===entry.thread&&entry.guild===ix.guildId&&
     ix.userId===entry.owner&&Date.now()<entry.expiry&&entry.valid()){
   ok=entry.finish(action==='once',action==='once'?'已允许一次':'已拒绝')
  }
  await discord.respondToInteraction('paperclip',ix.interactionId,ix.interactionToken,
    {content:ok?'已记录本次选择。':'审批已失效或无权操作。',ephemeral:true}).catch(()=>{})
 }
 async function ask({thread,guild,owner,alias,name,valid,record},{kind,detail},signal){
  if(!['command','edit'].includes(kind)||typeof detail!=='string'||!detail.trim()||detail.length>1200||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|```|\/Users\/|(?:password|api[_-]?key|secret|token|authorization)\s*[=: ]/iu.test(detail)||
    redactText(detail).redacted||signal?.aborted||!valid())return false
  const key=randomUUID(),expiry=Date.now()+165000
  const digest=createHash('sha256').update(detail).digest('hex')
  const body=name+' · '+alias+' · '+digest.slice(0,12)+'\n```\n'+detail+'\n```'
  const card=(await discord.postMessage('paperclip',thread,{content:(kind==='edit'?'**文件审批**':'**命令审批**')+' · 仅本次 · <t:'+Math.floor(expiry/1000)+':R> 失效\n'+body,
   components:[{type:1,components:['仅允许这一次','拒绝'].map((label,i)=>({type:2,style:i?4:3,label,custom_id:'team:cmd:'+(i?'deny':'once')+':'+key}))}]})).id
  if(!card)return false
  return new Promise(resolve=>{
   const cancel=()=>finish(false,'已失效')
   const timer=setTimeout(cancel,Math.max(1,expiry-Date.now()))
   function finish(allowed,status){
    if(!pending.delete(key))return false
    signal?.removeEventListener('abort',cancel)
    clearTimeout(timer)
    try{record({card,kind,digest,status,at:Date.now()})}catch{allowed=false;status='记录失败，已拒绝'}
    resolve(allowed)
    discord.editMessage('paperclip',thread,card,{content:status+'\n'+body,components:[]}).catch(()=>{})
    return true
   }
   pending.set(key,{card,thread,guild,owner,expiry,valid,finish})
   signal?.addEventListener('abort',cancel,{once:true})
   if(signal?.aborted||!valid()||Date.now()>=expiry)cancel()
  })
 }
 return {ask,handle}
}

// Only map fixed SDK event codes. Never use model text or raw metadata as progress.
const clawLabels=Object.freeze({
 review_verified:'已校验审查回执',queued:'任务已入队',dequeued:'已从队列取出',runner_entered:'进入执行器',workspace:'准备工作区',
 runtime_plugins:'准备运行时插件',before_agent_reply:'准备成员回复',model_resolution:'解析模型配置',
 auth:'检查模型认证',context_engine:'初始化上下文引擎',attempt_dispatch:'分派本次请求',
 context_assembled:'已组装上下文',turn_accepted:'已接收本轮请求',process_spawned:'已启动执行进程',
 tool_execution_started:'开始执行工具',assistant_output_started:'开始生成回复',model_call_started:'进入模型调用',
 idle:'会话空闲',processing:'会话处理中',waiting:'会话等待中',tool_error:'工具执行出错',tool_blocked:'工具被拦截',
 isolated:'已校验隔离工作区',listening:'已订阅原生传输事件',started:'OpenClaw 已启动任务',model:'已发起模型端点请求',reply:'已收到模型端点响应头',
 tool_start:'工具调用开始',tool_end:'工具调用结束',retry:'再次请求模型端点',
 compaction:'正在压缩上下文',completed:'模型端点响应传输结束',failed:'模型端点传输失败'
})
const remoteLabels=Object.freeze({
 slow_worker:'已等候两分钟，继续核验原任务。请检查接收器，无需重复派单。',
 binding_verified:'已校验远端绑定',issue_bound:'已关联远端任务',run_queued:'远端运行已排队',
 run_running:'远端运行中',session_started:'远端会话已启动',provider_dispatch:'已请求远端分派',
 provider_settled:'远端操作已结束',turn_started:'远端回合开始',turn_completed:'远端回合结束',
 tool_report:'调用 report_progress',tool_finish:'调用 paperclip_finish',tool_input:'已收到工具调用事件',
 result_proposed:'已提交候选结果',result_accepted:'上游已接受结果',run_terminal:'远端运行已结束',
 share_pending:'已收到共享评论，等待正式完成',run_succeeded:'已核验远端运行成功',share_verified:'已校验共享回复',
 retry:'远端查询暂时失败，稍后重试',blocked:'任务已阻塞或取消',timeout:'仍在跟踪同一工单，可发送「状态」或「停止」'
})
const issueId=id=>typeof id==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
function validProgressState(s){
 const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=80
 return s&&typeof s==='object'&&Object.keys(s).length===4&&
  count(s.tools)&&count(s.remaining)&&s.tools+s.remaining<=80&&
  Array.isArray(s.seen)&&s.seen.length<=20&&s.seen.every(k=>typeof k==='string'&&Object.hasOwn(remoteLabels,k))&&
  s.cursors&&typeof s.cursors==='object'&&!Array.isArray(s.cursors)&&Object.keys(s.cursors).length<=8&&
  Object.entries(s.cursors).every(([id,n])=>issueId(id)&&(n===null||Number.isSafeInteger(n)&&n>=0))
}
export function clawStream(progress,role='claw',onIssue){
 const remote=remoteRole(role)
 if(!remote&&role!=='claw')throw Error('invalid_role')
 const labels=remote?remoteLabels:clawLabels
 let pending
 let buffer='',total=0,result,queue=Promise.resolve(),steps=0
 function line(text){
  if(!text.trim())return
  const data=JSON.parse(text)
  if(result||!data||Array.isArray(data)||typeof data!=='object')throw Error('invalid_stream')
  if(remote&&data.pending===true){
   if(pending||Object.keys(data).length!==2||!issueId(data.issueId))throw Error('invalid_pending')
   pending=data.issueId
   onIssue?.(pending)
   return
  }
  if(remote&&Object.hasOwn(data,'progressState')){
   if(!pending||Object.keys(data).length!==1||!validProgressState(data.progressState))throw Error('invalid_checkpoint')
   onIssue?.checkpoint?.(data.progressState)
   return
  }
  if(Object.hasOwn(data,'progress')){
   let label
   if(remote&&data.progress==='tool_count'){
    if(Object.keys(data).length!==2||!Number.isSafeInteger(data.count)||data.count<1||data.count>80)return
    label='已观测工具调用 '+data.count+' 次'
   }else if(!remote&&data.progress==='usage'){
    if(Object.keys(data).length!==5||![data.input,data.output,data.turns,data.bridgeCalls].every(n=>Number.isSafeInteger(n)&&n>=0&&n<1e9))return
    label='模型回复 '+data.turns+' 轮 · 输入 '+data.input+' / 输出 '+data.output+' token · 桥接调用 '+data.bridgeCalls
   }else{
    if(typeof data.progress!=='string'||!Object.hasOwn(labels,data.progress)||Object.keys(data).length!==1)return
    label=labels[data.progress]
   }
   if(++steps<=120)queue=queue.then(()=>progress?.(label)).catch(()=>{})
   return
  }
  if(remote&&(Object.hasOwn(data,'issueId')||pending&&Object.hasOwn(data,'answer'))&&
     (!issueId(data.issueId)||pending&&pending!==data.issueId))throw Error('invalid_issue')
  if(typeof data.answer==='string')result={answer:data.answer}
  else if(typeof data.error==='string'&&/^[a-z_]{1,64}$/.test(data.error))result={error:data.error}
  else if(remote&&typeof data.error==='string'&&data.error.startsWith((role==='dot2'?'dot':role)+'_')){
   if(/^(?:dot|muse|grok)_http_[1-5]\d\d$/.test(data.error))result={error:data.error}
   else if(/^(?:dot|muse|grok)_(?:TimeoutError|URLError|ConnectionError|ConnectionResetError)$/.test(data.error))
    result={error:data.error.split('_')[0]+(data.error.endsWith('_TimeoutError')?'_timeout':'_unavailable')}
   else throw Error('invalid_result')
  }
  else throw Error('invalid_result')
  if(remote&&(data.issueId||pending))result.issueId=data.issueId||pending
 }
 return {
  write(chunk){
   total+=chunk.length
   if(total>100000)throw Error('oversized_stream')
   const parts=(buffer+chunk).split('\n')
   buffer=parts.pop()
   for(const part of parts)line(part)
  },
  async finish(){
   line(buffer)
   await queue
   return result||{error:'unavailable'}
  }
 }
}
