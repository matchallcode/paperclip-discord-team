import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runQwen} from './qwen-pi.mjs'

test('Pi refuses a non-wired endpoint with no cloud retry',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'offline-pi-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 writeFileSync(join(dir,'coordinator.json'),JSON.stringify({local:{model:'bad',baseUrl:'https://example.invalid/v1'},cloud:{enabled:true}}),{mode:0o600})
 assert.deepEqual(await runQwen({stopped:()=>false},dir),{error:'qwen_setup'})
})
test('stop before launch never opens a worker',async()=>{
 assert.deepEqual(await runQwen({stopped:()=>true}),{error:'stopped'})
})
