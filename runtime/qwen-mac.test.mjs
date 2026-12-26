import test from 'node:test'
import assert from 'node:assert/strict'
import {macScope} from './qwen-mac.mjs'

test('worker and GUI host report separate permissions without passing through names or debug data',async()=>{
 let closed=0
 const prompt=await macScope({prompt:'权限'},{
  open:async path=>{
   if(path.endsWith('/Downloads'))throw Object.assign(Error('PRIVATE'),{code:'EPERM'})
   return {read:async()=>({name:'PRIVATE'}),close:async()=>closed++}
  },
  run:async(file,args,opts)=>{
   assert.equal(file,'peekaboo')
   assert.deepEqual(args,['permissions','status','--json'])
   assert.ok(opts.timeout>0)
   return {stdout:JSON.stringify({success:true,debug_logs:['PRIVATE'],data:{permissions:[
    {name:'Accessibility',isGranted:false},{name:'Screen Recording',isGranted:true}
   ]}})}
  }
 })
 assert.equal(closed,1)
 assert.match(prompt,/Desktop 可列.*Downloads 访问被拒.*屏幕录制已授权.*辅助功能未授权.*输入事件未知/)
 assert.match(prompt,/peekaboo browser status/)
 assert.doesNotMatch(prompt,/PRIVATE/)
})

test('missing, malformed and interrupted probes never imply access',async()=>{
 const open=async()=>{throw Object.assign(Error(),{code:'ENOENT'})}
 const run=async()=>({stdout:'PRIVATE'})
 assert.match(await macScope({prompt:'权限'},{open,run:open}),/目录不存在.*未找到 Peekaboo/)
 const prompt=await macScope({prompt:'权限'},{open,run})
 assert.match(prompt,/权限未知/)
 assert.doesNotMatch(prompt,/PRIVATE|已授权/)
 await assert.rejects(macScope({signal:AbortSignal.abort()},{open,run}),{name:'AbortError'})
})

test('a privacy dialog cannot stall unrelated capabilities or ordinary chat',async()=>{
 const paths=[]
 const deps={open:path=>{paths.push(path);return new Promise(()=>{})},timeout:5,run:async()=>({stdout:'{}'})}
 await macScope({prompt:'你好'},deps)
 assert.equal(paths.length,0)
 assert.match(await macScope({prompt:'桌面有什么'},deps),/等待系统授权.*Downloads 未探测/)
 assert.equal(paths.length,1)
})
