// Local vetoes can narrow a request, never grant authority. Check the original
// instruction as well as any canonical text before an irreversible step.
const clean=text=>String(text??'').normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/gu,'')
 .replace(/[’‘]/gu,"'").replace(/\s+/gu,' ').trim().toLowerCase()
const forbid=/(?:不(?:要|许|得|能|允许|可|用|必|需要)?|禁止|暂缓|推迟|暂停|取消|停止|无需|勿|莫|(?<!分)别|严禁|避免|\b(?:no|never|without|avoid|stop|hold|skip|do not|don't|cannot|can't)\b)/u

// Search within one clause, so "不要动数据库，修复后合并" is not
// interpreted as an instruction to forbid every action in the sentence.
function veto(text,action){
 return text.split(/[.,;!?，。；！？]/u).some(clause=>{
  const m=forbid.exec(clause)
  return m&&action.test(clause.slice(m.index+m[0].length))
 })
}
const publish=/(?:提交|推送|推到|推代码|发布|发版|上线|上传|提\s*pr|开\s*pr|发\s*pr|创建.{0,8}pr|^\s*(?:pr|pull request)\b|\b(?:push|commit|publish|deploy|(?:open|raise|create|submit) (?:a )?(?:pr|pull request))\b)/u
const scope=/(?:动|改|写入|碰)\s*(?:数据库|配置|接口|后端|前端|服务端|客户端|依赖|windows|ios|android|mac|web)|\b(?:change|touch|modify|edit) (?:the )?(?:database|schema|backend|frontend|api|dependencies)\b/u
export function localOnly(text){
 const s=clean(text)
 return /(?:只|仅).{0,8}(?:本地|本机)|\b(?:local(?:ly)? only|only local(?:ly)?)\b/u.test(s)||
  veto(s,publish)||veto(s,scope)
}

export function holdMerge(text){
 const s=clean(text)
 return localOnly(s)||/(?:合并|合入).{0,12}(?:我|看一下|过目|点头|留给|再决定)|等.{0,10}(?:点头|过目|看完)|提\s*pr\s*(?:就好|即可)/u.test(s)||veto(s,/合[并入]|merg(?:e|ing)/u)||
  /(?:只|仅).{0,10}(?:pr\b|拉取请求|合并请求)|(?:pr|pull request) only\b|\b(?:just|only) (?:open|create|send|submit|raise|make) (?:a )?(?:pr|pull request)\b/u.test(s)||
  /(?:等|需|由|我|本人).{0,10}(?:确认|批准|审批|同意)|(?:本人|人工|手动|手工|自己|我来|我再|我先|给我|让我).{0,10}(?:确认|批准|审批|同意|合并|合入)|(?:合并|合入|merge).{0,10}(?:确认|批准|同意|手动|人工|我来|再说|等我|暂停|禁止)/u.test(s)||
  /\b(?:manual(?:ly)? (?:approval|confirmation|merge)|my (?:approval|confirmation)|let me merge|ask me|wait for approval|merge manually|pr only)\b/u.test(s)
}

export function discussionOnly(text){
 const s=clean(text)
 return /只读|只(?:想|要|需|做)?(?:讨论|分析|看|审查|评审|检查|评估|解释|建议|给方案)|\bread[ -]?only\b/u.test(s)||
  /^(?:请|帮我|一起|并行|分别|独立|你们|先|\s)*(?:检查|看一下|看看|讲讲|讲一下|介绍|讨论|分析|评估|评审|审查|审核|解释|review|audit|怎么|如何|是否|为什么|(?:what|why|how|explain|discuss|evaluate|assess)\b)/u.test(s)||
  /怎么样|是否合理|为什么|如何(?:实现|开发|修复)|[?]$|等.{0,8}(?:同意|批准|确认).{0,6}(?:动手|做|开始|写|执行|改|开发)|\bwait for (?:my )?(?:approval|confirmation) before (?:implement|edit|chang|writ|cod|start)/u.test(s)||
  veto(s,/^(?:\s*(?:再|直接|擅自|自行|自动|实际|先|去|先行))*\s*(?:动手|执行|实现|开发|修复|(?:修改|改|写|动)(?:(?:任何|项目|本地|现有|源|实际)*(?:文件|代码|工程|项目)|$)|(?:change|changes|modify|edit|edits|write|writes|fix|build|implement)\b(?! (?:the )?(?:database|schema|backend|frontend|api|dependencies)\b))/u)
}

export const skipWired=text=>/仅(?:限)?本机|只在本机|不要联网|禁止联网|不外传|不外发|不发送|no network|mac only/i.test(clean(text))
