import test from 'node:test'
import assert from 'node:assert/strict'
import {macScope} from './qwen-mac.mjs'

test('directory probes and multiple Peekaboo hosts report independent access',async()=>{
 const host=granted=>({result:{success:{_0:{hostIdentity:{bundleIdentifier:'boo.peekaboo.peekaboo'},
  permissions:{screenRecording:granted,accessibility:false,postEvent:granted}}}}})
 const run=async(file,args,opts)=>{
  if(file===process.execPath){
   assert.equal(opts.killSignal,'SIGKILL')
   assert.ok(opts.timeout>0)
   return {stdout:args.at(-1).endsWith('Downloads')?'EPERM':''}
  }
  assert.deepEqual(args,['bridge','status','--json'])
  return {stdout:JSON.stringify({log:'PRIVATE',data:{candidates:[{},host(false),host(true)]}})}
 }
 const prompt=await macScope({prompt:'权限'},{run})
 assert.match(prompt,/Desktop 可列.*Downloads 访问被拒.*屏幕录制已授权.*辅助功能未授权.*输入事件已授权/)
 assert.doesNotMatch(prompt,/PRIVATE/)
})

test('missing, malformed and interrupted probes never imply access',async()=>{
 const run=async file=>{
  if(file===process.execPath)return {stdout:'ENOENT'}
  throw Object.assign(Error(),{code:'ENOENT'})
 }
 assert.match(await macScope({prompt:'权限'},{run}),/目录不存在.*未找到 Peekaboo/)
 const prompt=await macScope({prompt:'权限'},{run:async()=>({stdout:'PRIVATE'})})
 assert.match(prompt,/权限未知/)
 assert.doesNotMatch(prompt,/PRIVATE|已授权/)
 await assert.rejects(macScope({signal:AbortSignal.abort()},{run}),{name:'AbortError'})
})

test('a dialog cannot stall unrelated capabilities or ordinary chat',async()=>{
 let calls=0
 const run=async file=>{
  if(file===process.execPath)calls++
  throw Object.assign(Error(),{killed:true})
 }
 await macScope({prompt:'你好'},{run})
 assert.equal(calls,0)
 assert.match(await macScope({prompt:'桌面有什么'},{run}),/等待系统授权.*Downloads 未探测/)
 assert.equal(calls,1)
})

test('only select a capable native Peekaboo daemon in the user directory',async()=>{
 const {homedir}=await import('node:os')
 const path=homedir()+'/Library/Application Support/Peekaboo/daemon.sock'
 const host=(socketPath,granted)=>({socketPath,result:{success:{_0:{hostIdentity:{bundleIdentifier:'boo.peekaboo.peekaboo'},
  permissions:{screenRecording:granted,accessibility:true,postEvent:true},enabledOperations:['listWindows']}}}})
 const run=async()=>({stdout:JSON.stringify({data:{candidates:[host('/tmp/daemon.sock',true),host(path.replace('daemon.', 'daemon-ab.'),false),host(path,true)]}})})
 let selected
 await macScope({prompt:'Safari',selectHost:s=>{selected=s}},{run})
 assert.equal(selected,path)
})
