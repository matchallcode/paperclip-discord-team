// The caller checks the owner and structured mentions via intent.parse. This
// recognizer is intentionally pure. Only a configured alias and either a PR
// number or an explicit request for the latest PR can cross this boundary.
const prefix=/^(?:请|麻烦|劳烦|please )? *(?:你来|你|帮我|帮忙|来)? *(?:帮我|帮忙)? *(?:审核|审查|评审|检查|看一看|看看|review|code review) *(?:一下|下)? *[,:]? */iu
const latest=/^(.*?) *(?:最新(?:的|一个|一条)?|latest) *(?:pr|pull request|拉取请求|合并请求)$/iu
const numbered=/^(.*?) *(?:pr|pull request|拉取请求|合并请求) *#? *([1-9][0-9]{0,9})$/iu
const key=s=>s.toLowerCase().replace(/[-_ ]+/g,'-')

export function prLookup(text,aliases){
 if(typeof text!=='string'||text.length>240||!Array.isArray(aliases)||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))return
 const body=text.normalize('NFKC').trim().replace(/ +/g,' ').replace(/[。.!?]$/u,'').trimEnd()
 const start=body.match(prefix)
 if(!start)return
 const rest=body.slice(start[0].length)
 const match=rest.match(numbered)??rest.match(latest)
 if(!match)return
 const number=match[2]===undefined?null:Number(match[2])
 if(number>2147483647)return
 const project=match[1].trim()
 if(!/^[\p{L}\p{N}_. -]+$/u.test(project))return
 // Compare entire names and conventional Chinese particles, never a substring.
 // If e.g. "demo" and "demo项目" both fit, do not pick one on the user's behalf.
 const candidates=new Set([project])
 for(const value of candidates){
  for(const suffix of ['的','项目','仓库']){
   if(value.endsWith(suffix))candidates.add(value.slice(0,-suffix.length).trimEnd())
  }
 }
 const keys=new Set([...candidates].map(key))
 const found=aliases.filter(alias=>typeof alias==='string'&&/^[\p{L}\p{N}_.-]{1,64}$/u.test(alias)&&
  alias!=='.'&&alias!=='..'&&keys.has(key(alias.normalize('NFKC'))))
 if(found.length===1)return {alias:found[0],number}
}

// Resolve whole alias tokens only. A longer, overlapping project name wins.
export function projectMention(text,aliases){
 if(typeof text!=='string'||text.length>16384||/^(?:本机|本地项目|团队|讨论|继续|调整)|https?:\/\//u.test(text))return
 const normalized=text.normalize('NFKC').toLowerCase().replace(/[-_ ]+/g,'-')
 const hits=[]
 for(const alias of aliases){
  const name=key(alias.normalize('NFKC'))
  if(!name||!/^[\p{L}\p{N}.-]+$/u.test(name))continue
  for(let i=normalized.indexOf(name);i>=0;i=normalized.indexOf(name,i+1)){
   const end=i+name.length
   if(!/[a-z0-9.]/.test(normalized[i-1]||'')&&!/[a-z0-9.]/.test(normalized[end]||''))hits.push({alias,i,end})
  }
 }
 const choices=new Set(hits.filter(h=>!hits.some(x=>x.i<=h.i&&x.end>=h.end&&x.end-x.i>h.end-h.i)).map(x=>x.alias))
 if(choices.size===1)return [...choices][0]
}

// Only the validated project thread can supply an omitted repository.
export function contextualPR(text,alias){
 if(!alias||typeof text!=='string'||/[\p{Cc}\p{Cf}]/u.test(text))return
 const body=text.normalize('NFKC').trim()
 const m=body.match(prefix)
 if(!m)return
 const rest=body.slice(m[0].length)
 if(!/^(?:(?:最新(?:的|一个|一条)?|latest) *(?:pr|pull request|拉取请求|合并请求)|(?:pr|pull request|拉取请求|合并请求) *#? *[1-9][0-9]*|#[1-9][0-9]*)[。.!?]?$/iu.test(rest))return
 return prLookup('review '+alias+' '+(rest.startsWith('#')?'PR ':'')+rest,[alias])
}
