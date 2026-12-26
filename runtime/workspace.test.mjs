import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,writeFileSync,rmSync,mkdirSync,chmodSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {workspaceRequest} from './workspace.mjs'
import {harness} from './offline-fixture.mjs'
function setup(t){
 const root=realpathSync(mkdtempSync(tmpdir()+'/team-'))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 const projectFile=root+'/projects.json'
 writeFileSync(projectFile,JSON.stringify({demo:root}),{mode:0o600})
 const h=harness({projectFile})
 h.db.prepare('insert into team_models values (?,?,?)').run(h.owner,JSON.stringify({codex:{model:'gpt-6.3-astra',effort:'medium'}}),h.id())
 return {...h,root,projectFile}
}
function pick(h,t){
 const card=h.cards(t).at(-1)
 return {t,card,buttons:card.components[0].components}
}
test('workspace binds approvals and conversation to the original author',async t=>{
 const h=setup(t),thread=await h.send('本机 demo 编写多个模块')
 const card=pick(h,thread)
 await h.click(card,0,{userId:h.other})
 assert.equal(h.executions.length,0)
 await Promise.all([h.click(card),h.click(card)])
 await h.tick()
 assert.equal(h.executions.length,1)
 assert.equal(h.row(thread).state,'done')
 const msg=await h.send('继续 添加边界测试',thread,false)
 assert.equal(h.row(msg).state,'pending')
 await h.click(pick(h,thread));await h.tick()
 assert.equal(h.executions[1].input.local.session,'00000000-0000-4000-8000-000000000123')
 assert.equal(h.executions[1].input.local.prompt,'添加边界测试')
 assert.deepEqual(h.operations,[])
})
test('a changed binding blocks approved work and no invalid project falls through',async t=>{
 const h=setup(t)
 await h.send('本机 /tmp/demo 开发测试')
 assert.equal(h.calls.length,0)
 const thread=await h.send('本机 demo 执行测试')
 mkdirSync(h.root+'/next')
 writeFileSync(h.projectFile,JSON.stringify({demo:h.root+'/next'}))
 await h.click(pick(h,thread));await h.tick()
 assert.equal(h.row(thread).state,'attention')
 assert.equal(h.executions.length,0)
})
test('never take a path or session from the message',t=>{
 const h=setup(t),parse=s=>workspaceRequest(s,['antigravity'],null,h.projectFile)
 assert.throws(()=>parse('本机 ../app 运行'))
 assert.deepEqual(parse('本机 demo 运行 `python3 -B -m unittest test_square`').commands,['python3 -B -m unittest test_square'])
 chmodSync(h.projectFile,0o644)
 assert.throws(()=>parse('本机 demo 运行'))
})
for(const [kind,answer] of [['command',true],['edit',false]])test('native '+kind+' binds one decision to owner and card',async t=>{
 const h=setup(t),responses=[]
 h.flags.onExecute=async({permission,post})=>{
  await post('codex','dev1','已调用原生工具 · read_file')
  responses.push(await permission({kind,detail:'python3 -B -m unittest'}))
 }
 const thread=await h.send('本机 demo 修改和测试')
 await h.click(pick(h,thread));await h.tick()
 const card=pick(h,thread)
 assert.match(card.buttons[0].custom_id,/^team:cmd:once:/)
 for(const bad of [{userId:h.other},{messageId:h.id()},{channelId:h.id()},{guildId:h.id()},{receivedByBot:'codex'}])await h.click(card,0,bad)
 assert.deepEqual(responses,[])
 await Promise.all([h.click(card,answer?0:1),h.click(card,answer?1:0)])
 await h.tick()
 assert.deepEqual(responses,[answer])
 assert.equal(JSON.parse(h.row(thread).payload).development.permissions.length,1)
 assert.ok(h.edits.some(e=>e.payload.content.includes('read_file')))
})
test('sensitive and stopped native requests fail closed',async t=>{
 const h=setup(t),answers=[],controller=new AbortController()
 h.flags.onExecute=async({permission})=>{
  for(const detail of ['token=example','\nrm','/Users/test/file','safe'])answers.push(await permission({kind:'command',detail},controller.signal))
 }
 const thread=await h.send('本机 demo 检查')
 await h.click(pick(h,thread));await h.tick()
 assert.equal(h.cards(thread).length,2)
 controller.abort()
 await h.click(pick(h,thread));await h.tick()
 assert.deepEqual(answers,[false,false,false,false])
})
test('live timeline retains earlier pages and does not broadcast mentions',async()=>{
 const {timeline}=await import('./live.mjs')
 const pages=new Map()
 const push=timeline({
  async postMessage(role,t,{content}){const id=pages.size+1;pages.set(id,content);return {id}},
  async editMessage(role,t,id,{content}){pages.set(id,content)}
 },'codex','test','Codex',()=>false)
 await push('@everyone')
 for(let i=1;i<=29;i++)await push('step '+i,i===29)
 assert.equal(pages.size,3)
 const text=[...pages.values()].join('\n')
 assert.doesNotMatch(text,/@everyone/)
 assert.equal(text.match(/step /g).length,29)
})

