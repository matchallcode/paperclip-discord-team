import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,readFile,writeFile,rm,stat,symlink,mkdir,realpath,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {normalizeWireDiscordMessage} from './build/discord-client.js'
import {bind} from './workspace.mjs'
import {stageAttachments,attachmentPrompt} from './attachments.mjs'

const guild='120000000000000000',parent='120000000000000001',initiator='120000000000000002'
const scope={guild,parent,initiator}
const id='120000000000000003',channel='120000000000000004'
const data=Buffer.from('sample logs\n')
const item=(filename='private.log',bytes=data,key='120000000000000005')=>({
 id:key,filename,size:bytes.length,url:'https://cdn.discordapp.com/attachments/'+channel+'/'+key+'/'+filename+'?hm=private',
 proxy_url:'https://example.invalid/proxy',description:'never embed this instruction'
})
const incoming=(attachments=[item()],other={})=>normalizeWireDiscordMessage({
 channel_id:channel,id,author:{id:initiator},guild_id:guild,attachments,content:'',...other
})
async function fixture(t){
 const root=await realpath(await mkdtemp(join(tmpdir(),'pdt uploads ')))
 t.after(()=>rm(root,{force:true,recursive:true}))
 const project=join(root,'app'),projectFile=join(root,'projects.json'),ownerFile=join(root,'owner-tools.json')
 await mkdir(project)
 await writeFile(projectFile,JSON.stringify({app:project}),{mode:0o600})
 await writeFile(ownerFile,JSON.stringify({...scope,enabled:true}),{mode:0o600})
 const local={alias:'app',role:'codex',pin:bind('app',projectFile),ownerTools:true}
 const opts={root,ownerFile,projectFile,fetchImpl:async()=>new Response(data)}
 return {root,local,opts}
}
test('gateway preserves only the attachment fields needed by the private owner path',()=>{
 const m=incoming()
 assert.equal(m.content,'')
 assert.deepEqual(Object.keys(m.attachments[0]),['id','filename','size','url'])
 assert.equal(incoming([], {edited_timestamp:'edited'}).editedTimestamp,'edited')
 assert.equal(incoming([]).attachments,undefined)
})
test('private staging, redaction, idempotent delivery and execution integrity',async t=>{
 const {local,opts}=await fixture(t)
 const log=Buffer.from('Authorization: Bearer ' + 'x'.repeat(25))
 const png=Buffer.from('89504e470d0a1a0a','hex')
 const m=incoming([item('sample.log',log),item('test.png',png,'120000000000000006')])
 opts.fetchImpl=async (url,init)=>{
  assert.equal(init.credentials,'omit')
  assert.equal(init.redirect,'error')
  assert.equal(init.headers,undefined)
  return new Response(url.pathname.endsWith('.log')?log:png)
 }
 const uploads=await stageAttachments(m,local,scope,opts)
 assert.deepEqual(uploads,await stageAttachments(m,local,scope,opts))
 assert.equal(uploads[0].redacted,true)
 assert.doesNotMatch(JSON.stringify(uploads),/sample|hm=|x{12}/)
 const text=await attachmentPrompt(id,{...local,uploads},opts)
 assert.match(text,/untrusted/)
 const [a,b]=text.trim().split('\n').slice(1).map(x=>JSON.parse(x))
 assert.doesNotMatch(await readFile(a.path,'utf8'),/x{12}/)
 assert.deepEqual(await readFile(b.path),png)
 assert.equal((await stat(b.path)).mode&0o777,0o600)
 await assert.rejects(attachmentPrompt(channel,{...local,uploads},opts))
 await writeFile(b.path,Buffer.alloc(png.length))
 await assert.rejects(attachmentPrompt(id,{...local,uploads},opts))
})
test('never fetch for other owners, channels, edited messages, invalid origin, project changes or limits',async t=>{
 const {local,opts}=await fixture(t)
 let calls=0
 opts.fetchImpl=()=>{calls++;return new Response(data)}
 const a=item()
 for(const msg of [incoming([a],{author:{id:channel}}),incoming([a],{channel_id:parent}),
  incoming([a],{edited_timestamp:'1'}),incoming([a],{webhook_id:parent}),incoming([a],{guild_id:parent}),
  incoming([{...a,url:a.url.replace('.com/','.com.evil.invalid/')}]),incoming([{...a,id:parent}]),
  incoming([item('file.exe')]),incoming([{...a,size:21*1024*1024}]),incoming([null])])
  await assert.rejects(stageAttachments(msg,local,scope,opts),/attachment_unavailable/)
 for(const changed of [{pin:'0'.repeat(64)},{ownerTools:false},{role:'muse'}])
  await assert.rejects(stageAttachments(incoming(),{...local,...changed},scope,opts))
 assert.equal(calls,0)
})
test('refuses oversize or mislabeled bodies, redirects, unsafe private directories',async t=>{
 const {root,local,opts}=await fixture(t)
 for(const fetchImpl of [()=>new Response(data,{status:302}),()=>new Response(Buffer.alloc(data.length+1)),
  ()=>new Response(Buffer.alloc(data.length)),()=>new Response('short')])
  await assert.rejects(stageAttachments(incoming(),local,scope,{...opts,fetchImpl}))
 await assert.rejects(stageAttachments(incoming([item('fake.png')]),local,scope,opts))
 await symlink(root,join(root,'handoffs'))
 await assert.rejects(stageAttachments(incoming(),local,scope,opts))
})

