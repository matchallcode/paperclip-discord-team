// Read-only projection of the existing discussion records. Never render prompts,
// command lines, logs, raw verdict text, session credentials or model output.
import {redactText} from './build/redaction.js'

const commands=new Map([
 ['任务列表','list'],['!tasks','list'],['任务面板','status'],['状态','status'],['进度','status'],
 ['任务状态','status'],['!status','status'],['测试结果','tests'],['!tests','tests'],
 ['差异摘要','diff'],['!diff','diff'],['会话接手','handoff'],['!handoff','handoff']
])
const names={codex:'Codex',antigravity:'Antigravity',muse:'Muse',dot:'Dot',dot2:'Dot 2',claw:'OpenClaw',grok:'Grok',qwen:'Qwen4'}
const snowflake=s=>typeof s==='string'&&/^\d{17,20}$/.test(s)
const short=s=>typeof s==='string'&&/^[a-f0-9]{40,64}$/.test(s)?s.slice(0,12):''
const label=x=>typeof x==='string'&&/^[\p{L}\p{N}_.-]{1,64}$/u.test(x)&&!redactText(x).redacted?x:''
const project=d=>label(d.local?.alias||d.repo?.alias||d.target?.alias)|| (d.repo?'仓库开发':'团队讨论')
const members=roles=>Array.isArray(roles)?Object.keys(names).filter(r=>roles.includes(r)):[]
const hint='串内可发 任务面板 · 测试结果 · 差异摘要 · 会话接手'

function stage(state,d){
 const a=d.adaptive,g=d.development,m=d.merge
 if(state==='stopped')return '已停止'
 if(state==='expired')return '审批已过期'
 if(m?.status==='merged')return '已合并'
 if(state==='attention'||a?.status==='paused')return '暂停待处理'
 if(state==='pending')return m?'等待合并确认':'等待开工确认'
 if(state==='done')return g?'本轮已结束':'讨论已结束'
 if(m)return '合并核验中'
 if(g?.status==='collecting')return d.moduleReview?.suite?'独立复核中':'收集验收标准'
 if(d.moduleReview?.pendingRepair)return '测试失败 · 局部返修中'
 if(g)return d.moduleReview?.candidate?'候选检查中':'开发与互审中'
 if(a?.phase==='vote')return '提案表决中'
 return '讨论中'
}

// A receipt for one part is not a completed answer. Discord snowflakes
// provide the posting time without another API call or per-poll timestamp.
function activity(row,d){
 const lines=[],calls=Object.values(d.remoteCalls||{}).filter(c=>c&&Object.hasOwn(names,c.role))
 if(snowflake(d.reply?.id)&&Object.hasOwn(names,d.reply.role))
  lines.push('[引用 '+names[d.reply.role]+'](https://discord.com/channels/'+d.guild+'/'+row.thread+'/'+d.reply.id+')')
 if(row.state==='running'){
  const pending=calls.filter(c=>c.active===true)
  const remote=new Set(pending.map(c=>c.role))
  const a=d.adaptive,g=d.development
  let roles=d.roles
  if(d.local)roles=[d.local.role]
  else if(d.parallelRead||d.projectConsult?.teamReview){
   const key=d.parallelRead?'parallel:':'review:'
   roles=members(d.parallelRead&&d.routing?.solo?[d.routing.solo]:d.roles).filter(r=>!d.sent?.[key+r])
  }else if(a?.status==='running'&&Array.isArray(a.jobs))
   roles=a.jobs.filter(j=>a.calls?.[j.key]&&!d.sent?.[j.key]&&!d.fail?.[j.key]).map(j=>j.role)
  else if(g?.status==='collecting')roles=d.plan?.reviewers
  else if(g?.status==='executing')roles=Object.keys(d.plan?.paths||{})
  else if(g)roles=[]
  const active=members(roles).filter(r=>!remote.has(r))
  if(active.length)lines.push('执行者 · '+active.map(r=>names[r]).join('、'))
  if(remote.size)lines.push('等待远端 · '+[...remote].map(r=>names[r]).join('、'))
 }else if(['attention','stopped'].includes(row.state)&&d.qwen)
  lines.push(d.qwen.checkpoint?.phase==='ready'?'核对断点后可点名 Qwen4 发送「恢复」':'操作状态待核对，请先检查工作区')
 const delivered=new Set()
 let latest=0
 const now=Date.now()
 const observe=ms=>{if(Number.isSafeInteger(ms)&&ms>=row.at&&ms<=now)latest=Math.max(latest,ms)}
 for(const [key,id] of Object.entries(d.receipts||{})){
  const part=/^(.+):\d+$/.exec(key)
  if(!part||d.sent?.[part[1]]!==true||!snowflake(id))continue
  delivered.add(part[1])
  observe(Number(BigInt(id)>>22n)+1420070400000)
 }
 for(const c of calls)observe(c.lastProgressAt)
 for(const ts of [d.adaptive?.finishedAt,d.development?.approvedAt,d.ci?.started,d.merge?.approvedAt])observe(ts)
 const steps=[],review=d.moduleReview
 if(d.adaptive?.status==='consensus')steps.push('共识')
 if(short(review?.candidate?.digest)){
  steps.push('候选')
  if(review.suite?.ok===true&&review.suite.digest===review.candidate.digest)steps.push('完整测试')
 }
 if(d.ci?.status==='passed'&&short(d.ci.head)&&d.ci.head===d.development?.result?.head)steps.push('CI')
 if(steps.length)lines.push('已完成 · '+steps.join('、'))
 lines.push('回复已交付 '+delivered.size+' 项'+(latest?' · 最近进度 <t:'+Math.floor(latest/1000)+':R>':' · 暂无进度回执'))
 return lines
}

