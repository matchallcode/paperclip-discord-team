import assert from 'node:assert/strict'
import test from 'node:test'
import {realpath,mkdtemp,writeFile,rm} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {bind} from './workspace.mjs'
import {stageAttachments} from './attachments.mjs'
import {qwenInput} from './qwen-input.mjs'

async function fixture(t){
 const root=await realpath(await mkdtemp(join(tmpdir(),'pi-input-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const projectFile=join(root,'projects.json')
 await writeFile(projectFile,JSON.stringify({demo:root}),{mode:0o600})
 return {alias:'demo',pin:bind('demo',projectFile),projectFile,attachmentRoot:root,message:'120000000000000003',prompt:'你好'}
}
test('ordinary chat does not read a diff, explicit changes include staged and unstaged edits but omit credentials',async t=>{
 const input=await fixture(t),cwd=input.attachmentRoot
 const git=(...args)=>execFileSync('/usr/bin/git',['-c','user.name=test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false',...args],{cwd})
 git('init','-q')
 for(const path of ['a','b','.env'])await writeFile(join(cwd,path),'before')
 git('add','a','b','.env')
 git('commit','-qm','base')
 const empty=await qwenInput({...input,prompt:'检查未提交差异'})
 assert.match(empty.answer,/已跟踪变更 0 个.*未跟踪文件 1 个/)
 assert.doesNotMatch(empty.answer,/projects.json/)
 await writeFile(join(cwd,'a'),'new a')
 git('add','a')
 await writeFile(join(cwd,'b'),'new b')
 await writeFile(join(cwd,'.env'),'never forward')
 assert.equal((await qwenInput(input)).extra,'')
 const {extra}=await qwenInput({...input,prompt:'帮我检查未提交差异'})
 const count=await qwenInput({...input,prompt:'只报告未提交差异的数量'})
 assert.match(count.answer,/已跟踪变更 3 个.*未跟踪文件 1 个/)
 assert.equal(count.extra,undefined)
 assert.match(extra,/new a/)
 assert.match(extra,/new b/)
 assert.doesNotMatch(extra,/never forward/)
 await assert.rejects(qwenInput({...input,pin:'bad'}),/scope/)
})
test('Pi uses staged log and image bytes and rejects post-staging tampering',async t=>{
 const input=await fixture(t),root=input.attachmentRoot
 const scope={guild:'120000000000000000',parent:'120000000000000001',initiator:'120000000000000002'}
 const ownerFile=join(root,'owner.json')
 await writeFile(ownerFile,JSON.stringify({...scope,enabled:true}),{mode:0o600})
 const payload=[Buffer.from('build failed'),Buffer.from('89504e470d0a1a0a','hex')]
 const attachments=['a.log','b.png'].map((filename,i)=>{
  const id='12000000000000001'+i
  return {id,filename,size:payload[i].length,url:'https://cdn.discordapp.com/attachments/'+scope.parent+'/'+id+'/'+filename+'?private'}
 })
 const m={guildId:scope.guild,id:input.message,channelId:scope.parent,author:{id:scope.initiator},attachments}
 let j=0
 input.attachments=await stageAttachments(m,{...input,role:'codex',ownerTools:true},scope,
  {ownerFile,projectFile:input.projectFile,root,fetchImpl:async()=>new Response(payload[j++])})
 const result=await qwenInput(input)
 assert.match(result.extra,/build failed/)
 assert.doesNotMatch(result.extra,/private|cdn\.discordapp/)
 assert.deepEqual(result.images,[{type:'image',mimeType:'image/png',data:payload[1].toString('base64')}])
 await writeFile(join(root,'handoffs','uploads',input.pin,input.message,input.attachments[0].sha256+'.log'),'fake failure')
 await assert.rejects(qwenInput(input),/attachment_invalid/)
})
test('GitHub requests require the shared pinned review route',async t=>{
 const input=await fixture(t)
 for(const prompt of ['审查最新 PR','review demo PR #123']){
  await assert.rejects(qwenInput({...input,prompt,mode:'review'}),/qwen_review_route/)
 }
})
test('a request for selected findings or a mixed request always reaches the reviewer',async t=>{
 const input=await fixture(t),cwd=input.attachmentRoot
 const git=(...args)=>execFileSync('/usr/bin/git',['-c','user.name=test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false',...args],{cwd})
 git('init','-q')
 const file=join(cwd,'pages[slug].ts')
 await writeFile(file,'const value=1\n')
 git('add','pages[slug].ts')
 git('commit','-qm','base')
 await writeFile(file,'const value=2\n')
 git('add','pages[slug].ts')
 const ask=prompt=>qwenInput({...input,prompt,mode:'review'})
 for(const prompt of ['审查未提交差异，只报告 P1 问题','只报告未提交的风险数量','未提交改了多少个文件，并审查问题','review staged diff, report bug count only']){
  const result=await ask(prompt)
  assert.match(result.extra,/\+const value=2/)
  assert.equal(result.answer,undefined)
 }
 await writeFile(file,'const value=1\n')
 for(const prompt of ['审查已暂存变更','review git diff --cached','review staged changes']){
  const staged=await ask(prompt)
  assert.match(staged.extra,/\+const value=2/)
  assert.match(staged.evidence,/暂存区相对 HEAD/)
 }
 for(const prompt of ['审查未暂存变更','review unstaged changes','review git diff']){
  const unstaged=await ask(prompt)
  assert.match(unstaged.extra,/\+const value=1/)
  assert.match(unstaged.evidence,/工作区相对暂存区/)
 }
 const both=await ask('审查已暂存和未暂存变更')
 assert.match(both.extra,/\+const value=1/)
 assert.match(both.extra,/\+const value=2/)
 assert.match((await ask('只报告未提交差异的数量')).answer,/已跟踪变更 0 个/)
 assert.match((await ask('只报告已暂存变更数量')).answer,/已跟踪变更 1 个/)
})