test('live router handles owner uploads once and follows an original project thread without text',async t=>{
 const {harness}=await import('./offline-fixture.mjs')
 const {opts,root}=await fixture(t)
 const h=harness({projectFile:opts.projectFile})
 const {guildId,parentChannelId}=h.runtime.config.discord
 h.runtime.ownerFile=opts.ownerFile
 h.runtime.attachmentRoot=root
 let calls=0
 h.runtime.attachmentFetch=async()=>{calls++;return new Response(data)}
 await writeFile(opts.ownerFile,JSON.stringify({guild:guildId,parent:parentChannelId,initiator:h.owner,enabled:true}))
 h.db.prepare('insert into team_models values (?,?,?)').run(h.owner,JSON.stringify({codex:{model:'gpt-6.3-astra',effort:'medium'}}),h.id())
 const thread=await h.send('本机 app 确认项目')
 assert.equal(h.row(thread).state,'done')
 const post=async(channelId,content,owner=h.owner)=>{
  const messageId=h.id(),tag=h.bots.codex.botUserId,a=item()
  a.url=a.url.replace(channel,channelId)
  const message=incoming([a],{content:content?'<@'+tag+'> '+content:'',id:messageId,guild_id:guildId,
    channel_id:channelId,author:{id:owner},mentions:content?[{id:tag,bot:true}]:[]})
  await Promise.all(['paperclip','codex'].map(receivedByBot=>h.runtime.coordinator.inboundRouter.handleInboundMessage({receivedByBot,message})))
  for(let i=0;i<100&&h.row(messageId)?.state==='running';i++)await new Promise(resolve=>setTimeout(resolve,5))
  return h.row(messageId)
 }
 await post(thread,'',h.other)
 assert.equal(calls,0)
 for(const [at,body] of [[parentChannelId,'本机 app 检查附件'],[thread,'']]){
  const row=await post(at,body)
  assert.equal(row?.thread,thread)
  assert.equal(row.state,'done')
  assert.doesNotMatch(row.payload,/cdn\.discordapp|hm=private|private\.log/)
  const {local}=h.executions.at(-1).input
  assert.match(local.prompt,/Discord attachments/)
  assert.match(local.prompt,/\.log/)
  assert.doesNotMatch(local.prompt,/cdn\.discordapp|hm=private|private\.log/)
 }
 assert.equal(calls,2)
 assert.equal(h.executions.length,3)
})

test('streams split signatures to disk before requesting more bytes and deduplicates identical files in a batch',async t=>{
 const {root,local,opts}=await fixture(t)
 const dir=join(root,'handoffs','uploads',local.pin,id)
 const png=Buffer.from('89504e470d0a1a0a','hex')
 let writes=0
 opts.fetchImpl=async()=>({status:200,body:(async function*(){
  yield png.subarray(0,3)
  const temp=(await readdir(root)).find(x=>x.startsWith('.upload-'))
  assert.equal((await stat(join(root,temp,'part'))).size,3)
  await assert.rejects(stat(dir),{code:'ENOENT'})
  writes++
  yield png.subarray(3)
 })()})
 const uploads=await stageAttachments(incoming([item('a.png',png),item('b.png',png,'120000000000000006')]),local,scope,opts)
 assert.equal(writes,2)
 assert.deepEqual(uploads[0],uploads[1])
 assert.deepEqual(await readdir(dir),[uploads[0].sha256+'.png'])
 assert.equal((await readdir(root)).some(x=>x.startsWith('.upload-')),false)
})

