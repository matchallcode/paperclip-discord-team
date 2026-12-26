import {instruction,respects} from './intent.mjs'
import { discuss } from './adaptive.mjs'

const labels={codex:'Codex',antigravity:'Antigravity',claw:'OpenClaw',muse:'Muse',dot:'Dot',dot2:'Dot2',grok:'Grok'}
const coders=['codex','antigravity']
export function isBuild(text){
  const s=String(text||'').normalize('NFKC').trim()
  if(/(?:只(?:是|想|要|需)?(?:讨论|聊聊|咨询|分析|评估|解释|给方案)|(?:不要|不需要|无需|(?<!分)别|暂不|禁止|先不)(?:写|动手|开发|实现|执行|编程)|discussion only|do not (?:code|implement|build))/i.test(s))return false
  return /(?:开发|实现|编写|重构|修复|写(?:个|一|出|代码|程序|脚本|函数|模块|测试|工具)|做(?:个|一(?:个|款|套)|出)|新增.{0,20}(?:功能|接口|模块)|(?:创建|搭建|制作|构建|生成|补充|添加|增加|设计).{0,32}(?:功能|程序|脚本|工具|函数|接口|应用|测试|模块|代码|python)|\b(?:build|implement|develop|refactor|fix|write|code|create)\b)/i.test(s)
}
function parseRoster(answer,a,required){
  let obj
  try{obj=JSON.parse(answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'))}catch{return}
  if(!obj||!coders.includes(obj.developer)||!coders.includes(obj.tester)||obj.developer===obj.tester)return
  const jobs=obj.assignments
  if(!jobs||typeof jobs!=='object'||Array.isArray(jobs))return
  if(![...required,...coders].every(r=>Object.hasOwn(jobs,r)))return
  if(!Object.entries(jobs).every(([r,t])=>a.allowed.includes(r)&&typeof t==='string'&&t.trim()&&t.length<=100&&!/[\r\n@<>]/.test(t)))return
  return {lead:required[0],developer:obj.developer,tester:obj.tester,assignments:jobs}
}
function roster(team){
  const {developer,tester,assignments}=team
  return Object.entries(assignments).map(([r,t])=>labels[r]+'（'+(r===developer?'app.py 实现':r===tester?'test_app.py 单测':'需求与验收评审')+'） '+t).join('\n')
}
export async function plan(options){
  const {d,names}=options
  const lead=d.roles[0]
  const allowed=Object.keys(labels).filter(r=>names[r])
  const build={
    lead,allowed,
    ready:[...coders,...d.roles].every(r=>allowed.includes(r)),
    recruit(a){
      return instruction(d.fixedRoles)+(a.wave>1?'上次格式有误，请严格重写。':'')+
        '你是负责人。只规划，不动手。根据需求自行邀请必要成员并逐人分工。仅输出一个严格 JSON 对象，不要代码围栏。'+
        'developer 和 tester 必须分别从 codex 与 antigravity 中各选一人，不可重复，前者开发独立 Python 标准库模块 app.py，后者用 unittest.TestCase 写 test_app.py。其他人仅参与需求与验收评审。'+
        'assignments 是以成员英文小写标识为键、具体中文职责为值的对象，每人一句不超过50字，禁止使用提及符号。可选 '+allowed.join(',')+'，必须含 '+[...new Set([...d.roles,...coders])].join(',')+'。'+
        '格式 {"developer":"成员标识","tester":"另一成员标识","assignments":{"成员标识":"职责","另一成员标识":"职责"}}'
    },
    invite(a,key,answer){
      const team=parseRoster(answer,a,d.roles)
      if(!team||!respects(team,d.fixedRoles))return {body:'分工格式未通过校验，未发出邀请。',targets:[]}
      a.team=team
      a.participants=[lead,...Object.keys(team.assignments).filter(r=>r!==lead)]
      const targets=a.participants.slice(1)
      for(const to of targets)a.tasks.push({id:a.tasks.length+1,from:lead,to,key,status:'queued',task:team.assignments[to]+'。请从该职责提出接口与验收建议，暂不执行。'})
      return {body:'**拟议分工 · 等待讨论和发起人确认**\n'+roster(team),targets}
    },
    brief(a){
      return '固定分工如下，禁止再转派。\n'+roster(a.team)+'\n限定隔离的 Python 标准库模块 app.py 与 test_app.py (unittest.TestCase)，无网络、文件读写或部署。仅讨论，不输出源码。若无法满足需求，请以【阻塞】说明原因。'
    },
    draft:'正文必须明确可独立开发与测试的函数签名（如 add(a, b)）、返回值、边界、异常和验收示例，不要重复分工。',
    freeze(a,answer){return answer+'\n\n确认后按以下分工执行\n'+roster(a.team)},
    complete(a){d.plan={...a.team,proposal:a.proposals.at(-1).text,version:a.version}}
  }
  return discuss({...options,build})
}
