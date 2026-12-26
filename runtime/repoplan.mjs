import {instruction,respects} from './intent.mjs'
import {discuss} from './adaptive.mjs'

const pair=['codex','antigravity']
const known=[...pair,'muse','claw','dot','dot2']
function parseTeam(answer,required,allowed,project){
  let choice
  try{choice=JSON.parse(answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'))}catch{return}
  const {developer,tester,assignments}=choice??{}
  if(!pair.includes(developer)||!pair.includes(tester)||developer===tester)return
  if(!assignments||typeof assignments!=='object'||Array.isArray(assignments))return
  if(!required.every(r=>Object.hasOwn(assignments,r)))return
  for(const [role,job] of Object.entries(assignments)){
    if(project&&typeof job==='string'&&/(?:^|[\s("'：])(?:\/|~\/|[A-Za-z]:\\)|\.\.\//.test(job))return
    if(!allowed.includes(role)||typeof job!=='string'||!job.trim()||job.length>80||/[\r\n@<>`]/.test(job))return
  }
  const team={lead:required[0],developer,tester,assignments}
  if(project){
    if(developer!=='codex'||tester!=='antigravity')return
    const paths=project.paths??choice.paths
    if(!validPaths(paths))return
    team.paths=paths
  }
  return team
}

// Pre-screen a proposed scope before distributing it. gitops.source_path
// remains authoritative when preparing and publishing an actual checkout.
function validPaths(paths){
  if(!paths||typeof paths!=='object'||Object.keys(paths).length!==2||
     !pair.every(r=>Array.isArray(paths[r])&&paths[r].length))return false
  const files=pair.flatMap(r=>paths[r])
  if(!files.every(f=>typeof f==='string'&&f.length<=220&&
      /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.[a-z0-9]+$/.test(f)&&
      !/(?:^|\/)(?:node_modules|vendor|dist|build|secrets?|credentials?|keys?|private)(?:\/|\.|$)|\.\//i.test(f)))return false
  const seen=new Set(files.map(f=>f.toLowerCase()))
  return seen.size===files.length&&files.every(f=>!f.split('/').slice(0,-1).some((_,i,parts)=>
    seen.has(parts.slice(0,i+1).join('/').toLowerCase())))
}

function multiScope(p){
  const word=v=>typeof v==='string'&&/^[\w.:+-][\w.:+/-]*$/.test(v)&&
    !/(?:^|\/)\.\.(?:$|\/)|password|secret|token|authorization|api[_-]?key/i.test(v)
  const argv=cmd=>Array.isArray(cmd)&&cmd.length>0&&cmd.every(v=>typeof v==='string'&&v.split('=').every(word))
  const native=p.native??[]
  if(typeof p.alias!=='string'||!/^[\p{L}\p{N}_.-]{1,64}$/u.test(p.alias)||
     !(p.visibility==='local'&&p.repo===p.alias||word(p.repo))||!word(p.base)||
     !['public','private','local'].includes(p.visibility)||
     !Array.isArray(p.commands)||!p.commands.length||!p.commands.every(argv)||
     !Array.isArray(native)||!native.every(argv)||
     (p.paths!=null&&!validPaths(p.paths)))return
  return ['本机 '+p.alias+' · '+p.visibility+' · '+p.repo+' · '+p.base+' · '+p.baseSha,
    ...p.commands.map(c=>'沙箱 '+c.join(' ')),
    ...native.map(c=>'额外单次审批，外层不隔离文件和网络 '+c.join(' '))].join('\n')
}

function multiRecruit(paths){
  return '你是负责人，仅输出 JSON，禁止代码围栏。两位作者各自实现模块及测试并互审。'+
    'assignments 必须包含下面六个键，每人一句职责，限20字，四位评审分别设计不同验收标准。'+
    (paths?'按已指定范围分工。'+JSON.stringify(paths):'另在 paths 中为两位作者分配全部拟修改文件，仅列互不重叠的项目相对文件名。')+
    '格式 {"developer":"codex","tester":"antigravity","assignments":{"codex":"实现","antigravity":"实现","muse":"接口","claw":"兼容","dot":"异常","dot2":"测试"}'+
    (paths?'':',"paths":{"codex":["src/a.ts"],"antigravity":["src/b.py"]}')+'}'
}

// Only the current human brief and explicit target metadata enter the discussion.
// Neither checkout contents nor a previous task's history are shared with the team.
export async function repoPlan(opts){
  const {d,names}=opts
  const {repo,base,baseSha,source,test}=d.repo
  const lead=d.roles[0]
  const allowed=known.filter(r=>names[r])
  const multi=d.repo.multi===true
  const six=!multi&&/六人验收/.test(d.text)
  const exportName=six&&d.text.match(/命名导出\s+([a-zA-Z_]\w{0,79})\b/)?.[1]
  const required=[...new Set([...d.roles,...(six||multi?known:pair)])]
  const target=multi?multiScope(d.repo):'GitHub '+repo+' · '+base+' · '+baseSha+'\n实现 '+source+'，测试 '+test
  const policy=multi?'原始用户需求中的接口、测试、文件约束均纳入本提案。发起人确认开发后，四人提交验收标准，两位作者并行开发并交叉互审对方实现和测试，按清单运行完整测试，四人依据验收标准和测试摘要分别表决，不向四人传源码。全部通过后'+
    (d.repo.visibility==='local'?'仅交付本机分支，不推送。':'创建 GitHub PR，合并另行确认。'):'发起人确认开发后才可创建分支、分工编码、执行测试及双向审查。文件测试与互审通过后推送分支并创建 PR。合并须发起人在 Discord 另行确认。'+(six?'六人验收还须四位评审各提交一组独立用例并在发布前全部通过。PR 发布后再独立复核，仅 OpenClaw 可隔离读取已发布的公开实现。':'')
  // The two authors' roles and publication order are enforced by repoexec.
  // An immutable free-text job must not introduce a second approval sequence.
  const roster=team=>Object.entries(team.assignments).map(([r,task])=>
    multi&&pair.includes(r)?names[r]+' 开发并互审 '+team.paths[r].join('、'):names[r]+'（'+(team.developer===r?'实现与审查测试':team.tester===r?'测试与审查实现':'需求与验收评审')+'） '+(six&&pair.includes(r)?(team.developer===r?source:test):task)
  ).join('\n')
  const build={
    lead,allowed,
    ready:!!lead&&(!six||!!exportName&&d.repo.visibility==='public'&&source?.endsWith('.mjs')&&test?.endsWith('.mjs'))&&required.every(r=>allowed.includes(r))&&
      (multi?!!target:([repo,base,baseSha,source,test].every(s=>typeof s==='string'&&s.length&&!/[\r\n@<>`]/.test(s))&&
      source!==test))&&/^[0-9a-f]{40}$/i.test(baseSha),
    recruit(a){
      const intro=instruction(d.fixedRoles)+(a.wave>1?'上次格式有误，请严格重写。':'')+target+'。'+policy
      if(multi)return intro+multiRecruit(d.repo.paths)
      return intro+'你是负责人，按需求自主邀请必要成员，优先精简团队。仅做规划，不贴源码。'+
        'developer 与 tester 请从 codex 和 antigravity 中各选一人，不得重复。其余成员仅参与需求和验收评审。'+
        '仅输出 JSON 对象，不要代码围栏。assignments 是成员标识到中文职责的映射，每人不超过40字，不用提及符号。'+
        (six?'工作流由系统固定，职责只写实现、测试或各自验收维度，禁止在分工中指定发布、推送或合并时机。':'')+
        '可选 '+allowed.join(',')+'，必须含 '+required.join(',')+'。'+
        '格式 {"developer":"成员标识","tester":"另一成员标识","assignments":{"成员标识":"职责","另一成员标识":"职责"}}'
    },
    invite(a,key,answer){
      const team=parseTeam(answer,required,a.allowed,multi?d.repo:null)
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
    draft:multi?'明确签名、模块依赖、测试入口和异常边界。保留用户原始约束，具体回答异议。仅两位作者查看代码差异，其他人依据脱敏摘要复核。仅执行本机配置中的命令，不能承诺额外命令。':'正文明确接口签名、返回值、边界、异常和可执行的验收示例。不要重复分工、基线与审批流程。',
    freeze(a,answer){return [answer,target,roster(a.team),policy].join('\n')},
    complete(a){d.plan={...a.team,...(six?{exportName}:{}),proposal:a.proposals.at(-1).text,version:a.version}}
  }
  return discuss({...opts,history:'',build})
}