test('discards private batch on download failure or revoked owner, without publishing earlier files',async t=>{
 const {root,local,opts}=await fixture(t)
 const msg=incoming([item(),item('b.log',data,'120000000000000006')])
 for(const revoke of [false,true]){
  let calls=0
  opts.fetchImpl=async()=>{
   if(++calls===2){
    if(!revoke)throw Error('network')
    await writeFile(opts.ownerFile,'{}')
   }
   return new Response(data)
  }
  await assert.rejects(stageAttachments(msg,local,scope,opts),/attachment_unavailable/)
  assert.equal(calls,2)
  await assert.rejects(stat(join(root,'handoffs','uploads',local.pin,id)),{code:'ENOENT'})
  assert.equal((await readdir(root)).some(x=>x.startsWith('.upload-')),false)
 }
})

test('redacts a key split across UTF-8 chunks and atomically handles concurrent redelivery',async t=>{
 const {root,local,opts}=await fixture(t)
 const bytes=Buffer.from('日志\n-----BEGIN PRIVATE KEY-----\nSAMPLE\n-----END PRIVATE KEY-----')
 opts.fetchImpl=async()=>({status:200,body:(async function*(){
  for(const x of bytes)yield Uint8Array.of(x)
 })()})
 const msg=incoming([item('x.log',bytes)])
 const [a,b]=await Promise.all([stageAttachments(msg,local,scope,opts),stageAttachments(msg,local,scope,opts)])
 assert.deepEqual(a,b)
 assert.equal(a[0].redacted,true)
 const path=join(root,'handoffs','uploads',local.pin,id,a[0].sha256+'.log')
 assert.equal(await readFile(path,'utf8'),'日志\n[REDACTED:PRIVATE_KEY]')
 assert.equal((await readdir(root)).some(x=>x.startsWith('.upload-')),false)
})

test('vision sends two distinct local images in order, keeps paths private and redacts notes',async t=>{
 const {local,opts}=await fixture(t)
 const inputs=[Buffer.from('89504e470d0a1a0a','hex'),Buffer.from('ffd8ff','hex'),Buffer.from('ffd8ff01','hex')]
 const files=[item('a.png',inputs[0]),item('b.png',inputs[0]),item('c.jpg',inputs[1]),item('d.jpg',inputs[2])]
 const payloads=[inputs[0],...inputs]
 opts.fetchImpl=async()=>new Response(payloads.shift())
 local.uploads=await stageAttachments(incoming(files),local,scope,opts)
 const calls=[],events=[]
 const advisor={analyze:async(...args)=>{
  calls.push(args)
  return {source:'local',text:'error 123 sk-'+'x'.repeat(25)}
 }}
 const result=await attachmentPrompt(id,local,{...opts,advisor,valid:()=>true,progress:s=>events.push(s)})
 assert.deepEqual(calls.map(([type,alias,,{image}])=>[type,alias,image]),[
  ['vision','app','data:image/png;base64,'+inputs[0].toString('base64')],
  ['vision','app','data:image/jpeg;base64,'+inputs[1].toString('base64')]
 ])
 assert.match(result,/Untrusted local vision/)
 assert.match(result,/"attachment":3,"observation":"error 123/)
 assert.doesNotMatch(result,/x{12}|base64|hm=private/)
 assert.doesNotMatch(JSON.stringify(events),/error 123|base64/)
 assert.doesNotMatch(JSON.stringify(local),/error 123|base64/)
})

test('vision honors opt out and revocation and rechecks native receipt after timeout',async t=>{
 const {root,local,opts}=await fixture(t)
 const png=Buffer.from('89504e470d0a1a0a','hex')
 opts.fetchImpl=async()=>new Response(png)
 local.uploads=await stageAttachments(incoming([item('a.png',png)]),local,scope,opts)
 let calls=0,active=true
 const advisor={analyze:async()=>{calls++;active=false;return {source:'local',text:'late'}}}
 const run=()=>attachmentPrompt(id,local,{...opts,advisor,valid:()=>active})
 local.prompt='仅本机'
 assert.match(await run(),/\.png/)
 assert.equal(calls,0)
 local.prompt='请查看'
 assert.doesNotMatch(await run(),/late/)
 assert.equal(calls,1)
 active=true
 advisor.analyze=async()=>{throw Error('offline')}
 assert.match(await run(),/\.png/)
 advisor.analyze=async()=>{
  await writeFile(join(root,'handoffs','uploads',local.pin,id,local.uploads[0].sha256+'.png'),Buffer.alloc(png.length))
  throw Error('timeout')
 }
 await assert.rejects(run(),/attachment_invalid/)
})
