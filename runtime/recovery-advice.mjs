import {skipWired} from './task-policy.mjs'
import {redactText} from './build/redaction.js'
import {failedCheck} from './ci-watch.mjs'

// Advice is informational. Never interpret generated prose as a control signal,
// command, new vote, or replacement for a checkpoint or human permission.
export async function diagnoseFailure({d,advisor,save,stopped,notify},stage,details,action){
 const alias=d.repo?.alias??d.target?.alias
 if(skipWired(d.text)||!alias||!advisor?.analyze||stopped()||d.recoveryHints?.[stage])return
 const text=String(details).slice(0,1600)
 if(redactText(text).redacted)return
 let response
 try{
  response=await advisor.analyze('recovery',alias,JSON.stringify({stage,evidence:text,action}))
 }catch{return}
 if(stopped()||response?.source!=='local'||typeof response.text!=='string')return
 const hint=response.text.replaceAll('`','').trim().replace(/\s+/gu,' ').slice(0,400)
 if(!hint||redactText(hint).redacted||/[@<>`]|https?:\/\/|\/Users\/|(?:token|password|secret|密钥)\s*[:=：]/i.test(hint))return
 ;(d.recoveryHints??={})[stage]={hint,action}
 save()
 if(!stopped())try{await notify('本地模型诊断（仅供参考） · '+stage+'\n'+hint+'\n实际处理 · '+action)}catch{}
}

export async function recoverRead(options){
 const {d,save,stopped,read,stage}=options
 if(stopped())return {ok:false,error:'stopped'}
 const result=await read()
 if(stopped()||result?.ok!==false||result.error!=='github_read_failed'||
    !['pr-pin','pr-recheck'].includes(stage)||d.readRetries?.[stage])return result
 ;(d.readRetries??={})[stage]=result.error
 save()
 await diagnoseFailure(options,stage,result.error,'仅重查一次 PR 版本，不重新派单')
 if(stopped())return result
 await (options.sleep??(ms=>new Promise(resolve=>setTimeout(resolve,ms))))(1200)
 return stopped()?result:read()
}

export async function diagnosePR(options){
 const {d,advisor,stopped,snap,api}=options
 if(!advisor?.analyze||!advisor.localEnabled?.()||advisor.readChecks!==true||stopped()||d.recoveryHints?.['pr-ci'])return
 let evidence
 try{evidence=await failedCheck(snap,stopped,api)}catch{return}
 if(evidence)await diagnoseFailure(options,'pr-ci',evidence,'只读核对 '+snap.head.slice(0,12)+'，不重跑 CI，不修改仓库')
}
