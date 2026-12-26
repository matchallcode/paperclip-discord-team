import test from 'node:test'
import assert from 'node:assert/strict'
import {grokContext} from './grok-context.mjs'

const target={alias:'demo',pin:'e'.repeat(64),multi:true}
const lookup={alias:'demo',number:31}
const request={target,lookup,text:'审查 demo PR #31',stopped:()=>false}

test('Grok PR evidence only reads the requested project and PR; no message or credentials in worker input',async()=>{
 for(const text of [request.text,'review #31']){
  const brief=await grokContext({...request,text},async(q,{stopped})=>{
   assert.deepEqual(q,{...target,op:'grok-pr',number:31})
   assert.equal(stopped,request.stopped)
   return {ok:true,brief:'demo PR #31'}
  })
  assert.equal(brief,'demo PR #31')
 }
})

test('Grok PR evidence refuses a mismatched, withdrawn or sensitive request',async()=>{
 let calls=0
 for(const changes of [{text:'review demo PR #32'},{text:'review foreign PR #31'},
     {lookup:{alias:'other',number:31}},{target:{...target,multi:false}},{stopped:()=>true}]){
  await assert.rejects(grokContext({...request,...changes},async()=>{calls++}),/grok_pr_scope/)
 }
 assert.equal(calls,0)
 for(const brief of ['','x'.repeat(3401),'review <@123456789012345678>','/Users/person/work']){
  await assert.rejects(grokContext(request,async()=>({ok:true,brief})),/grok_pr_unavailable/)
 }
 let stop=false
 await assert.rejects(grokContext({...request,stopped:()=>stop},async()=>{
  stop=true
  return {ok:true,brief:'demo PR #31'}
 }),/grok_pr_unavailable/)
})
