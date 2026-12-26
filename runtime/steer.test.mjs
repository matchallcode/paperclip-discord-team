import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {realpathSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {steering} from './steer.mjs'
import {workspaceRequest} from './workspace.mjs'
import {projectMention} from './pr-lookup.mjs'
import {peerContext} from './project-context.mjs'

function setup(t){
 const db=new DatabaseSync(':memory:')
 db.exec('CREATE TABLE team_discussion(message TEXT PRIMARY KEY,thread TEXT,payload TEXT,state TEXT,at INTEGER)')
 const root=realpathSync(mkdtempSync(tmpdir()+'/steer-'))
 t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})})
 let seq=121000000000000000n
 const id=()=>String(++seq)
 const guild=id(),parent=id(),initiator=id(),thread=id(),message=id()
 const save=(name,data)=>{
  const path=root+'/'+name+'.json'
  writeFileSync(path,JSON.stringify(data),{mode:0o600});return path
 }
 const config={discord:{guildId:guild,parentChannelId:parent,allowedHumanDiscordUserIds:[initiator]},
  bots:{codex:{enabled:true,botUserId:id()},antigravity:{enabled:true,botUserId:id()}}}
 const runtime={config,store:{db},projectFile:save('projects',{demo:root}),ownerFile:save('owner-tools',{guild,parent,initiator,enabled:true})}
 const models={codex:{model:'gpt-6.3-astra',effort:'medium'},antigravity:{model:'gemini-4-neon',effort:'xhigh'}}
 const local={...workspaceRequest('本机 demo 第一步',['codex'],null,runtime.projectFile),network:true,ownerTools:true}
 const payload={guild,parent,initiator,local,roles:['codex'],text:local.prompt,models,
  development:{status:'completed',authorization:'owner-native',approvedBy:initiator,
   result:{session:'first',delivered:{bot:config.bots.codex.botUserId,answer:'done'}}},
  sent:{'native:codex':true},receipts:{'native:codex:0':id()}}
 const old={message,thread}
 db.prepare("INSERT INTO team_discussion VALUES (?,?,?,'running',1)").run(message,thread,JSON.stringify(payload))
 const scheduled=[],sent=[]
 const open=()=>steering(runtime,row=>scheduled.push(row),async(...msg)=>sent.push(msg))
 const q=open()
 const input=()=>({guildId:guild,channelId:thread,author:{id:initiator},id:id()})
 const add=(m=input(),opts={},mode)=>q.add(m,old,{...local,prompt:'后续',...opts},models,mode)
 const states=()=>db.prepare('SELECT state FROM team_steer ORDER BY rowid').all().map(x=>x.state)
 const done=()=>db.exec("UPDATE team_discussion SET state='done'")
 return {db,q,input,add,states,open,scheduled,sent,id,thread,done,runtime,local,payload,save}
}

test('owner steer is deduplicated and acknowledged text reaches the other agent exactly once',async t=>{
 const h=setup(t),m=h.input()
 await Promise.all([h.add(m),h.add(m)])
 assert.deepEqual(h.states(),['steer'])
 assert.equal(h.sent.length,1)
 assert.ok(h.q.seen(m.id))
 h.db.exec("UPDATE team_steer SET state='sent'")
 h.done()
 h.q.drain(h.thread)
 const result=await peerContext({...h.runtime,thread:h.thread,d:h.payload,db:h.db})
 assert.equal(JSON.parse(result.text)[0].request,'第一步\n追加：后续')
 assert.equal(h.scheduled.length,0)
})

test('cross-role and attachment follow-ups are queued in order after restart, same role recovers session',async t=>{
 const h=setup(t)
 const m=h.input()
 await h.add(m,{role:'antigravity'})
 await h.add(undefined,{uploads:[{test:true}]})
 await h.add()
 assert.deepEqual(h.states(),['queued','queued','queued'])
 h.q.drain(h.thread)
 assert.equal(h.scheduled.length,0)
 h.done()
 h.open().recover()
 assert.equal(h.scheduled.length,1)
 assert.equal(h.scheduled[0].data.local.role,'antigravity')
 assert.equal(h.scheduled[0].message,m.id)
 h.done()
 h.open().recover()
 assert.deepEqual(h.scheduled[1].data.local.uploads,[{test:true}])
 assert.equal(h.scheduled[1].data.local.session,'first')
 h.done()
 h.q.drain(h.thread)
 assert.equal(h.scheduled.length,3)
})

test('explicit queue and unclaimed immediate steer reuse normal dispatcher',async t=>{
 const h=setup(t)
 await h.add()
 await h.add(undefined,{},'排队')
 assert.deepEqual(h.states(),['steer','queued'])
 h.done()
 h.open().recover()
 h.open().recover()
 assert.equal(h.scheduled.length,1)
})

for(const state of ['stop','revoke','uncertain','failed'])test('do not replay after '+state,async t=>{
 const h=setup(t)
 await h.add()
 h.done()
 if(state==='stop')h.q.cancel(h.id(),h.thread)
 if(state==='revoke')h.save('owner-tools',{enabled:false})
 if(state==='uncertain')h.db.exec("UPDATE team_steer SET state='offered'")
 if(state==='failed')h.db.exec("UPDATE team_discussion SET state='attention'")
 h.open().recover()
 assert.equal(h.scheduled.length,0)
 assert.deepEqual(h.states(),[state==='stop'?'stopped':'attention'])
})

test('reject changed scope, edited messages, bot input and stale IDs',async t=>{
 const h=setup(t)
 for(const patch of [{author:{id:h.id()}},{author:{id:h.payload.initiator,bot:true}},{editedTimestamp:'edited'},{id:h.thread},{channelId:h.id()}]){
  assert.equal(await h.add({...h.input(),...patch}),false)
 }
 assert.equal(await h.add(undefined,{pin:'bad'}),false)
 assert.deepEqual(h.states(),[])
})

test('full Discord message and alias resolve beyond old 1200 limit',t=>{
 const h=setup(t)
 const text='项目要求'.repeat(1000)
 assert.equal(workspaceRequest('本机 demo '+text,['codex'],null,h.runtime.projectFile).prompt,text)
 assert.equal(projectMention('修改 demo '+text,['demo']),'demo')
})
