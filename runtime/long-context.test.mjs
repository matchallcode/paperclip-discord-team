import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,readFileSync,readdirSync,statSync,rmSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {withSharedContext} from './project-context.mjs'

const thread='123456789012345678'
const pin='a'.repeat(64)
function setup(t){
 const root=realpathSync(mkdtempSync(tmpdir()+'/handoff-history-'))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 return {root,url:pathToFileURL(root+'/'),dir:root+'/handoffs/'+thread}
}

test('history larger than 16 MiB crosses the child boundary as a small descriptor',async t=>{
 const {url,dir}=setup(t)
 const sharedContext=JSON.stringify([{answer:'a'.repeat(17*1024*1024)},{answer:'最新答复'}])
 const input={thread,local:{pin,ownerTools:true,sharedContext}}
 await withSharedContext(input,async q=>{
  assert.ok(JSON.stringify(q).length<512)
  assert.equal(q.local.sharedContext,undefined)
  const {id,digest,bytes}=q.local.historyFile
  const file=dir+'/exchange-'+id+'.json'
  assert.equal(statSync(file).mode&0o777,0o600)
  assert.equal(statSync(dir).mode&0o777,0o700)
  assert.equal(readFileSync(file,'utf8'),sharedContext)
  assert.equal(bytes,Buffer.byteLength(sharedContext))
  assert.equal(digest,createHash('sha256').update(thread+'\0'+pin+'\0'+sharedContext).digest('hex'))
 },url)
 assert.deepEqual(readdirSync(dir),[])
})

test('handoff refuses untrusted paths and cleans failed requests',async t=>{
 const {root,url,dir}=setup(t)
 const input={thread,local:{pin,ownerTools:true,sharedContext:'x'.repeat(35000)}}
 await assert.rejects(withSharedContext(input,async()=>{throw Error('abort')},url),/abort/)
 assert.deepEqual(readdirSync(dir),[])
 await assert.rejects(withSharedContext({...input,thread:'../other'},assert.fail,url),/project_scope/)
 const sibling=thread+'0'
 symlinkSync(root,root+'/handoffs/'+sibling)
 await assert.rejects(withSharedContext({...input,thread:sibling},assert.fail,url),/private_handoff/)
})
