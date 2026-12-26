import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'

// One outstanding decision per child. Never send a late answer to the next tool.
async function decide(permission,request,lifetime){
 if(typeof permission!=='function'||lifetime.aborted)return false
 const signal=AbortSignal.any([lifetime,AbortSignal.timeout(180000)])
 const aborted=new Promise(resolve=>signal.addEventListener('abort',()=>resolve(false),{once:true}))
 try{
  const value=await Promise.race([permission(request,signal),aborted])
  return value===true&&!signal.aborted
 }catch{return false}
}
export async function launch(input,{post,stopped,permission,desktop,question,reviewBatch}) {
 const local=input.op==='workspace'
 const piReview=input.op==='review-local'&&input.multi===true&&input.role==='qwen'&&input.developer==='qwen'
 if(piReview&&typeof reviewBatch!=='function')throw Error('missing_reviewer')
 // Multi-project jobs use the one-shot JSON protocol, but like native turns
 // they can start test runners and Git children that outlive the supervisor.
 const managed=local||input.multi===true
 const path=fileURLToPath(new URL(local?'./workspace.py':input.op?'./repoexec.py':'./execute.py',import.meta.url))
 if(stopped())throw Error('stopped')
 // The owner client enforces idle + total limits. Leave room for handoff.
 const timeout=['review-local','qwen-finish'].includes(input.op)?6*3600000:local&&input.local?.ownerTools===true?6*3600000+180000:input.multi&&input.op==='suite'?Math.min(6*3600000,60000+1800000*((input.commands?.length||1)+(input.native?.length||0)+1)):local&&input.local?.githubReview?6*3600000:input.models?2700000:1500000
 const child=spawn('/opt/homebrew/bin/python3',['-B',path,...(piReview?['--review-stream']:[])],{detached:true,env:{PATH:'/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,PDT_CODEX_BIN:process.env.PDT_CODEX_BIN,PDT_AGY_BIN:process.env.PDT_AGY_BIN,LANG:'en_US.UTF-8'},stdio:['pipe','pipe','ignore'],timeout:managed?0:timeout})
 const lifetime=new AbortController()
 const exit=new Promise(resolve=>{child.on('error',()=>resolve(-1));child.on('close',resolve)})
 child.stdin.on('error',()=>{})
 const kill=()=>{
  if(managed&&lifetime.signal.aborted)return
  lifetime.abort()
  if(child.pid)try{process.kill(-child.pid,managed?'SIGKILL':'SIGTERM')}catch{}
 }
 if(managed)child.once('exit',kill)
 const limit=managed?setTimeout(kill,timeout):null
 const timer=setInterval(()=>{if(stopped())kill()},500)
 let result,seq=0
 const seen=new Set()
 try{
  const lines=createInterface({input:child.stdout})
  if(local||piReview)child.stdin.write(JSON.stringify(input)+'\n')
  else child.stdin.end(JSON.stringify(input))
  for await(const line of lines){
   if(stopped()||result||line.length>(local||input.op==='review-local'?1048576:64000))throw Error('bad_stream')
   const event=JSON.parse(line)
   if(typeof event.ok==='boolean'){result=event;continue}
   if(piReview&&event.review){
    const {id,prompt}=event.review
    if(event.role!=='qwen'||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||seen.has(id)||
       typeof prompt!=='string'||!prompt.trim()||prompt.length>48000)throw Error('bad_batch')
    seen.add(id)
    const answer=await reviewBatch(prompt,lifetime.signal)
    if(stopped()||lifetime.signal.aborted||!child.stdin.writable||typeof answer!=='string'||
       !answer.trim()||answer.length>16000)throw Error('incomplete')
    child.stdin.write(JSON.stringify({id,answer})+'\n')
    continue
   }
   if(local&&event.desktop){
    const {sid,marker}=event.desktop
    if(input.local.ownerTools!==true||input.local.role!=='antigravity'||event.role!==input.local.role||
       !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sid)||!/^PDT24-[a-f0-9]{32}$/.test(marker)||
       !desktop?.({sid,marker})||stopped())throw Error('desktop_registration')
    child.stdin.write(JSON.stringify({registered:marker})+'\n')
    continue
   }
   if(local&&event.question){
    const {id,...request}=event.question
    if(input.local.ownerTools!==true||event.role!=='codex'||event.role!==input.local.role||
      event.role!==input.developer||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||seen.has(id))
     throw Error('bad_question')
    seen.add(id)
    const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(600000)])
    const aborted=new Promise(resolve=>signal.addEventListener('abort',()=>resolve(null),{once:true}))
    let answer=null
    try{answer=await Promise.race([question?.(request,signal),aborted])??null}catch{}
    if(stopped()||lifetime.signal.aborted||!child.stdin.writable)throw Error('stopped')
    child.stdin.write(JSON.stringify({id,answer:signal.aborted?null:answer})+'\n')
    continue
   }
   if(local&&event.permission){
    const {id,kind,detail}=event.permission
    if(event.role!==input.local.role||event.role!==input.developer||
       typeof id!=='string'||!/^[0-9a-f]{32}$/.test(id)||seen.has(id)||
       typeof kind!=='string'||!kind.trim()||kind.length>48||
       typeof detail!=='string'||!detail.trim()||detail.length>1200)throw Error('bad_permission')
    seen.add(id)
    const allow=await decide(permission,{kind,detail},lifetime.signal)
    if(stopped()||lifetime.signal.aborted||!child.stdin.writable)throw Error('stopped')
    child.stdin.write(JSON.stringify({id,allow})+'\n')
    continue
   }
   if(!(local?event.role===input.local.role:[input.developer,input.tester].includes(event.role))||typeof event.text!=='string'||++seq>(local||input.op==='review-local'?210:40))throw Error('bad_event')
   await post(event.role,'dev'+seq+':'+event.role,event.text.slice(0,1500))
  }
  if(await exit!==0||!result)return {ok:false}
  return result
 }finally{
  clearInterval(timer)
  clearTimeout(limit)
  if(child.exitCode===null||managed)kill()
 }
}
