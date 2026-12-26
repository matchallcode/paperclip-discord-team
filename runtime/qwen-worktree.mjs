import {launch} from './launch.mjs'

async function request(op,{alias,pin,message},stopped){
 const result=await launch({op,multi:true,alias,pin,message},{stopped})
 if(stopped())throw Error('stopped')
 return result
}

export async function prepareWork({alias,pin,message,stopped=()=>false}){
 const scope={alias,pin,message}
 const result=await request('qwen-prepare',scope,stopped)
 if(!result.ok)throw Error(result.error||'qwen_workspace')
 return {...scope,...result}
}

export async function finishWork(work,{stopped=()=>false}={}){
 const result=await request('qwen-finish',work,stopped)
 if(result.summary)return result
 return {ok:false,repairable:false,summary:'未验证交付，保留工作区 '+work.branch+' · '+(result.error||'suite_unavailable')}
}
