import {validateAndSanitizeMuseBrief} from './build/muse-gate.js'
import {contextualPR,prLookup} from './pr-lookup.mjs'
import {repository} from './repo.mjs'

// The router checks the owner, single structured mention and thread binding.
// Require the actual request to select this same PR before reading the repo.
export async function grokContext({target,lookup,text,stopped,onScope},read=repository){
 const {alias,pin}=target
 const requested=prLookup(text,[alias])??contextualPR(text,alias)
 if(stopped()||target.multi!==true||!requested||lookup.alias!==alias||
    requested.number!==lookup.number)throw Error('grok_pr_scope')
 const result=await read({op:'grok-pr',multi:true,alias,pin,number:lookup.number},{stopped})
 const brief=result?.brief
 if(stopped()||result?.ok!==true||typeof brief!=='string'||brief.length>3400||
   !validateAndSanitizeMuseBrief(brief).allowed)throw Error('grok_pr_unavailable')
 onScope?.(result.scope)
 return brief
}
