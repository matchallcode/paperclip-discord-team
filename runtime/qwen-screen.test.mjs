import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {writeFile} from 'node:fs/promises'
import {screenTool} from './qwen-screen.mjs'

test('screen requires one explicit target and does not fall back to the entire display',async()=>{
 let calls=0
 const tool=screenTool(async()=>calls++)
 for(const args of [{},{app:'--analyze'},{windowId:0},{display:0,windowTitle:'x'},{app:'X',display:0}])
  assert.equal((await tool.execute('id',args)).isError,true)
 assert.equal(calls,0)
})
test('screen uses pixel-only capture and returns only a resized image in memory',async()=>{
 for(const [input,expected] of [
  [{app:'TextEdit',windowTitle:'A B'},['--mode','window','--app','TextEdit','--window-title','A B']],
  [{windowId:5},['--window-id','5']],
  [{display:0},['--mode','screen','--screen-index','0']]
 ]){
  const calls=[]
  const result=await screenTool(async(bin,args,{cwd})=>{
   calls.push({bin,args,cwd})
   if(bin==='peekaboo')await writeFile(args[args.indexOf('--path')+1],'pixels')
   else await writeFile(args.at(-1),Buffer.from([255,216,255,217]))
  }).execute('id',input)
  assert.deepEqual(calls.map(c=>c.bin),['peekaboo','/usr/bin/sips'])
  assert.deepEqual(calls[0].args.slice(0,expected.length+2),['see',...expected,'--no-elements'])
  assert.equal(result.content[1].mimeType,'image/jpeg')
  assert.equal(result.content[1].data,'/9j/2Q==')
  assert.equal(existsSync(calls[0].cwd),false)
 }
})
test('screen erases files on failure and abort, never echoes error text',async()=>{
 for(const abort of [false,true]){
  let dir
  const ac=new AbortController()
  const result=screenTool(async(_bin,args,{cwd})=>{
   dir=cwd
   await writeFile(args[args.indexOf('--path')+1],'pixels')
   if(abort)ac.abort()
   throw Error('private trace')
  }).execute('id',{display:0},ac.signal)
  if(abort)await assert.rejects(result,{name:'AbortError'})
  else{
   const failure=await result
   assert.equal(failure.isError,true)
   assert.doesNotMatch(JSON.stringify(failure),/private trace/)
  }
  assert.equal(existsSync(dir),false)
 }
})
