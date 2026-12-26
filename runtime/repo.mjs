import {launch} from './launch.mjs'
export function parseRepo(text){
 // Normalize separators, never repository names or paths. Authorization and
 // canonical repository identity are checked in the GitHub adapter.
 const tokens=text.replace(/\bnode:[\w./-]+/g,' ').split(/[\s`，、：；。,;（）()]+|:(?!\/\/)/).filter(Boolean)
 const paths=tokens.filter(t=>/^[\w./-]+\.(?:ts|js|mjs|py)$/.test(t))
 const targets=tokens.filter(t=>!paths.includes(t)).map(t=>t.match(/^(?:https:\/\/github\.com\/)?([a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9_.-]*)\/?$/i)).filter(Boolean)
 if(!targets.length)return paths.length || /github\.com\//i.test(text)?{invalid:true}:null
 const [source,test]=paths
 if(targets.length!==1||paths.length!==2||source===test||paths.some(p=>p.length>155||p.split('/').some(x=>!/^\w[\w.-]*$/.test(x)||x==='node_modules'||x.includes('..')))||!/(?:^|[./_-])test(?:s)?[./_-]/.test(test))return {invalid:true}
 return {repo:targets[0][1],source,test}
}
export async function repository(input,opts){return launch(input,opts)}
