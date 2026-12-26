import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,realpathSync,mkdirSync,symlinkSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {compact,execute,runQwen} from './qwen-pi.mjs'
import {operation,noOverwrite,codingTools} from './qwen-effects.mjs'
import {bind} from './workspace.mjs'
import {Readable} from 'node:stream'
import {setTimeout as wait} from 'node:timers/promises'

test('Pi refuses a non-wired endpoint with no cloud retry',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'offline-pi-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 writeFileSync(join(dir,'coordinator.json'),JSON.stringify({local:{model:'bad',baseUrl:'https://example.invalid/v1'},cloud:{enabled:true}}),{mode:0o600})
 assert.deepEqual(await runQwen({stopped:()=>false},dir),{error:'qwen_setup'})
})
test('stop before launch never opens a worker',async()=>{
 assert.deepEqual(await runQwen({stopped:()=>true}),{error:'stopped'})
})

test('long context keeps initial request and paired calls, replaces older batches with a bounded log',()=>{
 const messages=['system','user','assistant','toolResult','assistant','toolResult','toolResult'].map((role,i)=>
  ({role,content:i===3?'x'.repeat(32000):String(i)}))
 const result=compact(messages,'step')
 assert.deepEqual(result.map(x=>x.role),['system','user','user','assistant','toolResult','toolResult'])
 assert.equal(result[1].content,'1')
 assert.match(result[2].content,/step/)
 assert.deepEqual(result.slice(-3),messages.slice(-3))
})

function fixture(t){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'pi-tools-')))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 const cwd=join(root,'work')
 mkdirSync(cwd)
 writeFileSync(join(root,'coordinator.json'),JSON.stringify({local:{model:'test',baseUrl:'http://10.10.10.2:12345/v1'}}),{mode:0o600})
 writeFileSync(join(root,'projects.json'),JSON.stringify({demo:root}),{mode:0o600})
 return {alias:'demo',pin:bind('demo',join(root,'projects.json')),root,cwd,prompt:'test',mode:'develop'}
}

test('development fails closed without a durable writer, with a busy checkpoint or after rebinding',async t=>{
 const input=fixture(t)
 assert.deepEqual(await runQwen(input,input.root),{error:'qwen_setup'})
 for(const changes of [{checkpoint:{phase:'busy'}},{pin:'old'},{snapshotOnly:true}]){
  assert.deepEqual(await runQwen({...input,...changes,onCheckpoint:assert.fail},input.root),{error:'qwen_setup'})
 }
})

