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
