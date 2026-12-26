import {withWired} from './wired-queue.mjs'
import {skipWired} from './task-policy.mjs'
import {lstatSync} from 'node:fs'
import {request as httpRequest} from 'node:http'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {projects} from './workspace.mjs'
import {createProvider} from './coordinator-api.mjs'
const run=promisify(execFile)
export const wiredEndpoint=local=>typeof local.baseUrl==='string'&&/^http:\/\/10\.10\.10\.2:\d{1,5}\/v1$/.test(local.baseUrl)
export async function secret(name){
 const {stdout}=await run('/usr/bin/security',['find-generic-password','-a','coordinator',
  '-s','local.matchall.discordlab.'+name,'-w'],{timeout:4000,maxBuffer:2048})
 return stdout.trim()
}

// Never send prompts through a system proxy or fall back to Wi-Fi.
export function wiredFetch(url,opts){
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
export function coordinatorFor(db,{file=new URL('./coordinator.json',import.meta.url),load=secret,fetchImpl=wiredFetch,now=Date.now,schedule=withWired}={}){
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
  const {config,provider}=current()
  const cloud=config.cloud?.enabled===true
  if(!cloud&&!config.local)return '原生直连 · 协调模型未配置'
  const mode=provider?.status()||(config.local?(wiredEndpoint(config.local)?'本地待命':'本地配置无效'):'本地未配置')
  if(!cloud)return mode+' · 云备用关闭'
  let used=0
  try{used=db.prepare('SELECT attempts FROM coordinator_usage WHERE month=?').get(new Date(now()).toISOString().slice(0,7))?.attempts||0}catch{}
  return mode+' · 云备用本月 '+used+'/'+config.cloud.monthlyLimit+' 次'
 }
 async function advise(alias,text,{kind,image,dispatch}={}){
  if(typeof text!=='string'||!kind&&skipWired(text))return null
  const entry=current(),{local,cloud}=entry.config
  const allowCloud=cloud?.enabled===true&&cloud.keychain===true&&Array.isArray(cloud.projects)&&cloud.projects.includes(alias)&&
   !/云|外传|外发|外部|联网|上传|发送|本地|本机|私密|保密|隐私|敏感|机密|cloud|network|upload|external|online|local|offline|private|confidential|sensitive|openai|api|secret|[{}<>]|=>/iu.test(text.normalize('NFKC').replace(/[\s\u200b-\u200f]/gu,''))
  if(!local&&!allowCloud)return null
  if(!entry.provider){
   const config={cooldownMs:entry.config.cooldownMs}
   if(local){
    if(!wiredEndpoint(local))return null
    config.local={baseUrl:local.baseUrl,model:local.model,timeoutMs:local.timeoutMs,
     ...(local.keychain===true?{getKey:()=>load('windows')}:{})}
   }
   if(cloud?.enabled===true&&cloud.keychain===true){
    config.cloud={enabled:true,model:cloud.model,monthlyLimit:cloud.monthlyLimit,timeoutMs:cloud.timeoutMs,
     getKey:()=>load('openai')}
   }
   entry.provider=createProvider({db,config,fetchImpl,now,schedule,isCurrent:()=>current()===entry})
  }
  const result=kind?await entry.provider.analyze(kind,text,{image}):await entry.provider.classify(text,{allowCloud,dispatch})
  return current()===entry?result:null
 }
 const localEnabled=()=>!!current().config.local&&wiredEndpoint(current().config.local)
 return {status,localEnabled,readChecks:true,classify:(alias,text,{dispatch=false}={})=>advise(alias,text,{dispatch}),
  analyze:(kind,alias,text,{image}={})=>kind&&localEnabled()?advise(alias,text,{kind,image}):Promise.resolve(null)}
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