function progress(d){
 const lines=[],a=d.adaptive,r=d.moduleReview
 const team=members(a?.participants||(d.parallelRead&&d.routing?.solo?[d.routing.solo]:d.roles))
 if(team.length)lines.push(team.map(t=>names[t]).join(' · '))
 if(Number.isSafeInteger(a?.version)&&a.version>0&&Array.isArray(a.ballots)){
  const votes=new Map(a.ballots.filter(b=>b.version===a.version).map(b=>[b.role,b.vote]))
  lines.push('P'+a.version+' 同意 '+team.filter(t=>votes.get(t)==='yes').length+'/'+team.length)
 }
 if(short(r?.candidate?.digest))lines.push('候选 '+short(r.candidate.digest))
 if(r){
  if(Number.isSafeInteger(r.repairs)&&r.repairs>0)lines.push('返修轮次 '+r.repairs)
  const reviewers=members(d.plan?.reviewers||team.filter(t=>!['codex','antigravity'].includes(t)))
  const pass=reviewers.filter(t=>r.decisions?.[t]==='PASS')
  const fix=reviewers.filter(t=>r.decisions?.[t]==='FIX')
  if(reviewers.length)lines.push('标准 '+reviewers.filter(t=>r.criteria?.[t]).length+'/'+reviewers.length+
    ' · 独立通过 '+pass.length+'/'+reviewers.length)
  if(r.findings?.claw?.readDiff&&r.findings.claw.digest===r.candidate?.digest)lines.push('OpenClaw 已校验候选差异读取回执')
  if(fix.length)lines.push('需修订 · '+fix.map(t=>names[t]).join('、'))
  else if(d.development?.status==='resumable')lines.push('核对暂停原因后可发「重试发布」')
 }
 const commit=short(d.merge?.result?.mergeSha||d.development?.result?.head)
 if(commit)lines.push('提交 '+commit)
 return lines
}

function tests(r){
 const suite=r?.suite
 if(!suite?.ok||!short(suite.digest)||suite.digest!==r?.candidate?.digest)
  return ['当前候选暂无已核验的完整测试通过记录']
 const rows=['检查命令通过 '+(Number.isSafeInteger(suite.suites)?suite.suites:'已确认')+' · 分项可能重叠']
 if(Array.isArray(suite.counts))for(const [i,c] of suite.counts.entries()){
  const parts=[]
  for(const [key,name] of [['vitest','Vitest 通过'],['node','Node 通过'],['node_fail','失败'],['node_skipped','跳过'],['unittest','unittest 运行'],['changed_tests_passed','改动测试模块通过']]){
   const counts=c?.[key]
   if(Array.isArray(counts)&&counts.length&&counts.every(n=>Number.isSafeInteger(n)&&n>=0))
    parts.push(name+' '+counts.join('+'))
  }
  rows.push((i+1)+' · '+(parts.join(' · ')||(c?.tests==='N/A'?'非测试步骤':'未识别分项统计')))
 }
 return rows
}

function diff(d){
 const paths=d.plan?.paths,hashes=d.moduleReview?.candidate?.hashes
 if(!paths)return ['暂无可展示的文件清单']
 const lines=[hashes?'候选改动 · 仅显示审核范围内文件':'拟修改范围 · 尚无候选记录']
 for(const role of ['codex','antigravity']){
  if(!Array.isArray(paths[role]))continue
  const files=paths[role].filter(f=>typeof f==='string'&&f.length<=220&&/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(f)
    &&!/(?:^|\/)(?:private|credentials?|keys?|secrets?|tokens?)(?:[./]|$)/i.test(f)&&!redactText(f).redacted
    &&(!hashes||short(hashes[f])))
  lines.push(names[role]+' · '+files.length+' 份可显示')
  for(const file of files)lines.push('• `'+file+'`')
 }
 return lines
}

