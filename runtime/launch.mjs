import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
export async function launch(input,{post,stopped}) {
 const path=fileURLToPath(new URL(input.op==='workspace'?'./workspace.py':input.op?'./repoexec.py':'./execute.py',import.meta.url))
 if(stopped())throw Error('stopped')
 const child=spawn('/opt/homebrew/bin/python3',['-B',path],{detached:true,env:{PATH:'/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME,PDT_CODEX_BIN:process.env.PDT_CODEX_BIN,PDT_AGY_BIN:process.env.PDT_AGY_BIN,LANG:'en_US.UTF-8'},stdio:['pipe','pipe','ignore'],timeout:input.models?2700000:1500000})
 const exit=new Promise(resolve=>{child.on('error',()=>resolve(-1));child.on('close',resolve)})
 child.stdin.on('error',()=>{})
 const kill=()=>{if(child.pid)try{process.kill(-child.pid,"SIGTERM")}catch{}};const timer=setInterval(()=>{if(stopped())kill()},500)
 let result,seq=0
 try{
  const lines=createInterface({input:child.stdout})
  child.stdin.end(JSON.stringify(input))
  for await(const line of lines){
   if(stopped()||result||line.length>64000)throw Error('bad_stream')
   const event=JSON.parse(line)
   if(typeof event.ok==='boolean'){result=event;continue}
   if(![input.developer,input.tester].includes(event.role)||typeof event.text!=='string'||++seq>40)throw Error('bad_event')
   await post(event.role,'dev'+seq+':'+event.role,event.text.slice(0,1500))
  }
  if(await exit!==0||!result)return {ok:false}
  return result
 }finally{clearInterval(timer);if(child.exitCode===null)kill()}
}
