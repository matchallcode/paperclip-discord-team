import test from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync,writeFileSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {bind} from './workspace.mjs'

// Use the real JS/Python pipe with an isolated adapter, no live CLI or credentials.
async function fixture(t,role='antigravity',many=false){
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'pdt-transport-')))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const file=name=>join(dir,name)
 for(const name of ['execute.py','workspace.py','desktop_sidecar.py','model-catalog.json'])
  copyFileSync(new URL(name,import.meta.url),file(name))
 const source=readFileSync(new URL('launch.mjs',import.meta.url),'utf8')
 writeFileSync(file('launch.mjs'),process.platform==='darwin'?source:source.replace('/opt/homebrew/bin/python3','/usr/bin/python3'))
 writeFileSync(file('handoff.py'),'def write_handoff(*args,events): assert events["tool"]==32\n')
 const adapter=`
class AgyError(Exception):pass
def run(cwd,prompt,choice,sid,event,*,permission,**kwargs):
    if kwargs.get('owner_tools'):
        result=event.question(dict(body='Pick a region',labels=['a','b'],free=True))
        return 'bd1a302a-8a47-4142-8e9a-d86637eb3554',str(result)
    for i in range(32):event('tool:view_file')
    if ${many?'True':'False'}:
        decisions=[permission(dict(kind='command',detail='python3 -V')) for _ in range(45)]
        return 'bd1a302a-8a47-4142-8e9a-d86637eb3554',str(sum(decisions))
    denied=permission(dict(kind='command',detail='token=masked123'))
    one=permission(dict(kind='command',detail='python3 -V'))
    two=permission(dict(kind='command',detail='python3 -V'))
    return 'bd1a302a-8a47-4142-8e9a-d86637eb3554',str([denied,one,two])
`
 for(const name of ['agy_native.py','codex_native.py'])writeFileSync(file(name),adapter)
 writeFileSync(file('projects.json'),JSON.stringify({demo:dir}),{mode:0o600})
 const local={role,prompt:'demo',alias:'demo',pin:bind('demo',file('projects.json')),session:null}
 const model=role==='antigravity'?{model:'gemini-4-neon',effort:'xhigh'}:{model:'gpt-6.3-astra',effort:'medium'}
 const input={op:'workspace',thread:'123456789012345678',local,developer:role,models:{[role]:model}}
 const {launch}=await import(pathToFileURL(file('launch.mjs')))
 const run=options=>launch(input,{post(){},stopped:()=>false,...options})
 run.enableOwner=()=>Object.assign(local,{network:true,ownerTools:true})
 run.rebind=()=>writeFileSync(file('projects.json'),JSON.stringify({demo:realpathSync(tmpdir())}))
 return run
}

test('native transport requests a fresh decision even for identical commands',async t=>{
 const run=await fixture(t)
 let n=0,updates=0
 const result=await run({
  permission:async request=>{
   assert.deepEqual(request,{kind:'command',detail:'python3 -V'})
   return ++n===1
  },
  post(role,key,text){assert.equal(role,'antigravity');assert.match(text,/view_file/);updates++}
 })
 assert.equal(n,2)
 assert.equal(updates,32)
 assert.equal(result.handoff,true)
 assert.equal(result.answer,'[False, True, False]')
})
test('native transport refuses implicit approvals or unavailable handlers',async t=>{
 const run=await fixture(t,'codex')
 for(const permission of [undefined,()=>1,()=>{throw Error('offline')}]){
  const result=await run({permission})
  assert.equal(result.answer,'[False, False, False]')
 }
})
test('stopping a native turn aborts an outstanding permission without waiting for the card', {timeout:6000},async t=>{
 const run=await fixture(t)
 let stopped=false,signal
 await assert.rejects(run({
  stopped:()=>stopped,
  permission(_request,abort){signal=abort;stopped=true;return new Promise(()=>{})}
 }),/stopped/)
 assert.equal(signal.aborted,true)
})
test('a positive reply is not applied after a change to the project binding',async t=>{
 const run=await fixture(t)
 const result=await run({permission(){run.rebind();return true}})
 assert.equal(result.ok,false)
 assert.equal(result.error,'changed')
})

test('native command decisions continue beyond forty without reusing approval',async t=>{
 const run=await fixture(t,'antigravity',true)
 let decisions=0
 const result=await run({permission:()=>++decisions===45})
 assert.equal(decisions,45)
 assert.equal(result.answer,'1')
})


test('native owner answers use the user question pipe, never permission auto-approval',async t=>{
 const run=await fixture(t,'codex')
 run.enableOwner()
 const result=await run({permission:()=>true,question:req=>req.labels.indexOf('a')})
 assert.equal(result.answer,'0')
 assert.equal((await run({permission:()=>true})).answer,'None')
})

test('stop cancels a pending native question even if the UI is stuck',{timeout:6000},async t=>{
 const run=await fixture(t,'codex')
 run.enableOwner()
 let stopped=false
 await assert.rejects(run({
  stopped:()=>stopped,
  question(){stopped=true;return new Promise(()=>{})}
 }),/stopped/)
})
