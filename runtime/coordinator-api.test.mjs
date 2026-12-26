import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createProvider} from './coordinator-api.mjs'

const local={baseUrl:'http://192.168.1.7:8080/v1',model:'assistant',apiKey:'private-test'}
const cloud={enabled:true,model:'cloud-test',apiKey:'cloud-test',monthlyLimit:1}
const yes={allowCloud:true}
const sample={intent:'develop',merge:'hold'}
function answer(value=sample,reason='stop'){
 return Response.json({choices:[{finish_reason:reason,message:{content:JSON.stringify(value)}}]})
}
function database(t){
 const db=new DatabaseSync(':memory:')
 t.after(()=>db.close())
 return db
}

test('coordinator rejects untrusted destinations, userinfo, paths and credentials',async()=>{
 let count=0
 for(const host of ['8.8.8.8','localhost','192.169.1.3','192.168.0.1@10.1.2.3','172.32.1.7','127.1','10.1.1.1/foo']){
  const p=createProvider({config:{local:{...local,baseUrl:'http://'+host+'/v1'}},fetchImpl:()=>count++})
  assert.equal(await p.classify('review'),null)
 }
 const p=createProvider({config:{local},fetchImpl:()=>count++})
 for(const text of ['','  ','x'.repeat(2001),'secret=demo','密码：不要上传','Bearer 1234567891234']){
  assert.equal(await p.classify(text),null)
 }
 assert.equal(count,0)
})

test('coordinator prefers llama.cpp and never mixes credentials or sends request to cloud twice',async t=>{
 const calls=[]
 let time=100
 const db=database(t)
 const p=createProvider({db,config:{local,cloud,cooldownMs:200},now:()=>time,
  fetchImpl:async(url,o)=>{
   calls.push(url)
   assert.equal(o.redirect,'error')
   assert.equal(o.credentials,'omit')
   assert.equal(o.headers.Authorization,'Bearer '+(url.startsWith(local.baseUrl)?local.apiKey:cloud.apiKey))
   if(!o.body)return Response.json({data:[{id:'assistant'}]})
   const data=JSON.parse(o.body)
   assert.equal(data.response_format.json_schema.strict,true)
   if(calls.length===2)return new Response(null,{status:503})
   return answer()
  }})
 const text='修复，不要提交'
 assert.deepEqual(await p.classify(text,yes),{...sample,source:'local'})
 assert.equal(p.status(),'本地推理')
 assert.deepEqual(await p.classify(text,yes),{...sample,source:'cloud'})
 assert.equal(p.status(),'云端备用')
 assert.equal(await p.classify(text),null)
 assert.equal(calls.length,3)
 time+=201
 assert.deepEqual(await p.classify(text,yes),{...sample,source:'local'})
 const path=local.baseUrl+'/chat/completions',probe=local.baseUrl+'/models'
 assert.deepEqual(calls,[path,path,'https://api.openai.com/v1/chat/completions',probe,probe,path])
 assert.equal(p.status(),'本地推理')
})

test('coordinator requires per-request cloud opt-in, bounded usage, model, key and a working ledger',async t=>{
 let attempts=0
 const db=database(t)
 let time=Date.UTC(2026,10,1)
 const provider=(overrides={},ledger=db)=>createProvider({db:ledger,config:{cloud:{...cloud,...overrides}},now:()=>time,
  fetchImpl:async()=>{attempts++;throw Error('do-not-log')}})
 for(const overrides of [{enabled:false},{model:''},{apiKey:''},{monthlyLimit:0},{monthlyLimit:1.5}]){
  assert.equal(await provider(overrides).classify('review',yes),null)
 }
 assert.equal(await provider({},null).classify('review',yes),null)
 const p=provider()
 assert.equal(await p.classify('review'),null)
 for(const text of ['a\nb','https://example.com','mail@sample.test','X'.repeat(601)]){
  assert.equal(await p.classify(text,yes),null)
 }
 assert.equal(attempts,0)
 assert.equal(await p.classify('review',yes),null)
 assert.equal(p.status(),'云端暂不可用')
 // Restart after an ambiguous failure must not reset the monthly budget.
 assert.equal(await provider().classify('other',yes),null)
 assert.equal(attempts,1)
 time=Date.UTC(2026,11,1)
 assert.equal(await provider().classify('next month',yes),null)
 assert.equal(attempts,2)
 const usage=db.prepare('SELECT * FROM coordinator_usage').all()
 assert.deepEqual(usage.map(r=>({...r})),[{month:'2026-11',attempts:1},{month:'2026-12',attempts:1}])
})

test('coordinator rejects invalid, oversized and incomplete replies',async()=>{
 for(const bad of [answer({...sample,tool:'git'}),answer({...sample,merge:'allow'}),answer({...sample,intent:'edit'}),
                    answer(sample,'length'),new Response(' '.repeat(66000)),Response.redirect('https://example.com')]){
  const p=createProvider({config:{local},fetchImpl:async()=>bad})
  assert.equal(await p.classify('review'),null)
  assert.equal(p.status(),'本地暂不可用')
 }
})

test('coordinator times out hung inference, avoids overlapping work and ignores late replies',async t=>{
 const delayed=Promise.withResolvers()
 let pending
 const p=createProvider({db:database(t),config:{local:{...local,timeoutMs:10},cloud},fetchImpl:async(url,{signal})=>{
  if(url.startsWith(local.baseUrl)){pending=signal;return delayed.promise}
  return answer()
 }})
 const first=p.classify('first',yes)
 assert.equal(await p.classify('second',yes),null)
 assert.deepEqual(await first,{...sample,source:'cloud'})
 assert.equal(pending.aborted,true)
 delayed.resolve(answer({intent:'review',merge:'default'}))
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(p.status(),'云端备用')
})