// Set PDT_PI_HARNESS to the isolated runtime dependency directory to exercise
// the real upstream tools. Only model SSE is stubbed. No model or keys needed.
if(process.env.PDT_PI_HARNESS){
 function sdk(t){
  const input=fixture(t)
  symlinkSync(process.env.PDT_PI_HARNESS,join(input.root,'pi-harness'))
  return input
 }
 function fakeModel(calls,payloads){
  return async(_url,opts)=>{
   const body=JSON.parse(opts.body)
   payloads.push(body)
   const c=calls.shift()
   const chunk=(delta,finish_reason=null)=>'data: '+JSON.stringify({id:'ch',object:'chat.completion.chunk',
    created:1710000000,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n'
   const data=chunk({role:'assistant'})+chunk(c?{tool_calls:[{index:0,id:'call'+payloads.length,
    type:'function',function:{name:c[0],arguments:JSON.stringify(c[1])}}]}:{content:'ok'})+
    chunk({},c?'tool_calls':'stop')+'data: [DONE]\n\n'
   return {status:200,body:Readable.from([Buffer.from(data)])}
  }
 }
 for(const suffix of ['','; exit 1'])test('resumed Pi skips already attempted append, even after partial failure '+suffix,async t=>{
  const input=sdk(t),events=[],payloads=[]
  const command='echo marker >> audit.txt'+suffix
  const run=(checkpoint,calls)=>execute({...input,checkpoint},m=>events.push(m),{transport:fakeModel(calls,payloads)})
  await run(undefined,[['bash',{command}]])
  const {checkpoint}=events.at(-1)
  assert.equal(checkpoint.effects[events[0].checkpoint.intent],suffix?-1:1)
  assert.doesNotMatch(JSON.stringify(checkpoint),/marker|audit.txt/)
  const resumed=await run(checkpoint,[['bash',{command,timeout:2}],['bash',{command:'printf new'}]])
  assert.match(resumed.answer,/跳过 1 次/)
  assert.match(payloads.at(-2).messages.at(-1).content,suffix?/曾报错/:/已完成/)
  assert.equal(payloads.at(-1).messages.at(-1).content,'new')
  assert.equal(readFileSync(join(input.cwd,'audit.txt'),'utf8'),'marker\n')
  await run(undefined,[['bash',{command}]])
  assert.equal(readFileSync(join(input.cwd,'audit.txt'),'utf8'),'marker\nmarker\n')
 })
 test('Pi desktop exclusive mode preserves original files and disallows edit and bash',async t=>{
  const input=sdk(t),events=[],payloads=[]
  const path=join(input.cwd,'one.txt')
  const transport=fakeModel([['write',{path,content:'first'}],['write',{path,content:'again'}],
    ['bash',{command:'printf oops > '+path}]],payloads)
  const prompt='创建文本，禁止覆盖'
  const answer=await execute({...input,prompt,alias:null,pin:null,mode:'chat',desktop:true},m=>events.push(m),{transport})
  assert.match(answer.answer,/原文件未覆盖/)
  assert.equal(events.at(-1).checkpoint.exclusive,true)
  assert.deepEqual(payloads[0].tools.map(x=>x.function.name).sort(),['read','screen','write'])
  assert.match(payloads[2].messages.at(-1).content,/EEXIST/)
  assert.equal(readFileSync(path,'utf8'),'first')
 })
 test('old checkpoints with opaque effects and exhausted receipts never reopen a command',async t=>{
  const input=sdk(t),checkpoint={phase:'ready',steps:2,history:'1 bash done'}
  assert.deepEqual(await execute({...input,checkpoint},assert.fail,{transport:assert.fail}),{error:'uncertain'})
  checkpoint.effects=Object.fromEntries(Array.from({length:512},(_,i)=>[i,i+1]))
  const transport=fakeModel([['bash',{command:'touch unexpected'}]],[])
  assert.deepEqual(await execute({...input,checkpoint},assert.fail,{transport}),{error:'qwen_limit'})
  assert.equal(existsSync(join(input.cwd,'unexpected')),false)
 })
 test('Pi SDK writes, edits and runs a test, with an acknowledged boundary for each operation',async t=>{
  const input=sdk(t),events=[],payloads=[]
  const transport=fakeModel([['write',{path:'a.txt',content:'one'}],
   ['edit',{path:'a.txt',edits:[{oldText:'one',newText:'two'}]}],['bash',{command:'cat a.txt'}]],payloads)
  assert.deepEqual(await execute(input,m=>events.push(m),{transport}),{answer:'ok'})
  assert.equal(readFileSync(join(input.cwd,'a.txt'),'utf8'),'two')
  assert.equal(payloads.at(-1).messages.at(-1).content,'two')
  assert.deepEqual(events.map(x=>x.checkpoint?.phase||x.tool),
   ['busy','write','ready','busy','edit','ready','busy','bash','ready'])
 })
 test('a rejected durable intent cannot write',async t=>{
  const input=sdk(t)
  const transport=fakeModel([['write',{path:'no.txt',content:'one'}]],[])
  const answer=await execute(input,async()=>{throw Error('rejected')},{transport})
  assert.ok(answer.error)
  assert.equal(existsSync(join(input.cwd,'no.txt')),false)
 })
 test('ordinary assistant and isolated PR reviewer have no project tools, attachments are native image blocks',async t=>{
  const input=sdk(t)
  for(const props of [{mode:'review',snapshotOnly:true},{mode:'chat',alias:null,pin:null}]){
   const requests=[],transport=fakeModel([],requests)
   const images=[{type:'image',data:'AQID',mimeType:'image/png'}]
   assert.deepEqual(await execute({...input,...props,images},assert.fail,{transport}),{answer:'ok'})
   assert.equal(requests[0].tools?.length||0,0)
   assert.equal(requests[0].messages.at(-1).content.at(-1).image_url.url,'data:image/png;base64,AQID')
  }
 })
 test('desktop exposes Pi tools from HOME, with no filenames in checkpoints',async t=>{
  const input=sdk(t),requests=[],events=[]
  const transport=fakeModel([['bash',{command:'printf desktop'}]],requests)
  assert.deepEqual(await execute({...input,alias:null,pin:null,mode:'chat',desktop:true},m=>events.push(m),{transport}),{answer:'ok'})
  assert.deepEqual(requests[0].tools.map(x=>x.function.name).sort(),['bash','edit','read','screen','write'])
  assert.equal(requests[1].messages.at(-1).content,'desktop')
  assert.deepEqual(events.map(x=>x.checkpoint?.phase||x.tool),['busy','bash','ready'])
  assert.doesNotMatch(JSON.stringify(events),/printf/)
 })
 test('prior commands are only available through explicit thread recall',async t=>{
  const input=sdk(t),requests=[]
  const context='[{"request":"write old.txt","answer":"done"}]'
  const transport=fakeModel([['recall',{}]],requests)
  assert.deepEqual(await execute({...input,context,alias:null,pin:null,mode:'chat',desktop:true},()=>{},{transport}),{answer:'ok'})
  assert.doesNotMatch(JSON.stringify(requests[0].messages),/old.txt/)
  assert.match(JSON.stringify(requests[1].messages),/old.txt/)
 })
 test('Pi cancellation ends the shell and its active command',async t=>{
  const input=sdk(t),stop=new AbortController()
  const transport=fakeModel([['bash',{command:'echo $$ > child.pid; exec sleep 10'}]],[])
  const command=execute(input,()=>{},{transport,signal:stop.signal})
  const pidFile=join(input.cwd,'child.pid')
  for(let i=0;i<100&&!existsSync(pidFile);i++)await wait(25)
  stop.abort()
  assert.ok((await command).error)
  const pid=Number(readFileSync(pidFile,'utf8'))
  assert.ok(pid>0)
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
 })
}

test('desktop requests require a checkpoint handler and cannot widen a project review',async t=>{
 const input=fixture(t)
 assert.deepEqual(await runQwen({...input,alias:null,pin:null,mode:'chat',desktop:true},input.root),{error:'qwen_setup'})
 assert.deepEqual(await execute({...input,mode:'review',desktop:true},assert.fail),{error:'qwen_setup'})
})
test('only the most recent tool image is sent back',()=>{
 const img={type:'image',data:'pixels'}
 const result=compact([{role:'toolResult',content:[img]},{role:'toolResult',content:[img]}],'')
 assert.equal(result[0].content[0].type,'text')
 assert.equal(result[1].content[0],img)
})

test('a new screen does not evict the evidence of a completed write',()=>{
 const msgs=[{role:'user'},{role:'assistant'},{role:'toolResult',content:[{type:'text',text:'written'}]},
  {role:'assistant'},{role:'toolResult',content:[{type:'image',data:'x'.repeat(120000)}]},{role:'assistant'},{role:'toolResult',content:[]}]
 assert.deepEqual(compact(msgs,'write done'),msgs)
})

test('effect keys are independent of Pi call identity, path spelling and argument ordering',()=>{
 const edits=[{newText:'y',oldText:'x'}]
 assert.equal(operation('edit',{path:'x',edits},'/tmp'),operation('edit',{edits:[{oldText:'x',newText:'y'}],path:'./x'},'/tmp'))
 assert.notEqual(operation('write',{path:'x',content:'1'},'/tmp'),operation('write',{path:'x',content:'2'},'/tmp'))
 assert.equal(operation('read',{path:'x'},'/tmp'),undefined)
})

test('requested no-overwrite uses exclusive creation even under races and dangling symlinks',async t=>{
 for(const p of ['禁止覆盖','请勿覆盖','存在则跳过','never overwrite','no-clobber'])assert.ok(noOverwrite(p))
 assert.ok(!noOverwrite('写入文件并运行测试'))
 const {cwd}=fixture(t)
 const tools=codingTools((_,options)=>[{name:'write',...options.write}],cwd,true)
 const path=join(cwd,'x')
 const create=text=>tools[0].operations.writeFile(path,text)
 const results=await Promise.allSettled(['one','two'].map(create))
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
 assert.equal(results.find(x=>x.status==='rejected').reason.code,'EEXIST')
 rmSync(path)
 symlinkSync('missing',path)
 await assert.rejects(create('three'),{code:'EEXIST'})
 assert.equal(existsSync(join(cwd,'missing')),false)
})
