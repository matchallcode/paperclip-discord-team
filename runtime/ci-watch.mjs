// Poll only the coordinator's already-published PR. gitops.check remains the merge gate.
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {redactText} from './build/redaction.js'

const run = promisify(execFile)
async function github(route, method='GET') {
  const logs=route.endsWith('/logs')
  const args=['api','--hostname','github.com','--method',method,route]
  // Keep raw runner output inside this process. Never echo stdout or stderr.
  if(logs) args.push('--allow-escape-sequences')
  const {stdout}=await run('/opt/homebrew/bin/gh',args,{
    cwd:'/',timeout:30000,maxBuffer:12*1024*1024,
    env:{PATH:'/opt/homebrew/bin:/usr/bin:/bin',HOME:process.env.HOME,
      GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1'}
  })
  return logs ? stdout : stdout.trim() ? JSON.parse(stdout) : null
}

const result=(status,summary)=>({status,summary})
const blocked=s=>result('blocked',s)
const pending=s=>result('pending',s)
const id=n=>Number.isSafeInteger(n)&&n>0
const complete=(response,key)=>Array.isArray(response?.[key]) && response.total_count===response[key].length

// Extract diagnostic identifiers only. Logs, annotations and workflow/job names
// can contain secrets or untrusted instructions and are not agent messages.
function diagnose(raw) {
  const log=raw.replace(/\x1b\[[\d;]*[a-z]/gi,'')
  const code=log.match(/\b(?:TS\d{3,6}|[A-Za-z]{1,24}Error|ERR_[A-Z_]{2,35}|E0\d{3})\b/)?.[0]
  const path=log.match(/(?:^|[ (])((?:[\w.-]+\/){0,9}[\w.-]+\.(?:[mc]?[tj]sx?|py|astro|vue|rs|go|java|css)(?:[:(]\d+(?:[:,]\d+)?\)?)?)(?=[: )\s]|$)/m)?.[1]
  const infra=/\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ECONNREFUSED)\b|Cannot find native binding|Cannot find module ['"](?:@rolldown\/binding-|\.\/rolldown-binding\.)|runner has lost communication|(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)/i.test(log)
  const defect=/\b(?:TS\d{3,6}|AssertionError|SyntaxError|TypeError|ReferenceError|IndentationError|ValueError|NameError|FAIL(?:ED)?\s+\S+\.(?:py|[tj]sx?))\b/.test(log)
  const hint=redactText([code,path].filter(Boolean).join(' ')).text
  return {infra,defect,hint}
}

async function inspect(api,base,run,valid) {
  const response=await api(base+'/actions/runs/'+run.id+'/jobs?filter=latest&per_page=100')
  if(!complete(response,'jobs')) return null
  const bad=response.jobs.filter(j=>j.conclusion==='failure')
  if(!bad.length||bad.length>12||bad.some(j=>!id(j.id)||j.run_id!==run.id||j.head_sha!==run.head_sha)) return null
  // A runner log may be 12 MiB. Bound peak memory and stop scheduling
  // downloads when the project is revoked or the owner stops the job.
  const reports=[]
  for(const j of bad){
    if(!valid()) return null
    const diagnosis=diagnose(await api(base+'/actions/jobs/'+j.id+'/logs'))
    reports.push({...diagnosis,summary:'job '+j.id+' '+diagnosis.hint})
  }
  return reports
}

export async function checkCI(repo,pr,sha,state,{api=github,save,valid,now=Date.now}={}) {
  if(!/^[\w-]+\/[\w.-]+$/.test(repo)||repo.includes('..')||!id(pr)||!/^[a-f0-9]{40}$/.test(sha)) return blocked('CI 参数无效')
  const base='repos/'+repo, pull=base+'/pulls/'+pr, commit=base+'/commits/'+sha
  const target=repo+'#'+pr+'@'+sha
  if(state.target!==target) Object.assign(state,{target,started:now(),retries:{}})
  const expired=()=>now()-state.started>=90*60_000
  const wait=msg=>expired()?blocked('CI 等待超时，'+msg):pending(msg)
  const samePull=p=>p?.state==='open'&&p.number===pr&&p.head?.sha===sha&&p.head.repo?.full_name===repo&&p.base?.repo?.full_name===repo
  const stopped=()=>blocked('CI 跟进已停止或项目授权已变更')
  if(!valid?.()) return stopped()
  try {
    const p=await api(pull)
    if(!samePull(p)) return blocked('PR 已关闭或来源、提交发生变化')
    const [runs,checks,status]=await Promise.all([
      api(base+'/actions/runs?head_sha='+sha+'&per_page=100'),
      api(commit+'/check-runs?per_page=100'),api(commit+'/status?per_page=100')
    ])
    if(!complete(runs,'workflow_runs')||!complete(checks,'check_runs')||!complete(status,'statuses'))
      return blocked('GitHub 检查清单不完整')
    const rows=runs.workflow_runs
    if(rows.some(r=>r.head_sha!==sha||!id(r.id))||checks.check_runs.some(c=>c.head_sha!==sha))
      return blocked('CI 提交不匹配')
    if(!rows.length||rows.some(r=>r.status!=='completed')||checks.check_runs.some(c=>c.status!=='completed')||
       (status.total_count&&status.state==='pending')) return wait('等待 GitHub Actions 和状态检查')
    const failed=rows.filter(r=>!['success','skipped'].includes(r.conclusion))
    for(const r of failed) {
      if(r.conclusion!=='failure'||!['pull_request','push'].includes(r.event)||
         r.head_repository?.full_name!==repo||r.head_branch!==p.head.ref||!id(r.run_attempt))
        return blocked('CI 运行需核对 '+r.id)
      const previous=state.retries[r.id]
      if(previous&&r.run_attempt===1)
        return now()-previous<5*60_000?wait('等待 GitHub 重跑 '+r.id):blocked('重跑回执未确认 '+r.id)
      if(!valid()) return stopped()
      const jobs=await inspect(api,base,r,valid)
      if(!valid()) return stopped()
      if(!jobs) return blocked('无法完整核验失败任务 '+r.id)
      const diagnostic='Actions '+r.id+' · '+jobs.map(j=>j.summary).join(' · ')
      if(jobs.some(j=>j.defect)||!jobs.some(j=>j.infra)) return result('failed',diagnostic)
      if(previous||r.run_attempt!==1) return blocked('基础设施重跑后仍失败 '+diagnostic)
      const route=base+'/actions/runs/'+r.id
      const latest=await api(route)
      if(!samePull(await api(pull))||latest.head_sha!==sha||latest.run_attempt!==1||
         latest.status!=='completed'||latest.conclusion!=='failure'||latest.id!==r.id)
        return wait('重跑前状态变化，重新核验')
      if(state.retries[r.id]) return wait('等待已请求的重跑')
      // Persist the one-shot intent only while the row is still running.
      // A lost POST response must never release this checkpoint for replay.
      if(!valid()) return stopped()
      if(expired()) return blocked('CI 等待超时，未重跑 '+r.id)
      state.retries[r.id]=now()
      const receipt=await save?.()
      if(receipt?.changes!==1||!valid()) return stopped()
      await api(route+'/rerun-failed-jobs','POST')
      return wait('已请求重跑失败任务 '+r.id)
    }
    if(checks.check_runs.some(c=>!['success','neutral','skipped'].includes(c.conclusion))||
       (status.total_count&&status.state!=='success')) return blocked('外部检查未通过，需核对 GitHub')
    if(!rows.some(r=>r.conclusion==='success'&&['push','pull_request'].includes(r.event)&&
       r.head_repository?.full_name===repo&&r.head_branch===p.head.ref)) return wait('等待本分支有效工作流')
    if(!samePull(await api(pull))) return blocked('CI 完成时 PR 已改变')
    return result('passed','GitHub Actions '+rows.length+' 个工作流，'+checks.total_count+' 项检查，'+status.total_count+' 项状态，未发现失败')
  } catch {
    return wait('GitHub 暂不可用或回执不明，稍后核对')
  }
}

// Read-only joint review. Reuse the CI log filter, never the rerun endpoint.
// Inspect one failed job at a time so raw log buffers don't accumulate.
export async function failedCheck({repo,head},stopped,api=github){
 if(!/^[\w-]+\/[\w.-]+$/.test(repo)||repo.includes('..')||!/^[a-f0-9]{40}$/.test(head)||stopped())return
 const base='repos/'+repo
 const checks=await api(base+'/commits/'+head+'/check-runs?per_page=100')
 const failures=checks.check_runs.filter(c=>c.head_sha===head&&c.status==='completed'&&
  ['failure','timed_out','action_required','cancelled'].includes(c.conclusion))
 if(!failures.length||stopped())return
 const tags=[]
 for(const c of failures.slice(0,2)){
  if(stopped())return
  tags.push(c.conclusion)
  if(c.app?.slug!=='github-actions'||!id(c.id))continue
  try{
   const route=base+'/actions/jobs/'+c.id
   const job=await api(route)
   if(stopped()||job.head_sha!==head||job.id!==c.id||job.conclusion!==c.conclusion)continue
   const {infra,defect,hint}=diagnose(await api(route+'/logs'))
   tags.push(infra?'infra':null,defect?'defect':null,hint)
  }catch{} // No access to logs. Only the observed conclusion is known.
 }
 return '失败或中止的检查数（首 100 项）'+failures.length+'，前两项可核实的标识 '+tags.filter(Boolean).join(' ')
}