function handoff(row,d){
 const result=d.development?.result
 const sessions=d.local?result?.handoff&&{[d.local.role]:result.session}:d.moduleReview?.candidate?.sessions
 const roles=['codex','antigravity'].filter(t=>typeof sessions?.[t]==='string'&&
   /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sessions[t]))
 const key=d.local?row.thread:row.message
 if(!roles.length||!snowflake(key))return ['暂无原生会话交接记录']
 const lines=['在 Mac 交接目录查找 `'+key+'`']
 if(roles.includes('codex'))lines.push('Codex · codex-desktop.command 打开会话')
 if(roles.includes('antigravity'))lines.push('Antigravity · 原会话图形接手用 antigravity-hub.command，终端用 antigravity-resume.command。单人桌面原会话可用 antigravity-bind.command 绑定。')
 if(!d.local)lines.push('团队会话独立于原项目，客户端改动不会自动并入候选。')
 return lines
}

export function dashboard({db,text,owner,thread,parent}){
 const action=commands.get(text?.trim().toLowerCase())
 if(!action)return null
 if(![owner,thread,parent].every(snowflake))return null
 const root=thread===parent
 const sql=` FROM team_discussion WHERE json_valid(payload) AND json_extract(payload,'$.initiator')=?
   AND json_extract(payload,'$.parent')=? AND thread IS NOT NULL`
 // Rank only row IDs. Sorting full review payloads here spills large histories to disk.
 const rows=root?db.prepare(`SELECT t.message,t.thread,t.state,t.payload,t.at FROM (
   SELECT seq FROM (SELECT rowid AS seq,at,row_number() over(partition by thread order by at desc,rowid desc) as pos
   ${sql}) WHERE pos=1 ORDER BY at DESC,seq DESC LIMIT 8
   ) recent JOIN team_discussion t ON t.rowid=recent.seq ORDER BY t.at DESC, t.rowid DESC`).all(owner,parent)
  :db.prepare('SELECT message,thread,state,payload,at'+sql+' AND thread=? ORDER BY at DESC,rowid DESC LIMIT 1').all(owner,parent,thread)
 return render(rows,action,root)
}

// The card already checked its project, owner and grant. Reuse the same
// parsed snapshot for the controls and their description.
export function cardPanel(row,text){
 const action=commands.get(text)
 if(!action||!snowflake(row.thread))return null
 return render([row],action,false)
}
function render(rows,action,root){
 const lines=['**任务面板 · 系统摘要**']
 if(!rows.length)lines.push('暂无你的任务记录')
 for(const row of rows){
  const d=row.scope??JSON.parse(row.payload)
  if(!snowflake(row.thread)||!snowflake(d.guild))continue
  const title=project(d)+' · '+stage(row.state,d)
  if(root){
   lines.push('['+title+'](https://discord.com/channels/'+d.guild+'/'+row.thread+')')
   continue
  }
  lines.push(title)
  if(action==='status')lines.push(...activity(row,d))
  if(row.state==='running'){
   for(const call of Object.values(d.remoteCalls||{})){
    if(!call?.active||!Object.hasOwn(names,call.role))continue
    const phase=call.issueId?'已绑定原工单':call.recoveries?'核对原工单':'等待工单回执'
    lines.push(names[call.role]+' · '+phase+(call.recoveries?' · 续查中':'')+' · 可发送「停止」')
   }
  }else if(d.adaptive?.status==='paused'&&d.adaptive.jobs?.some(j=>
    ['muse','dot','dot2','grok'].includes(j.role)&&!d.sent?.[j.key]&&d.adaptive.calls?.[j.key])){
   lines.push('远端任务待核对 · 发送「继续跟踪」仅查原工单')
  }
  if(action==='tests')lines.push(...tests(d.moduleReview))
  else if(action==='diff')lines.push(...diff(d))
  else if(action==='handoff')lines.push(...handoff(row,d))
  else{
   lines.push(...progress(d))
   if(d.moduleReview)lines.push(...tests(d.moduleReview).slice(0,1))
  }
 }
 if(root)lines.push('最近 8 条 · 点击进入对应讨论串')
 lines.push(hint)
 let output=''
 for(const line of lines){
  if(output.length+line.length>1860)return output+'\n… 已截断，请查看原串清单。'
  output+=(output?'\n':'')+line
 }
 return output
}
export {progress,tests,handoff,diff}
