import test from 'node:test'
import assert from 'node:assert/strict'
import {assistantMode,automaticLocal,assist} from './qwen-assistant.mjs'

test('only positive current requests select developer tools',()=>{
 for(const question of ['请不要运行测试','如何修复代码？','我昨天编辑了 README，给我总结一下','只读看看修改','审查 PR #7','请帮我写一封邮件']){
  assert.notEqual(assistantMode(question),'develop',question)
 }
 for(const command of ['请运行 python3 -B -m unittest','请执行 ls','帮我跑一下测试','实际修复脚本并写单测']){
  assert.equal(assistantMode(command),'develop',command)
 }
 assert.equal(automaticLocal('帮忙概括一下'),true)
 for(const task of ['不要联网','设计跨模块架构','开发程序','审查 PR 11'])assert.equal(automaticLocal(task),false)
})

function mock(){
 return {q:{},input:{mode:'develop',prompt:'fix',progress:async()=>{},stopped:()=>false},
  prepare:async()=>({cwd:'/fixture'}),valid:()=>true,save:()=>({changes:1}),
  run:assert.fail,finish:assert.fail}
}
test('resume after verification reuses delivery and never executes uncertain writes',async()=>{
 const args=mock()
 args.q.phase='testing'
 assert.equal((await assist(args)).error,'uncertain')
 args.prepare=async()=>({done:{ok:true,summary:'tested sha'}})
 assert.deepEqual(await assist(args),{answer:'tested sha'})
 args.q.checkpoint={phase:'busy'}
 args.prepare=assert.fail
 assert.equal((await assist(args)).error,'uncertain')
})
test('test repair reuses one worktree, records failures and stops after one retry',async()=>{
 const inputs=[]
 let tests=0
 const args={...mock(),run:async options=>{
  inputs.push(options)
  await options.onCheckpoint({phase:'ready',steps:1})
  return {answer:'changed'}
 },finish:async()=>++tests===1?{ok:false,repairable:true,summary:'failed',diagnostic:'line 21'}:{ok:true,summary:'passed'}}
 assert.match((await assist(args)).answer,/passed/)
 assert.equal(inputs.length,2)
 assert.match(inputs[1].prompt,/line 21/)
 assert.equal(inputs[1].cwd,inputs[0].cwd)
 assert.equal(args.q.verified,true)
 assert.equal(args.q.checkpoint,undefined)
})
