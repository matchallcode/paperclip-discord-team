import {instruction,respects} from './intent.mjs'
import {discuss} from './adaptive.mjs'

const pair=['codex','antigravity']
const known=[...pair,'muse','claw','dot','dot2']
function parseTeam(answer,required,allowed){
  let choice
  try{choice=JSON.parse(answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'))}catch{return}
  const {developer,tester,assignments}=choice??{}
  if(!pair.includes(developer)||!pair.includes(tester)||developer===tester)return
  if(!assignments||typeof assignments!=='object'||Array.isArray(assignments))return
  if(!required.every(r=>Object.hasOwn(assignments,r)))return
  for(const [role,job] of Object.entries(assignments)){
    if(!allowed.includes(role)||typeof job!=='string'||!job.trim()||job.length>80||/[\r\n@<>`]/.test(job))return
  }
  return {lead:required[0],developer,tester,assignments}
}

// Only the current human brief and explicit target metadata enter the discussion.
// Neither checkout contents nor a previous task's history are shared with the team.
export async function repoPlan(opts){
  const {d,names}=opts
  const {repo,base,baseSha,source,test}=d.repo
  const lead=d.roles[0]
  const allowed=known.filter(r=>names[r])
  const six=/六人验收/.test(d.text)
  const exportName=six&&d.text.match(/命名导出\s+([a-zA-Z_]\w{0,79})\b/)?.[1]
  const required=[...new Set([...d.roles,...(six?known:pair)])]
  const target='GitHub '+repo+' · '+base+' · '+baseSha+'\n实现 '+source+'，测试 '+test
  const policy='发起人确认开发后才可创建分支、分工编码、执行测试及双向审查。文件测试与互审通过后推送分支并创建 PR。合并须发起人在 Discord 另行确认。'+(six?'六人验收还须四位评审各提交一组独立用例并在发布前全部通过。PR 发布后再独立复核，仅 OpenClaw 可隔离读取已发布的公开实现。':'')
  // The two authors' roles and publication order are enforced by repoexec.
  // An immutable free-text job must not introduce a second approval sequence.
  const roster=team=>Object.entries(team.assignments).map(([r,task])=>
    names[r]+'（'+(team.developer===r?'实现与审查测试':team.tester===r?'测试与审查实现':'需求与验收评审')+'） '+(six&&pair.includes(r)?(team.developer===r?source:test):task)
  ).join('\n')
  const build={
    lead,allowed,
    ready:!!lead&&(!six||!!exportName&&d.repo.visibility==='public'&&source?.endsWith('.mjs')&&test?.endsWith('.mjs'))&&required.every(r=>allowed.includes(r))&&
      [repo,base,baseSha,source,test].every(s=>typeof s==='string'&&s.length&&!/[\r\n@<>`]/.test(s))&&
      source!==test&&/^[0-9a-f]{40}$/i.test(baseSha),
    recruit(a){
      return instruction(d.fixedRoles)+(a.wave>1?'上次格式有误，请严格重写。':'')+target+'。'+policy+
        '你是负责人，按需求自主邀请必要成员，优先精简团队。仅做规划，不贴源码。'+
        'developer 与 tester 请从 codex 和 antigravity 中各选一人，不得重复。其余成员仅参与需求和验收评审。'+
        '仅输出 JSON 对象，不要代码围栏。assignments 是成员标识到中文职责的映射，每人不超过40字，不用提及符号。'+
        (six?'工作流由系统固定，职责只写实现、测试或各自验收维度，禁止在分工中指定发布、推送或合并时机。':'')+
        '可选 '+allowed.join(',')+'，必须含 '+required.join(',')+'。'+
        '格式 {"developer":"成员标识","tester":"另一成员标识","assignments":{"成员标识":"职责","另一成员标识":"职责"}}'
    },
    invite(a,key,answer){
      const team=parseTeam(answer,required,a.allowed)
      if(!team||!respects(team,d.fixedRoles))return {body:'分工格式未通过校验，未发出邀请。',targets:[]}
      a.team=team
      const targets=Object.keys(team.assignments).filter(r=>r!==lead)
      a.participants=[lead,...targets]
      for(const to of targets)a.tasks.push({id:a.tasks.length+1,from:lead,to,key,status:'queued',task:team.assignments[to]+'。请给出接口与验收建议，暂不动手。'})
      return {body:'**拟议分工 · 等待表决和发起人确认**\n'+target+'\n'+roster(team)+'\n'+policy,targets}
    },
    brief(a){
      return target+'\n'+policy+'\n'+roster(a.team)+'\n分工已固定。仅讨论需求与验收，不转派、不输出源码、不声称读过仓库或执行过测试。遇到阻塞请用【阻塞】说明。'
    },
    draft:'正文明确接口签名、返回值、边界、异常和可执行的验收示例。不要重复分工、基线与审批流程。',
    freeze(a,answer){return [answer,target,roster(a.team),policy].join('\n')},
    complete(a){d.plan={...a.team,...(six?{exportName}:{}),proposal:a.proposals.at(-1).text,version:a.version}}
  }
  return discuss({...opts,history:'',build})
}
