// Private fd 3 connects a single dispatch to its existing team_discussion row.
// The provider's stdout, command output and message text cannot acknowledge Stop.
const receipts={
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
