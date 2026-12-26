import test from 'node:test'
import assert from 'node:assert/strict'
import {updateCard,finalReport} from './progress-card.mjs'

function fixture(){
 const digest='b'.repeat(64)
 return {
  ack:'100',repo:{alias:'widget',repo:'org/widget',base:'main',baseSha:'a'.repeat(40),commands:[['team-scope','ci_select']]},
  roles:['codex','antigravity','claw'],plan:{proposal:'加强诊断',assignments:{codex:'实现'},reviewers:['claw'],paths:{codex:['lib.py']}},
  development:{result:{number:5,head:'c'.repeat(40),url:'https://github.com/org/widget/pull/5'}},
  moduleReview:{candidate:{digest,reviews:{codex:'PASS 兼容'},hashes:{'lib.py':digest},sessions:{codex:'aaaa1111-1111-1111-1111-111111111111'}},
   suite:{ok:true,digest,suites:1,counts:[{unittest:[13]}]},criteria:{claw:'异常状态'},decisions:{claw:'PASS'},
   findings:{claw:{digest,reason:'已检查错误路径'}}},
  ci:{summary:'CI 通过'}
 }
}
test('updates a single acknowledgment in order and suppresses unchanged and restored snapshots',async()=>{
 const d=fixture(),calls=[]
 let saves=0
 const opts={d,t:'200',phase:'互审',save:()=>saves++,discord:{editMessage:async(...args)=>calls.push(args)}}
 await Promise.all([updateCard(opts),updateCard(opts),updateCard({...opts,phase:'等待确认'})])
 assert.equal(saves,2)
 assert.deepEqual(calls[0].slice(0,3),['paperclip','200','100'])
 assert.match(calls[1][3].content,/等待确认/)
 assert.equal(await updateCard({...opts,d:structuredClone(d),phase:'等待确认'}),false)
 assert.equal(calls.length,2)
})
test('failed edits leave a retryable snapshot and do not create new messages',async()=>{
 const d=fixture(),discord={editMessage:async()=>{throw Error()}}
 assert.equal(await updateCard({d,t:'200',discord,phase:'测试'}),false)
 assert.equal(d.progressHash,undefined)
})
test('report uses evidence, omits native handles, private paths, links and secrets',()=>{
 const d=fixture()
 d.plan.proposal+=' <@123> /Users/example/secret https://invalid.example/ '+ 'ghp_'+'x'.repeat(24)
 d.moduleReview.repairHistory=[{candidate:'a'.repeat(64),feedback:{vetoes:{dot:'FIX 原异常遗漏'}}}]
 const report=finalReport(d,'123456789012345678')
 for(const text of ['FIX 原异常遗漏','已检查错误路径','PASS 兼容','lib.py','运行 13','CI 通过','org/widget/pull/5','codex-desktop.command','最终合并须由发起人确认'])
  assert.ok(report.includes(text),text)
 assert.doesNotMatch(report,/aaaa1111|ghp_|Users|invalid.example|@123/)
 d.moduleReview.candidate.digest='f'.repeat(64)
 d.development.result.url='https://invalid.example'
 assert.doesNotMatch(finalReport(d),/已检查错误路径|运行 13|invalid.example/)
})

test('report names only invited Grok and binds its reason to the reviewed candidate',()=>{
 const d=fixture()
 assert.doesNotMatch(finalReport(d),/Grok/)
 d.plan.reviewers.push('grok')
 d.plan.assignments.grok='检查异步异常'
 d.moduleReview.criteria.grok='调用失败有回归测试'
 d.moduleReview.findings.grok={digest:d.moduleReview.candidate.digest,reason:'失败路径已有断言'}
 d.moduleReview.decisions.grok='PASS'
 assert.match(finalReport(d),/Grok · 检查异步异常[\s\S]*Grok · 调用失败有回归测试[\s\S]*PASS · 失败路径已有断言/)
 d.moduleReview.candidate.digest='e'.repeat(64)
 assert.doesNotMatch(finalReport(d),/失败路径已有断言/)
})
