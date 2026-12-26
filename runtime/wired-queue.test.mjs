import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,rmSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {withWired} from './wired-queue.mjs'
import {createProvider} from './coordinator-api.mjs'

function queue(t){
 const dir=mkdtempSync(join(tmpdir(),'pdt-slots-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 return {dir,schedule:(p,fn,signal)=>withWired(p,fn,signal,dir)}
}

test('one Windows slot survives SIGKILL and favors direct requests before FIFO peers',{timeout:8000},async t=>{
 const {dir,schedule}=queue(t)
 const child=spawn(process.execPath,['--input-type=module','-e',`
   import {withWired} from '${new URL('./wired-queue.mjs',import.meta.url)}'
   await withWired(4,async()=>{
    process.stdout.write('ready')
    await new Promise(resolve=>setTimeout(resolve,30000))
   },undefined,process.argv[1])`,dir],{env:{PATH:process.env.PATH}})
 t.after(()=>{if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL')})
 await once(child.stdout,'data')
 const order=[],hold=Promise.withResolvers()
 const tasks=[4,3,2,1,0,0].map((p,i)=>schedule(p,async()=>{
  order.push(i)
  if(i===4)await hold.promise
 }))
 const ctl=new AbortController()
 const waiting=schedule(0,()=>assert.fail('cancelled call started'),ctl.signal)
 ctl.abort()
 await assert.rejects(waiting,{name:'AbortError'})
 assert.deepEqual(order,[])
 const exit=once(child,'exit')
 child.kill('SIGKILL')
 await exit
 hold.resolve()
 await Promise.all(tasks)
 assert.deepEqual(order,[4,5,3,2,1,0])
 await assert.rejects(schedule(0,()=>{throw Error('model_failure')}),/model_failure/)
 assert.equal(await schedule(1,()=>42),42)
 const db=new DatabaseSync(join(dir,'slots.sqlite'))
 try{assert.equal(db.prepare('select count(*) as n from slots').get().n,0)}finally{db.close()}
})

test('coordinator assigns priorities, rechecks queued permissions and never bills when congested',async t=>{
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 const seen=[]
 const config={local:{model:'local',baseUrl:'http://10.10.10.2:8181/v1'},cloud:{enabled:true,apiKey:'test',monthlyLimit:5,model:'cloud'}}
 let calls=0
 const api=createProvider({db,config,fetchImpl:()=>{calls++},schedule:p=>{seen.push(p);throw Error('queue')}})
 for(const kind of ['memory','vision','preflight','recovery']){
  assert.equal(await api.analyze(kind,'repo',kind==='vision'?{image:'data:image/png;base64,eA=='}:{}),null)
 }
 assert.equal(await api.classify('inspect',{allowCloud:true}),null)
 assert.deepEqual(seen,[3,1,2,1,4])
 assert.equal(calls,0)
 let current=true
 const {schedule}=queue(t)
 const pending=Promise.withResolvers()
 const first=schedule(0,()=>pending.promise)
 const delayed=createProvider({db,config,schedule,isCurrent:()=>current,fetchImpl:()=>{calls++}})
 const requests=[delayed.analyze('memory','context'),delayed.classify('review',{allowCloud:true})]
 current=false
 pending.resolve()
 await first
 assert.deepEqual(await Promise.all(requests),[null,null])
 assert.equal(calls,0)
})
