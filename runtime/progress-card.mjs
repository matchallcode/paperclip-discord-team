// Project the existing task and receipts. Editing a status message is best
// effort and must never trigger a new task, post, approval or merge.
import {createHash} from 'node:crypto'
import {redactText} from './build/redaction.js'
import {progress,tests,diff,handoff} from './dashboard.mjs'
import {describe} from './modelprefs.mjs'

const names={codex:'Codex',antigravity:'Antigravity',claw:'OpenClaw',muse:'Muse',dot:'Dot',dot2:'Dot 2',grok:'Grok'}
const line=value=>typeof value==='string'?redactText(value).text
 .replace(/(?:https?|file|ssh):\/\/\S+|(?:\/(?:Users|home|private|var|tmp|Volumes)\/|~\/|[a-z]:\\)\S+/gi,'[已隐藏]')
 .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ')
 .replace(/[@<>`|]/g,' ').replace(/\s+/g,' ').trim():''
const sha=x=>typeof x==='string'&&/^[\da-f]{40,64}$/.test(x)?x:'未核验'
const project=d=>line(d.repo?.alias||d.target?.alias)||'本机团队'
const pr=d=>{
 const r=d.development?.result,repo=d.repo?.repo
 return typeof repo==='string'&&/^[\w.-]+\/[\w.-]+$/.test(repo)&&Number.isSafeInteger(r?.number)&&r.number>0&&
  r.url==='https://github.com/'+repo+'/pull/'+r.number?r.url:''
}
const queue=new WeakMap()
export async function updateCard({d,discord,t,save,phase}){
 if(!d.ack||!t)return false
 // Parallel reviewer updates can arrive in a different order from REST completions.
 const next=(queue.get(d)||Promise.resolve()).catch(()=>{}).then(async()=>{
  const content=['**'+project(d)+' · '+line(phase).slice(0,100)+'**',...progress(d),
   ...(d.moduleReview?tests(d.moduleReview).slice(0,1):[]),
   line(describe(d.models)),line(d.ci?.summary).slice(0,300),pr(d),
   '串内可发「任务面板」「测试结果」「差异摘要」「会话接手」或「停止」。'].filter(Boolean).join('\n').slice(0,1950)
  const hash=createHash('sha256').update(JSON.stringify([t,d.ack,content])).digest('hex')
  if(d.progressHash===hash)return false
  try{await discord.editMessage('paperclip',t,d.ack,{content})}
  catch{return false}
  d.progressHash=hash
  save()
  return true
 })
 queue.set(d,next)
 try{return await next}finally{if(queue.get(d)===next)queue.delete(d)}
}

export function finalReport(d,message){
 const p=d.plan||{},r=d.moduleReview||{},c=r.candidate||{},result=d.development?.result||{}
 const rows=['## '+project(d)+' · 团队交付报告',pr(d)||'未核验 PR 链接',
  '基线 '+line(d.repo?.base)+' · '+sha(d.repo?.baseSha),'提交 '+sha(result.head),
  '候选指纹 '+sha(c.digest),'### 方案与分工',line(p.proposal)||'无提案记录',line(describe(d.models)),...progress(d)]
 for(const [role,name] of Object.entries(names)){
  const job=line(p.assignments?.[role])
  if(job)rows.push('• '+name+' · '+job)
 }
 rows.push('### 文件范围与作者互审',...diff(d))
 for(const role of ['codex','antigravity'])rows.push('• '+names[role]+' · '+(line(c.reviews?.[role])||'无互审记录'))
 rows.push('### 验收与独立复核')
 for(const role of p.reviewers||['claw','muse','dot','dot2']){
  if(!Object.hasOwn(names,role))continue
  const finding=r.findings?.[role]
  const reason=sha(c.digest)!=='未核验'&&finding?.digest===c.digest?line(finding.reason):''
  rows.push('• '+names[role]+' · '+(line(r.criteria?.[role])||'无标准记录'),
   '  '+(line(r.decisions?.[role])||'未表决')+' · '+(reason||'无与本候选匹配的理由记录'))
 }
 if(r.repairHistory?.length){
  rows.push('### 已退回的历史候选')
  for(const {candidate,feedback} of r.repairHistory){
   rows.push('• '+sha(candidate))
   if(feedback?.head)rows.push('  CI · '+sha(feedback.head)+' · '+line(feedback.summary))
   for(const [role,veto] of Object.entries(feedback?.vetoes||{}))
    if(Object.hasOwn(names,role))rows.push('  '+names[role]+' · '+line(veto))
  }
 }
 rows.push('### 本机验证',...tests(r))
 for(const [i,cmd] of [...(d.repo?.commands||[]),...(d.repo?.native||[])].entries()){
  if(Array.isArray(cmd))rows.push((i+1)+' · '+line(cmd.join(' ')))
 }
 rows.push('### GitHub CI',line(d.ci?.summary)||'未核验','### 会话接手',...handoff({message},d),
  d.merge?.status==='merged'?'已合并 · '+sha(d.merge.result?.mergeSha):d.autonomy?.agentMerge?'项目允许评审决定合并。仅在独立评审、测试和同一提交的 CI 全通过后复核，结果以合并回执为准。':'本报告不授权合并，最终合并须由发起人确认。')
 return redactText(rows.filter(Boolean).join('\n')).text
}
