import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {repoTools} from './qwen-tools.mjs'

test('Pi reads regular blobs at one commit and filters literal grep, credentials and binary files',async t=>{
 const cwd=mkdtempSync(join(tmpdir(),'qwen-tools-'))
 t.after(()=>rmSync(cwd,{recursive:true,force:true}))
 const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd,encoding:'utf8'}).trim()
 const put=(path,value)=>writeFileSync(join(cwd,path),value)
 const commit=()=>{git('add','-f','.');git('-c','user.name=Unit','-c','user.email=test@example.org','commit','-qm','fixture')}
 git('init','-q')
 mkdirSync(join(cwd,'src'))
 put('src/main.js','needle\nsecond\nconst password = "hidden-value"\n'+ 'x'.repeat(7000))
 put('.env','needle')
 put('credentials.json','needle')
 put('binary','needle\0')
 put('key.txt','-----BEGIN PRIVATE KEY-----\nneedle')
 symlinkSync('/etc/passwd',join(cwd,'link'))
 commit()
 const {sha,tools}=await repoTools(cwd)
 assert.equal(sha,git('rev-parse','HEAD'))
 const call=(name,args,signal)=>tools.find(t=>t.name===name).execute('id',args,signal)
 const text=async(name,args)=>(await call(name,args)).content[0].text
 put('src/main.js','new')
 commit()
 assert.match(await text('list_files',{}),/src\//)
 assert.doesNotMatch(await text('list_files',{}),/credentials|env|link/)
 assert.equal(await text('list_files',{path:'src'}),'main.js')
 assert.equal(await text('search_code',{query:'second'}),'src/main.js')
 assert.equal(await text('search_code',{query:'needle.*'}),'[empty]')
 assert.doesNotMatch(await text('search_code',{query:'needle'}),/credentials|env|binary/)
 const body=await text('read_file',{path:'src/main.js',startLine:2})
 assert.match(body,/^2 second/)
 assert.doesNotMatch(body,/hidden-value/)
 assert.ok(body.length<6100)
 for(const path of ['../x','/etc/passwd','HEAD:src/main.js','link','key.txt','binary','credentials.json','.env'])
  assert.equal((await call('read_file',{path})).isError,true)
 assert.equal((await call('read_file',{path:'src/main.js'},AbortSignal.abort())).isError,true)
 await assert.rejects(repoTools(join(cwd,'src')),/project_root/)
})
