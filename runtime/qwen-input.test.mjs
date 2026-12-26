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
