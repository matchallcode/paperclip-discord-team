import {lstatSync} from 'node:fs'
import {request as httpRequest} from 'node:http'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {projects} from './workspace.mjs'
import {createProvider} from './coordinator-api.mjs'
const run=promisify(execFile)
async function secret(name){
 const {stdout}=await run('/usr/bin/security',['find-generic-password','-a','coordinator',
  '-s','local.matchall.discordlab.'+name,'-w'],{timeout:4000,maxBuffer:2048})
 return stdout.trim()
}

// Never send prompts through a system proxy or fall back to Wi-Fi.
function wiredFetch(url,opts){
 if(!url.startsWith('http://10.10.10.2:'))return fetch(url,opts)
 return new Promise((resolve,reject)=>{
  const req=httpRequest(url,{localAddress:'10.10.10.1',headers:opts.headers,
   method:opts.method||'GET',signal:opts.signal,agent:false},res=>{
    if(res.statusCode!==200)res.destroy()
    resolve({status:res.statusCode,body:res})
   })
  req.on('error',reject)
  req.end(opts.body)
 })
}

// Private per-installation settings. Read on demand so key changes need no service restart.
export function coordinatorFor(db,{file=new URL('./coordinator.json',import.meta.url),load=secret,fetchImpl=wiredFetch}={}){
 let cached
 function current(){
  let config,version='off'
  try{
   const st=lstatSync(file,{bigint:true})
   config=projects(file)
   version=st.ino+'-'+st.mtimeNs+'-'+JSON.stringify(config)
  }catch{config={}}
  if(cached?.version!==version)cached={version,config}
  return cached
 }
 function status(){
  const {config,provider,fault}=current()
  if(fault)return fault
  const cloud=config.cloud?.enabled===true
  if(!cloud&&!config.local)return '原生直连 · 协调模型未配置'
  const mode=provider?.status()||(config.local?'本地待命':'本地未配置')
  if(!cloud)return mode+' · 云备用关闭'
  let used=0
  try{used=db.prepare('SELECT attempts FROM coordinator_usage WHERE month=?').get(new Date().toISOString().slice(0,7))?.attempts||0}catch{}
  return mode+' · 云备用本月 '+used+'/'+config.cloud.monthlyLimit+' 次'
 }
 async function classify(alias,text){
  const entry=current(),{local,cloud}=entry.config
  const allowCloud=cloud?.enabled===true&&cloud.keychain===true&&Array.isArray(cloud.projects)&&cloud.projects.includes(alias)&&
   !/云|外传|外发|外部|联网|上传|发送|本地|本机|私密|保密|隐私|敏感|机密|cloud|network|upload|external|online|local|offline|private|confidential|sensitive|openai|api|secret|[{}<>]|=>/iu.test(text.normalize('NFKC').replace(/[\s\u200b-\u200f]/gu,''))
  if(!local&&!allowCloud)return null
  if(!entry.provider){
   entry.open??=(async()=>{
    const config={}
    if(local){
     if(!/^http:\/\/10\.10\.10\.2:\d{1,5}\/v1$/.test(local.baseUrl))throw Error('local_endpoint')
     config.local={baseUrl:local.baseUrl,model:local.model,...(local.keychain===true?{apiKey:await load('windows')}:{})}
    }
    if(cloud?.enabled===true&&cloud.keychain===true){
     config.cloud={enabled:true,model:cloud.model,monthlyLimit:cloud.monthlyLimit,apiKey:await load('openai').catch(()=>null)}
     if(!config.cloud.apiKey)entry.fault='云端钥匙串不可用'
    }
    return createProvider({db,config,fetchImpl})
   })()
   try{entry.provider=await entry.open}catch{entry.fault='配置或钥匙串不可用';entry.open=null;return null}
  }
  if(current()!==entry)return null
  const result=await entry.provider.classify(text,{allowCloud})
  return current()===entry?result:null
 }
 return {status,classify}
}

export function mergeControl(runtime,latest){
 const db=runtime.store.db
 db.exec('CREATE TABLE IF NOT EXISTS team_merge_hold(message TEXT PRIMARY KEY, at INTEGER NOT NULL)')
 runtime.isMergeHeld=message=>!!db.prepare('SELECT 1 FROM team_merge_hold WHERE message=?').get(message)
 runtime.holdMerge=(thread,user,message)=>{
  const row=latest(thread)
  if(!row||row.message!==message||!['running','pending'].includes(row.state))return '任务已变化，请刷新。'
  const d=JSON.parse(row.payload)
  if(d.initiator!==user||!d.autonomy?.agentMerge)return '当前任务不适用自动合并。'
  if(d.merge&&d.merge.status!=='pending')return '合并已进入执行阶段，请核对 GitHub 回执。'
  db.prepare('INSERT OR IGNORE INTO team_merge_hold VALUES(?,?)').run(message,Date.now())
  return '本任务不再自动合并，开发和测试仍可继续。'
 }
}