test('trailing progress reaches Discord while a remote worker stays silent',async()=>{
 const {timeline}=await import('./live.mjs')
 const edits=[]
 const push=timeline({
  async postMessage(){return {id:'one'}},
  async editMessage(role,t,id,{content}){edits.push(content)}
 },'muse','test','Muse',()=>false)
 await push('started')
 await push('waiting')
 await new Promise(resolve=>setTimeout(resolve,1500))
 assert.equal(edits.length,1)
 assert.match(edits[0],/waiting/)
})

test('an explicit unknown alias or team switch never continues the previous local workspace',t=>{
 const h=setup(t)
 const previous={alias:'demo',role:'codex'}
 for(const text of ['本机 typo 写入','本机团队 demo 写入']){
  assert.throws(()=>workspaceRequest(text,['codex'],previous,h.projectFile))
 }
})

test('natural PR lookup reads the bound GitHub project with no write grant',async t=>{
 const h=setup(t),thread=await h.send('你来审核一下demo的最新的PR')
 assert.equal(h.executions.length,1)
 assert.deepEqual(h.executions[0].input.local.githubReview,{number:null})
 assert.equal(h.executions[0].input.local.network,undefined)
 assert.equal(h.cards(thread).length,0)
})
test('ordinary project mention waits for approval before native tool use',async t=>{
 const h=setup(t),thread=await h.send('帮我改一下 demo 的前端并跑测试')
 assert.equal(h.executions.length,0)
 await h.click(pick(h,thread))
 await h.tick()
 assert.equal(h.executions[0].input.local.network,true)
})

test('long review keeps the last finding and every page in the original thread',async t=>{
 const h=setup(t)
 const report=Array.from({length:460},(_,i)=>'审查项 '+i+' 实际核验文件和行为').join('\n')+'\n全文结束标记'
 h.flags.nativeAnswer=report
 const thread=await h.send('审核 demo PR 42')
 const messages=h.sent.filter(x=>x.channelId===thread&&x.role==='codex')
 assert.match(messages[0].content,/执行记录|实时进度/)
 const pages=messages.slice(1)
 assert.ok(pages.length>=4)
 const body=pages.map(x=>x.content.split('\n').slice(1,-1).join('\n')).join('\n')
 assert.equal(body,report)
})
test('opted-in owner sends the original PR request to one native session with tools',async t=>{
 const h=setup(t),p=h.root+'/owner-tools.json'
 const {guildId:guild,parentChannelId:parent}=h.runtime.config.discord
 h.runtime.ownerFile=p
 writeFileSync(p,JSON.stringify({enabled:true,guild,parent,initiator:h.owner}),{mode:0o600})
 const thread=await h.send('审查 demo PR #609')
 assert.equal(h.row(thread).state,'done')
 assert.equal(h.cards(thread).length,0)
 const l=h.executions[0].input.local
 assert.equal(l.prompt,'审查 demo PR #609')
 assert.equal(l.githubReview,undefined)
 assert.equal(l.ownerTools,true)
 assert.equal(l.network,true)
 await h.send('审查 PR #610',thread)
 assert.equal(h.executions[1].input.local.session,'00000000-0000-4000-8000-000000000123')
 const followup=await h.send('检查 https://github.com/example/demo/pull/611')
 assert.equal(h.row(followup).thread,thread)
 assert.equal(h.executions[2].input.local.prompt,'检查 https://github.com/example/demo/pull/611')
 assert.equal(h.executions[2].input.local.ownerTools,true)
 chmodSync(p,0o644)
 const next=await h.send('继续 核对测试',thread,false)
 assert.equal(h.row(next).state,'pending')
 assert.equal(h.executions.length,3)
})
